// The only exception to the exact-base inventory rule (spec 002, CA-18): the exact revert of the last
// squash on main, whose own Product CI keeps failing. The failed commit is never approved; the revert
// has to restore the whole tree of its direct parent plus one revert note, and is compared with the
// certified inventory of that parent. Anything unproven keeps the normal rejection.
import { spawnSync } from "node:child_process"

import {
  type Artifact,
  assertMainPushApproval,
  type BaseRef,
  completeRepository,
  fetchArtifacts,
  fetchBaseInventory,
  gh,
  isBootstrapBase,
  testedCommit,
} from "./suite-baseline.mts"
import { git } from "./suite-files.mts"
import { ROOT } from "./suite-projects.mts"
import { type Inventory, INVENTORY_ARTIFACT, PRODUCT_CI_WORKFLOW } from "./suite-report.mts"

// The final job also fails when an inventory or the GitHub API is unavailable, so its own failure
// proves nothing about the commit.
const GATE_JOB = "ci"

// The account that commits and signs what GitHub itself creates.
const WEB_FLOW = { login: "web-flow", id: 19864447 }

const SHA = /^[0-9a-f]{40}$/
const PULL_REQUEST_REF = /^refs\/pull\/[1-9]\d*\/merge$/
// A name that Changesets consumes: it ignores README.md in any case and hidden files.
const NOTE_PATH = /^\.changeset\/(?!readme\.md$)[a-z0-9]+(?:-[a-z0-9]+)*\.md$/
// A strict subset of the syntax of Changesets, because the final job installs no packages. The
// `static` job validates the same note of a pull request with the real parser.
const NOTE = /^---\n((?:"@portfolio\/[a-z0-9][a-z0-9-]*": (?:patch|minor|major)\n)+)---\n([^]*)$/
const MANIFEST = /^(?:apps|packages)\/[^/]+\/package\.json$/

export type SquashRevert = {
  failed: string
  failedTree: string
  certified: BaseRef
  head: { commit: string; tree: string }
  note: string
}

export type FailureProof = {
  runId: number
  suiteId: number
  attempts: [number, number]
  failures: string[]
}

export type RevertApi = {
  artifacts: (repository: string) => Artifact[]
  runs: (repository: string, sha: string) => unknown
  attempt: (repository: string, runId: number, attempt: number) => unknown
  jobs: (repository: string, runId: number, attempt: number) => unknown
  suite: (repository: string, suiteId: number) => unknown
  commit: (repository: string, sha: string) => unknown
  pulls: (repository: string, sha: string) => unknown
  pull: (repository: string, number: number) => unknown
  approval: (repository: string, sha: string) => unknown
  inventory: (expected: BaseRef) => Inventory
}

const read = (path: string): unknown => JSON.parse(gh(["api", path])) as unknown

// Check suites and the pull requests of a commit need permissions that the token of the final job
// does not have; both are public, so they are read without it instead of widening the token.
const readPublic = (path: string): unknown => {
  const env = { ...process.env }
  delete env.GH_TOKEN
  delete env.GITHUB_TOKEN
  const { status, stdout, stderr, error } = spawnSync(
    "curl",
    [
      ...["--disable", "--silent", "--show-error", "--fail", "--proto", "=https"],
      ...["--max-time", "30", "--header", "Accept: application/vnd.github+json"],
      `https://api.github.com/${path}`,
    ],
    { env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
  )
  if (status !== 0) throw new Error(`public read of ${path} failed: ${error?.message ?? stderr}`)
  return JSON.parse(stdout) as unknown
}

const defaultApi: RevertApi = {
  artifacts: fetchArtifacts,
  runs: (repository, sha) =>
    read(`repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100`),
  attempt: (repository, runId, attempt) =>
    read(`repos/${repository}/actions/runs/${runId}/attempts/${attempt}`),
  jobs: (repository, runId, attempt) =>
    read(`repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`),
  suite: (repository, suiteId) => readPublic(`repos/${repository}/check-suites/${suiteId}`),
  commit: (repository, sha) => read(`repos/${repository}/commits/${sha}`),
  pulls: (repository, sha) => readPublic(`repos/${repository}/commits/${sha}/pulls?per_page=100`),
  pull: (repository, number) => read(`repos/${repository}/pulls/${number}`),
  approval: assertMainPushApproval,
  inventory: (expected) => fetchBaseInventory(expected),
}

const treeOf = (root: string, commit: string): string =>
  git(root, ["rev-parse", `${commit}^{tree}`]).trim()

const parentsOf = (root: string, commit: string): string[] =>
  git(root, ["rev-list", "--parents", "-n", "1", commit]).trim().split(" ").slice(1)

// Path to mode, type and object: two equal maps are two equal trees.
const entriesOf = (root: string, commit: string): Map<string, string> =>
  new Map(
    git(root, ["ls-tree", "-r", "-z", "--full-tree", commit])
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf("\t")
        return [line.slice(tab + 1), line.slice(0, tab)] as const
      })
  )

