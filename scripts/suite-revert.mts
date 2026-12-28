// The only exception to the exact-base inventory rule (spec 002, CA-18): the exact revert of the last
// squash on main, whose own Product CI keeps failing. The failed commit is never approved; the revert
// has to restore the whole tree of its direct parent plus one revert note, and is compared with the
// certified inventory of that parent. Anything unproven keeps the normal rejection.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { basename } from "node:path"

import {
  type Artifact,
  type BaseRef,
  coherentRuns,
  completeArtifactWorkflowRun,
  completeRepository,
  confirmRun,
  fetchArtifacts,
  fetchBaseInventory,
  fetchInventory,
  gh,
  isBootstrapBase,
  isGreenPush,
  isId,
  isMainPush,
  isText,
  latestMainPush,
  readRun,
  type RunIdentity,
  runIdentity,
  testedCommit,
  type WorkflowRun,
} from "./suite-baseline.mts"
import { git } from "./suite-files.mts"
import { ROOT } from "./suite-projects.mts"
import { type Inventory, INVENTORY_ARTIFACT } from "./suite-report.mts"

// The final job also fails when an inventory or the GitHub API is unavailable, so its own failure
// proves nothing about the commit.
const GATE_JOB = "ci"

// The account that commits and signs what GitHub itself creates.
const WEB_FLOW = { login: "web-flow", id: 19864447 }

const SHA = /^[0-9a-f]{40}$/
// The page size of every list: a list that fills it may go on.
const PAGE = 100

const CHANGESETS = ".changeset"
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
  repositoryId: number
  attempts: [number, number]
  // Every listed run of the failed commit. Pull requests that have it as their head say nothing about
  // the push.
  runs: RunIdentity[]
  failures: string[]
}

export type RevertApi = {
  artifacts: (repository: string) => unknown
  runs: (repository: string, sha: string) => unknown
  attempt: (repository: string, runId: number, attempt: number) => unknown
  jobs: (repository: string, runId: number, attempt: number) => unknown
  suite: (repository: string, suiteId: number) => unknown
  commit: (repository: string, sha: string) => unknown
  pulls: (repository: string, sha: string) => unknown
  pull: (repository: string, number: number) => unknown
  run: (repository: string, runId: number) => unknown
  download: (repository: string, artifact: Artifact) => unknown
  tip: (repository: string) => unknown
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
  run: readRun,
  download: fetchInventory,
  tip: (repository) => read(`repos/${repository}/git/ref/heads/main`),
}

const treeOf = (root: string, commit: string): string =>
  git(root, ["rev-parse", `${commit}^{tree}`]).trim()

const parentsOf = (root: string, commit: string): string[] =>
  git(root, ["rev-list", "--parents", "-n", "1", commit]).trim().split(" ").slice(1)