const noteProblem = (
  content: string,
  failed: string,
  packages: readonly string[]
): string | undefined => {
  const [, entries = "", summary = ""] = NOTE.exec(content) ?? []
  const names = [...entries.matchAll(/"([^"]+)"/g)].map(([, name = ""]) => name)
  if (names.length === 0) return "is not a changeset with an effective bump"
  if (new Set(names).size !== names.length) return "names a package twice"
  const unknown = names.filter((name) => !packages.includes(name))
  if (unknown.length > 0) return `names unknown packages: ${unknown.join(", ")}`
  const line = `This reverts commit ${failed}.`
  if (!summary.split("\n").includes(line) || summary.split("This reverts commit").length !== 2) {
    return `must say exactly once, in a line of its own: ${line}`
  }
  return undefined
}

// Everything that Git alone proves: where the commits are and what the revert restores.
export const squashRevert = (
  base: BaseRef,
  root = ROOT,
  env: NodeJS.ProcessEnv = process.env
): SquashRevert => {
  const failed = base.baseSha
  const pullRequest = env.GITHUB_EVENT_NAME === "pull_request"
  if (
    pullRequest
      ? env.GITHUB_BASE_REF !== "main" || !PULL_REQUEST_REF.test(env.GITHUB_REF ?? "")
      : env.GITHUB_EVENT_NAME !== "push" || env.GITHUB_REF !== "refs/heads/main"
  ) {
    throw new Error("only a pull request to main or a push on main can revert a failed squash")
  }
  if (isBootstrapBase(failed)) throw new Error("the adoption base cannot be reverted")
  // `base` and the head come from the checkout; the event has to name the same commits by itself.
  if (env.GITHUB_SHA !== git(root, ["rev-parse", "HEAD"]).trim()) {
    throw new Error("the event does not name the checked-out commit in GITHUB_SHA")
  }
  if ((pullRequest ? env.GITHUB_BASE_SHA : env.GITHUB_EVENT_BEFORE) !== failed) {
    throw new Error(
      `the event does not name the failed squash ${failed} in ${pullRequest ? "GITHUB_BASE_SHA" : "GITHUB_EVENT_BEFORE"}`
    )
  }
  if (pullRequest && env.GITHUB_HEAD_SHA !== git(root, ["rev-parse", "HEAD^2"]).trim()) {
    throw new Error("the event does not name the head of the pull request in GITHUB_HEAD_SHA")
  }
  const head = testedCommit(root, env)
  const expected = pullRequest ? [failed, head.commit] : [failed]
  if (parentsOf(root, "HEAD").join(" ") !== expected.join(" ")) {
    throw new Error(
      pullRequest
        ? "the tested commit is not the merge of the head into the failed squash"
        : "the pushed commit is not a single squash on top of the failed one"
    )
  }
  if (git(root, ["merge-base", failed, head.commit]).trim() !== failed) {
    throw new Error("the head does not descend from the failed squash")
  }
  const [certifiedSha, ...others] = parentsOf(root, failed)
  if (certifiedSha === undefined || others.length > 0) {
    throw new Error(`the failed commit ${failed} does not have a single parent`)
  }

  const before = entriesOf(root, certifiedSha)
  const reverted = entriesOf(root, failed)
  const after = entriesOf(root, head.commit)
  const different = [...new Set([...before.keys(), ...after.keys()])].filter(
    (path) => before.get(path) !== after.get(path)
  )
  const [note, ...rest] = different.filter(
    (path) => NOTE_PATH.test(path) && !before.has(path) && !reverted.has(path)
  )
  if (note === undefined || rest.length > 0 || different.length !== 1) {
    const shown = different.slice(0, 5).join(", ")
    throw new Error(
      `the tree has to be the one of ${certifiedSha} plus a single new changeset; ${different.length} path(s) differ${shown ? `: ${shown}` : ""}`
    )
  }
  if (!after.get(note)?.startsWith("100644 blob ")) throw new Error(`${note} is not a regular file`)
  const show = (path: string): string => git(root, ["show", `${head.commit}:${path}`])
  const packages = [...after.keys()]
    .filter((path) => MANIFEST.test(path))
    .map((path) => String((JSON.parse(show(path)) as { name?: unknown }).name))
  const problem = noteProblem(show(note), failed, packages)
  if (problem !== undefined) throw new Error(`the revert note ${note} ${problem}`)
  return {
    failed,
    failedTree: treeOf(root, failed),
    certified: {
      baseSha: certifiedSha,
      baseTree: treeOf(root, certifiedSha),
      repository: base.repository,
    },
    head,
    note,
  }
}

type Raw = Record<string, unknown>

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// A complete page: a truncated or malformed list could hide a success.
const completeList = (raw: unknown, key: string): Raw[] => {
  const list = isObject(raw) ? raw[key] : undefined
  if (!isObject(raw) || !Array.isArray(list) || !list.every(isObject)) {
    throw new Error(`GitHub Actions ${key} metadata is malformed`)
  }
  if (list.length === 0) throw new Error(`GitHub Actions has no ${key} to prove the failure`)
  if (raw.total_count !== list.length) {
    throw new Error(`GitHub Actions ${key} metadata is incomplete`)
  }
  return list
}

const instant = (value: unknown, where: string): number => {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN
  if (Number.isNaN(time)) throw new Error(`${where} has no valid start time`)
  return time
}

// The steps that this attempt itself ran and that failed. A job kept from an earlier attempt is
// listed again with the new attempt number, but with its original start time.
const failedSteps = (
  raw: unknown,
  expected: { runId: number; attempt: number; sha: string; startedAt: number }
): Set<string> => {
  const found = new Set<string>()
  for (const job of completeList(raw, "jobs")) {
    const where = `job ${String(job.name)} of attempt ${expected.attempt}`
    if (
      typeof job.name !== "string" ||
      job.run_id !== expected.runId ||
      job.run_attempt !== expected.attempt ||
      job.head_sha !== expected.sha ||
      job.status !== "completed"
    ) {
      throw new Error(`${where} has invalid metadata`)
    }
    if (job.conclusion !== "failure" || job.name === GATE_JOB) continue
    if (instant(job.started_at, where) < expected.startedAt) continue
    for (const step of Array.isArray(job.steps) ? (job.steps as unknown[]) : []) {
      if (isObject(step) && typeof step.name === "string" && step.conclusion === "failure") {
        found.add(`${job.name} / ${step.name}`)
      }
    }
  }
  return found
}

const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0

// Positive proof from the Actions API that the exact push on main failed for good: at least two
// attempts, every one of them ended as failure, and the last two in the same step of the same job.
export const provePersistentFailure = (
  repository: string,
  sha: string,
  api: Pick<RevertApi, "runs" | "attempt" | "jobs"> = defaultApi
): FailureProof => {
  if (!SHA.test(sha)) throw new Error(`invalid failed SHA ${sha}`)
  const runs = completeList(api.runs(repository, sha), "workflow_runs")
  for (const run of runs) {
    if (run.head_sha !== sha || run.path !== PRODUCT_CI_WORKFLOW) {
      throw new Error(`run ${String(run.id)} is not a Product CI run of ${sha}`)
    }
    if (run.status !== "completed") throw new Error(`run ${String(run.id)} is still pending`)
    if (run.conclusion !== "failure") {
      throw new Error(`run ${String(run.id)} of ${sha} ended as ${String(run.conclusion)}`)
    }
  }
  const [push, ...others] = runs.filter(({ event }) => event === "push")
  if (push === undefined || others.length > 0) {
    throw new Error(`expected one Product CI push run of ${sha}`)
  }
  const { id: runId, run_attempt: last, check_suite_id: suiteId } = push
  if (!isId(runId) || !isId(suiteId)) throw new Error("the push run has no valid id or check suite")
  if (!isId(last) || last < 2) {
    throw new Error(`run ${runId} needs at least two attempts to prove a persistent failure`)
  }
  const failures: Set<string>[] = []
  for (let attempt = 1; attempt <= last; attempt += 1) {
    const where = `attempt ${attempt} of run ${runId}`
    const run = api.attempt(repository, runId, attempt)
    if (!isObject(run)) throw new Error(`${where} has malformed metadata`)
    const own = completeRepository(run.repository, repository)
    const head = completeRepository(run.head_repository, repository)
    if (
      run.id !== runId ||
      run.check_suite_id !== suiteId ||
      run.run_attempt !== attempt ||
      run.path !== PRODUCT_CI_WORKFLOW ||
      run.event !== "push" ||
      run.head_branch !== "main" ||
      run.head_sha !== sha ||
      own === undefined ||
      own.id !== head?.id
    ) {
      throw new Error(`${where} is not the Product CI push of ${sha} on main of ${repository}`)
    }
    if (run.status !== "completed" || run.conclusion !== "failure") {
      throw new Error(`${where} ended as ${String(run.status)}/${String(run.conclusion)}`)
    }
    if (attempt < last - 1) continue
    const startedAt = instant(run.run_started_at, where)
    failures.push(
      failedSteps(api.jobs(repository, runId, attempt), { runId, attempt, sha, startedAt })
    )
  }
  const [previous, latest] = failures
  const common = [...(latest ?? [])].filter((step) => previous?.has(step)).sort()
  if (common.length === 0) {
    throw new Error(
      `the last two attempts of run ${runId} share no failed step outside the ${GATE_JOB} job`
    )
  }
  return { runId, suiteId, attempts: [last - 1, last], failures: common }
}