const gitBytes = (root: string, args: readonly string[]): Buffer => {
  const { status, stdout, stderr } = spawnSync("git", args, {
    cwd: root,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (status !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(stderr)}`)
  return stdout
}

// Path to mode, type and object, only to find the note and to name what differs: treeWith decides.
// Latin-1 keeps each byte of a name apart, and subtrees are listed because one may be empty.
const entriesOf = (root: string, commit: string): Map<string, string> =>
  new Map(
    gitBytes(root, ["ls-tree", "-r", "-t", "-z", "--full-tree", commit])
      .toString("latin1")
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf("\t")
        const [mode, type, object] = line.slice(0, tab).split(" ")
        return [line.slice(tab + 1), type === "tree" ? `${mode} tree` : `${mode} ${type} ${object}`]
      })
  )

// The hash of a tree after one entry is replaced, or inserted in the order of Git. Nothing is
// written: the bytes of every other entry stay as they are in the original object.
const treeWith = (
  root: string,
  tree: string,
  entry: { mode: string; name: string; object: string }
): string => {
  const order = (mode: string, name: string): string => (mode === "40000" ? `${name}/` : name)
  const added = `${entry.mode} ${entry.name}\0${Buffer.from(entry.object, "hex").toString("latin1")}`
  const raw = gitBytes(root, ["cat-file", "tree", tree]).toString("latin1")
  const entries: string[] = []
  let placed = false
  for (let start = 0; start < raw.length; ) {
    const zero = raw.indexOf("\0", start)
    const space = raw.indexOf(" ", start)
    const [mode, name] = [raw.slice(start, space), raw.slice(space + 1, zero)]
    const end = zero + 21
    if (!placed && order(mode, name) >= order(entry.mode, entry.name)) {
      entries.push(added)
      placed = true
    }
    if (name !== entry.name) entries.push(raw.slice(start, end))
    start = end
  }
  if (!placed) entries.push(added)
  const content = Buffer.from(entries.join(""), "latin1")
  return createHash("sha1").update(`tree ${content.length}\0`).update(content).digest("hex")
}

const noteProblem = (
  content: string,
  failed: string,
  packages: readonly string[]
): string | undefined => {
  if (content.includes("\r")) return "has carriage returns: every line has to end in LF"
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
  const note = different.find(
    (path) => NOTE_PATH.test(path) && !before.has(path) && !reverted.has(path)
  )
  const [mode, , object = ""] = after.get(note ?? "")?.split(" ") ?? []
  if (note !== undefined && different.length === 1 && mode !== "100644") {
    throw new Error(`${note} is not a regular file`)
  }
  const certifiedTree = treeOf(root, certifiedSha)
  const restores = (name: string): boolean => {
    const folder = git(root, ["rev-parse", `${certifiedSha}:${CHANGESETS}`]).trim()
    const changesets = treeWith(root, folder, { mode: "100644", name, object })
    const expected = { mode: "40000", name: CHANGESETS, object: changesets }
    return treeWith(root, certifiedTree, expected) === head.tree
  }
  if (note === undefined || !restores(basename(note))) {
    const shown = different
      .slice(0, 5)
      .map((path) => path.replaceAll(/[^ -~]/g, "?"))
      .join(", ")
    throw new Error(
      `the tree has to be the one of ${certifiedSha} plus a single new changeset; ${different.length} path(s) differ${shown ? `: ${shown}` : ""}`
    )
  }
  const show = (blob: string): string => git(root, ["cat-file", "blob", blob])
  const packages = [...after]
    .filter(([path]) => MANIFEST.test(path))
    .map(([, entry]) => entry.split(" ")[2] ?? "")
    .map((blob) => String((JSON.parse(show(blob)) as { name?: unknown }).name))
  const problem = noteProblem(show(object), failed, packages)
  if (problem !== undefined) throw new Error(`the revert note ${note} ${problem}`)
  return {
    failed,
    failedTree: treeOf(root, failed),
    certified: {
      baseSha: certifiedSha,
      baseTree: certifiedTree,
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

const instant = (value: unknown, where: string, moment = "start"): number => {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN
  if (Number.isNaN(time)) throw new Error(`${where} has no valid ${moment} time`)
  return time
}

type Period = { start: number; end: number }

// When a job or a step ran, inside the period of what it belongs to. Equal times are coherent: GitHub
// counts whole seconds.
const periodOf = (item: Raw, outer: Period, where: string): Period => {
  const start = instant(item.started_at, where)
  const end = instant(item.completed_at, where, "end")
  if (start < outer.start || end < start || end > outer.end) {
    throw new Error(`${where} has contradictory times`)
  }
  return { start, end }
}

type Step = Raw & { name: string; number: number }

const isFinishedStep = (step: unknown): step is Step =>
  isObject(step) &&
  isText(step.name) &&
  isId(step.number) &&
  step.status === "completed" &&
  isText(step.conclusion)

// The steps that this attempt itself ran and that failed. A job kept from an earlier attempt is
// listed again with the new attempt number, but with its original start time.
const failedSteps = (
  raw: unknown,
  expected: { runId: number; attempt: number; sha: string; startedAt: number }
): Set<string> => {
  const found = new Set<string>()
  const names = new Set<unknown>()
  for (const job of completeList(raw, "jobs")) {
    const where = `job ${String(job.name)} of attempt ${expected.attempt}`
    if (names.has(job.name)) throw new Error(`${where} is repeated`)
    names.add(job.name)
    if (
      !isText(job.name) ||
      !isText(job.conclusion) ||
      job.run_id !== expected.runId ||
      job.run_attempt !== expected.attempt ||
      job.head_sha !== expected.sha ||
      job.status !== "completed"
    ) {
      throw new Error(`${where} has invalid metadata`)
    }
    if (job.conclusion !== "failure" || job.name === GATE_JOB) continue
    if (instant(job.started_at, where) < expected.startedAt) continue
    const period = periodOf(job, { start: expected.startedAt, end: Infinity }, where)
    const steps: unknown[] = Array.isArray(job.steps) ? job.steps : [undefined]
    if (
      !steps.every(isFinishedStep) ||
      new Set(steps.map(({ number }) => number)).size !== steps.length
    ) {
      throw new Error(`${where} has invalid steps`)
    }
    for (const step of steps) {
      periodOf(step, period, `step ${step.name} of ${where}`)
      if (step.conclusion === "failure") {
        found.add(JSON.stringify([job.name, step.number, step.name]))
      }
    }
  }
  return found
}

const property = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((own, key) => (isObject(own) ? own[key] : undefined), value)

const listedRuns = (
  repository: string,
  sha: string,
  api: Pick<RevertApi, "runs">
): Map<number, RunIdentity> =>
  coherentRuns(completeList(api.runs(repository, sha), "workflow_runs"), { sha, repository })

// Positive proof from the Actions API that the exact push on main failed for good: at least two
// attempts, every one of them ended as failure, and the last two in the same step of the same job.
export const provePersistentFailure = (
  repository: string,
  sha: string,
  api: Pick<RevertApi, "runs" | "attempt" | "jobs"> = defaultApi
): FailureProof => {
  if (!SHA.test(sha)) throw new Error(`invalid failed SHA ${sha}`)
  const runs = [...listedRuns(repository, sha, api).values()]
  for (const run of runs.filter(({ event }) => event !== "pull_request")) {
    if (run.event !== "push" && run.event !== "workflow_dispatch") {
      throw new Error(`run ${run.id} of ${sha} has the unexpected event ${run.event}`)
    }
    if (run.status !== "completed") throw new Error(`run ${run.id} is still pending`)
    if (run.conclusion !== "failure") {
      throw new Error(`run ${run.id} of ${sha} ended as ${String(run.conclusion)}`)
    }
  }
  const [push, ...others] = runs.filter(({ event }) => event === "push")
  if (push === undefined || others.length > 0) {
    throw new Error(`expected one Product CI push run of ${sha}`)
  }
  const { id: runId, attempt: last, suiteId, repositoryId } = push
  if (!isMainPush(push)) throw new Error(`run ${runId} is not a push on main of ${repository}`)
  if (last < 2) {
    throw new Error(`run ${runId} needs at least two attempts to prove a persistent failure`)
  }
  const failures: Set<string>[] = []
  for (let attempt = 1; attempt <= last; attempt += 1) {
    const where = `attempt ${attempt} of run ${runId}`
    const raw = api.attempt(repository, runId, attempt)
    const run = runIdentity(raw, repository)
    if (run.status !== "completed" || run.conclusion !== "failure") {
      throw new Error(`${where} ended as ${run.status}/${String(run.conclusion)}`)
    }
    // Every attempt is the listed run, with nothing but its own number changed.
    confirmRun({ ...push, attempt }, run)
    if (attempt < last - 1) continue
    const startedAt = instant(property(raw, "run_started_at"), where)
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
  const labels = common.map((step) => {
    const [job, , name] = JSON.parse(step) as [string, number, string]
    return `${job} / ${name}`
  })
  return { runId, suiteId, repositoryId, attempts: [last - 1, last], runs, failures: labels }
}

// Git shows a single parent for a squash, for a rebase of one commit and for a direct push alike.
// GitHub tells them apart: the check suite records the push from A to B, one merged pull request
// has B as its merge commit, and only a squash is signed by GitHub itself (a rebase never is).
export const proveSquash = (
  revert: SquashRevert,
  { suiteId, repositoryId }: Pick<FailureProof, "suiteId" | "repositoryId">,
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
    completeRepository(property(suite, "repository"), repository)?.id !== repositoryId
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
  if (
    !Array.isArray(pulls) ||
    pulls.length >= PAGE ||
    !pulls.every(
      (pull) =>
        isId(property(pull, "number")) &&
        isText(property(pull, "base", "ref")) &&
        (property(pull, "merge_commit_sha") === null || isText(property(pull, "merge_commit_sha")))
    )
  ) {
    throw new Error(`the pull requests of ${failed} are malformed or incomplete`)
  }
  const origins = (pulls as unknown[]).filter(
    (pull) =>
      property(pull, "merge_commit_sha") === failed && property(pull, "base", "ref") === "main"
  )
  const number = property(origins[0], "number")
  if (origins.length !== 1 || !isId(number)) {
    throw new Error(`expected one pull request that introduced ${failed}`)
  }
  const pull = api.pull(repository, number)
  const head = property(pull, "head", "sha")
  if (
    property(pull, "number") !== number ||
    property(pull, "merged") !== true ||
    property(pull, "merge_commit_sha") !== failed ||
    property(pull, "base", "ref") !== "main" ||
    completeRepository(property(pull, "base", "repo"), repository)?.id !== repositoryId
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

// Unlike the normal selection, which stays as it is, every artifact has to say whose it is: one that
// does not could belong to the failed squash.
const completeArtifacts = (raw: unknown): Artifact[] => {
  if (!Array.isArray(raw)) throw new Error("the artifact metadata is malformed")
  const ids = new Set<number>()
  for (const artifact of raw as unknown[]) {
    if (
      !isObject(artifact) ||
      !isId(artifact.id) ||
      artifact.name !== INVENTORY_ARTIFACT ||
      typeof artifact.expired !== "boolean" ||
      completeArtifactWorkflowRun(artifact.workflow_run) === undefined
    ) {
      throw new Error(
        `an artifact ${INVENTORY_ARTIFACT} has incomplete metadata (id ${String(property(artifact, "id"))})`
      )
    }
    if (ids.has(artifact.id)) throw new Error(`artifact ${artifact.id} is listed more than once`)
    ids.add(artifact.id)
  }
  return raw as Artifact[]
}

// The artifacts of one commit, each with its run. One belongs to the commit by its run or by its SHA,
// and then all that it says has to agree with that run; only the others are somebody else's.
const artifactsOf = (
  sha: string,
  runs: ReadonlyMap<number, RunIdentity>,
  artifacts: readonly Artifact[]
): { artifact: Artifact; run: RunIdentity }[] =>
  artifacts.flatMap((artifact) => {
    const owner = artifact.workflow_run
    const run = runs.get(owner.id)
    if (run === undefined && owner.head_sha !== sha) return []
    if (
      run === undefined ||
      owner.head_sha !== run.sha ||
      owner.head_branch !== run.branch ||
      owner.repository_id !== run.repositoryId ||
      owner.head_repository_id !== run.headRepositoryId
    ) {
      throw new Error(`artifact ${artifact.id} of run ${owner.id} contradicts the runs of ${sha}`)
    }
    return [{ artifact, run }]
  })

// The parent is certified like any base on main, by its latest push event with the last attempt green,
// and here also by the inventory which that very event published, both from the repository in which the
// squash failed. No other run stands in for it, not even an earlier push.
const certifiedInventory = (
  certified: BaseRef,
  repositoryId: number,
  artifacts: readonly Artifact[],
  api: Pick<RevertApi, "runs" | "run" | "download">
): Inventory => {
  const { repository, baseSha } = certified
  const listed = completeList(api.runs(repository, baseSha), "workflow_runs")
  const runs = coherentRuns(listed, { sha: baseSha, repository })
  if ([...runs.values()].some((run) => run.event === "push" && !isMainPush(run))) {
    throw new Error(`the parent ${baseSha} has a push run that is not on main of ${repository}`)
  }
  const push = latestMainPush(runs)
  if (push === undefined) throw new Error(`the parent ${baseSha} has no Product CI push run`)
  if (!isGreenPush(push) || push.repositoryId !== repositoryId) {
    throw new Error(
      `the latest push run ${push.id} of the parent ${baseSha} is not a completed successful one`
    )
  }
  const own = artifactsOf(baseSha, runs, artifacts)
    .filter(({ run }) => run.id === push.id)
    .map(({ artifact }) => artifact)
  if (own.length === 0) {
    throw new Error(
      `there is no ${INVENTORY_ARTIFACT} of the push run ${push.id} of the parent ${baseSha} itself`
    )
  }
  return fetchBaseInventory(certified, {
    artifacts: () => own,
    run: (_repository, runId) => {
      const run = api.run(repository, runId)
      confirmRun(push, runIdentity(run, repository))
      return run as WorkflowRun
    },
    download: (artifact) => api.download(repository, artifact),
    mainPushRuns: () => listed as unknown as WorkflowRun[],
  })
}

// GitHub cannot be read all at once, and the failed push may run again, or another event of its commit
// may begin, while the parent is certified. What decided is read once more: the list for new runs, and
// the detail of the push because the list may be late. Pull requests still decide nothing.
const reconfirmFailure = (
  repository: string,
  sha: string,
  { runId, runs }: Pick<FailureProof, "runId" | "runs">,
  api: Pick<RevertApi, "runs" | "run">
): void => {
  const decisive = (items: readonly RunIdentity[]): string =>
    JSON.stringify(
      items.filter(({ event }) => event !== "pull_request").sort((a, b) => a.id - b.id)
    )
  const listed = [...listedRuns(repository, sha, api).values()]
  const current = runIdentity(api.run(repository, runId), repository)
  const push = runs.filter(({ id }) => id === runId)
  if (decisive(listed) !== decisive(runs) || JSON.stringify([current]) !== JSON.stringify(push)) {
    throw new Error(`the runs of ${sha} changed while its revert was being certified`)
  }
}

// A rerun of a pull request repeats its old event, although main may have moved on since. Only the
// remote says where main is now; the event of a push already names the commit that it follows.
const proveTip = (repository: string, failed: string, api: Pick<RevertApi, "tip">): void => {
  const tip = api.tip(repository)
  const sha = property(tip, "object", "sha")
  if (
    property(tip, "ref") !== "refs/heads/main" ||
    property(tip, "object", "type") !== "commit" ||
    sha !== failed
  ) {
    throw new Error(`main is not at the failed squash ${failed} any more, but at ${String(sha)}`)
  }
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
  const artifacts = completeArtifacts(api.artifacts(repository))
  const failure = provePersistentFailure(repository, failed, api)
  // An inventory exists only after a complete success, even if it expired or was superseded. Only
  // one of a pull request that is known to be beside main leaves the failure of the push standing,
  // and the detail of that run has to agree with the list.
  const confirmed = new Set<number>()
  const runs = new Map(failure.runs.map((run) => [run.id, run]))
  for (const { run: side } of artifactsOf(failed, runs, artifacts)) {
    if (side.event !== "pull_request") {
      throw new Error(
        `there is an inventory of ${failed} that does not come from a side pull request, so the push did not always fail`
      )
    }
    if (!confirmed.has(side.id)) {
      confirmRun(side, runIdentity(api.run(repository, side.id), repository))
      confirmed.add(side.id)
    }
  }
  const { pull } = proveSquash(revert, failure, api)
  const inventory = certifiedInventory(certified, failure.repositoryId, artifacts, api)
  // The last proofs, as close as possible to the result.
  reconfirmFailure(repository, failed, failure, api)
  if ((options.env ?? process.env).GITHUB_EVENT_NAME === "pull_request") {
    proveTip(repository, failed, api)
  }
  return { revert, failure, pull, inventory }
}