const property = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((own, key) => (isObject(own) ? own[key] : undefined), value)

// Git shows a single parent for a squash, for a rebase of one commit and for a direct push alike.
// GitHub tells them apart: the check suite records the push from A to B, one merged pull request
// has B as its merge commit, and only a squash is signed by GitHub itself (a rebase never is).
export const proveSquash = (
  revert: SquashRevert,
  suiteId: number,
  api: Pick<RevertApi, "suite" | "commit" | "pulls" | "pull"> = defaultApi
): { pull: number } => {
  const { failed, failedTree, certified } = revert
  const { repository, baseSha: parent } = certified
  const suite = api.suite(repository, suiteId)
  if (
    property(suite, "id") !== suiteId ||
    property(suite, "app", "slug") !== "github-actions" ||
    property(suite, "head_branch") !== "main" ||
    property(suite, "head_sha") !== failed ||
    property(suite, "status") !== "completed" ||
    property(suite, "conclusion") !== "failure" ||
    completeRepository(property(suite, "repository"), repository) === undefined
  ) {
    throw new Error(`check suite ${suiteId} is not the failed Product CI push of ${failed}`)
  }
  if (property(suite, "before") !== parent || property(suite, "after") !== failed) {
    throw new Error(`check suite ${suiteId} did not record one push from ${parent} to ${failed}`)
  }

  const commit = api.commit(repository, failed)
  const parents = property(commit, "parents")
  if (
    property(commit, "sha") !== failed ||
    property(commit, "commit", "tree", "sha") !== failedTree ||
    !Array.isArray(parents) ||
    parents.length !== 1 ||
    property(parents[0], "sha") !== parent
  ) {
    throw new Error(`GitHub does not describe ${failed} as a single commit on top of ${parent}`)
  }
  if (
    property(commit, "committer", "login") !== WEB_FLOW.login ||
    property(commit, "committer", "id") !== WEB_FLOW.id ||
    property(commit, "commit", "verification", "verified") !== true ||
    property(commit, "commit", "verification", "reason") !== "valid"
  ) {
    throw new Error(
      `${failed} is not a squash signed by GitHub; a rebase or direct push is not one`
    )
  }

  const pulls = api.pulls(repository, failed)
  const number = Array.isArray(pulls) ? property(pulls[0], "number") : undefined
  if (!Array.isArray(pulls) || pulls.length !== 1 || !isId(number)) {
    throw new Error(`expected one pull request that introduced ${failed}`)
  }
  const pull = api.pull(repository, number)
  const head = property(pull, "head", "sha")
  if (
    property(pull, "number") !== number ||
    property(pull, "merged") !== true ||
    property(pull, "merge_commit_sha") !== failed ||
    property(pull, "base", "ref") !== "main" ||
    completeRepository(property(pull, "base", "repo"), repository) === undefined
  ) {
    throw new Error(`pull request ${number} was not merged into main as ${failed}`)
  }
  if (typeof head !== "string" || !SHA.test(head) || head === failed) {
    throw new Error(`pull request ${number} has no head of its own: it was merged indirectly`)
  }
  const proposed = api.commit(repository, head)
  if (
    property(proposed, "sha") !== head ||
    property(proposed, "commit", "tree", "sha") !== failedTree
  ) {
    throw new Error(`${failed} does not have the tree of the head of pull request ${number}`)
  }
  return { pull: number }
}

// The certified inventory that stands in for the missing one of the failed squash, or an error with
// the first proof that is missing. Git is checked first: ordinary changes never reach the API.
export const certifiedRevert = (
  base: BaseRef,
  options: { root?: string; env?: NodeJS.ProcessEnv; api?: RevertApi } = {}
): { revert: SquashRevert; failure: FailureProof; pull: number; inventory: Inventory } => {
  const api = options.api ?? defaultApi
  const revert = squashRevert(base, options.root, options.env)
  const { failed, certified } = revert
  const { repository } = certified
  // An inventory exists only after a complete success, even if it expired or was superseded.
  if (
    api
      .artifacts(repository)
      .some(
        ({ name, workflow_run: run }) => name === INVENTORY_ARTIFACT && run?.head_sha === failed
      )
  ) {
    throw new Error(`${failed} already published an inventory, so it did not always fail`)
  }
  const failure = provePersistentFailure(repository, failed, api)
  const { pull } = proveSquash(revert, failure.suiteId, api)
  api.approval(repository, certified.baseSha)
  return { revert, failure, pull, inventory: api.inventory(certified) }
}
