// The inventory of the exact base tested by this CI, from a successful Product CI run in this
// repository. There is no fallback to an ancestor: the base must have its own complete inventory,
// except for the single real adoption commit that predates the suite gate and for the exact revert of
// a failed squash (suite-revert.mts).
import { spawnSync } from "node:child_process"
import { crc32, inflateRawSync } from "node:zlib"

import { git } from "./suite-files.mts"
import { type Exceptions, EXCEPTIONS_FILE, parseExceptions, ROOT } from "./suite-projects.mts"
import {
  INVENTORY_ARTIFACT,
  type Inventory,
  type InventoryOutcome,
  parseInventory,
  PRODUCT_CI_WORKFLOW,
} from "./suite-report.mts"

// Only the exact adoption base (#44 merge) may bootstrap before the gate is merged. Every later
// base needs its own successful CI inventory and its own exceptions file, even if the script or the
// inventory is missing from its tree; historical pre-gate exceptions are not carried forward.
export const BOOTSTRAP_BASE_SHA = "333b44399ccb596776eec43122005a9b5d30a945"
export const isBootstrapBase = (baseSha: string): boolean => baseSha === BOOTSTRAP_BASE_SHA

// The r5 Product CI artifact independently verified against the recorded job logs is the only
// reference for the adoption base. It is a transition proof for this exact base, not an inventory
// of 333b4439; later bases must use their own inventory without this projection.
export const ADOPTION_REFERENCE = {
  repository: "alfredo-petri/portfolio",
  runId: 52091344488,
  artifactId: 17969341646,
  logsId: 52068787936,
  headSha: "6134f6cbb625a35eb3de614d4255b7b92c9fa3fb",
  tree: "eef7f728da70e21adcfa33e002a591272852528c",
} as const
export const ADOPTION_GUARD_FILES = new Set([
  "scripts/suite-baseline.test.mts",
  "scripts/suite-cli.test.mts",
  "scripts/suite-local.test.mts",
  "scripts/suite-projects.test.mts",
  "scripts/suite-report.test.mts",
])
const DEPLOY_CLI = "infra/deploy/test/integration/cli.integration.test.mts"
const DEPLOY_CRASH = "infra/deploy/test/integration/cli-crash.integration.test.mts"
const DEPLOY_PROVEN = "infra/deploy/test/integration/cli-proven.integration.test.mts"
const DEPLOY_OUTLIVES = "infra/deploy/test/integration/cli-outlives.integration.test.mts"
const PROVEN_GROUPS = new Set([
  "operator CLI: what is down or unproven at the end is never exit 0",
  "operator CLI: two at the same time",
])
const OUTLIVES_GROUP = "operator CLI: a client that outlives its operation"

export type Artifact = {
  id: number
  name?: string
  expired: boolean
  workflow_run: {
    id: number
    head_sha: string
    head_branch?: string
    head_repository_id: number
    repository_id: number
  }
}

export type WorkflowRun = {
  id: number
  path: string
  event: string
  status: string
  conclusion: string | null
  head_sha: string
  head_branch?: string
  run_number?: number
  run_attempt?: number
  check_suite_id?: number
  repository: { id?: number; full_name?: string }
  head_repository: { id?: number; full_name?: string }
}

export type BaseRef = {
  baseSha: string
  baseTree: string
  repository: string
  // Only for a pull request to a branch other than main. Every other base is a commit of main and
  // needs its own green push.
  stacked?: true
}

export const repositoryFromGit = (root: string): string => {
  const remote = git(root, ["remote", "get-url", "origin"]).trim()
  const match = /github\.com[:/]([^/]+\/[^/.]+)(?:\.git)?$/.exec(remote)
  if (!match?.[1]) throw new Error(`cannot determine the repository from origin: ${remote}`)
  return match[1]
}

export const repositoryOf = (root = ROOT, env: NodeJS.ProcessEnv = process.env): string =>
  env.GITHUB_REPOSITORY ?? repositoryFromGit(root)

const errorText = (error: unknown): string => {
  const text = error instanceof Error ? error.message : String(error)
  return text.trim().length > 0 ? text : "unknown error"
}

export const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0

export const isText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0

// What identifies a run and says how it ended. Every authorization reads runs only through here, so
// that a list and the detail of the same run can be compared field by field.
export type RunIdentity = {
  id: number
  // Its place among the runs of the workflow. A rerun keeps it.
  number: number
  attempt: number
  suiteId: number
  path: string
  event: string
  sha: string
  branch: string
  status: string
  conclusion: string | null
  repositoryId: number
  headRepositoryId: number
  headRepository: string
}

export const runIdentity = (raw: unknown, repository: string): RunIdentity => {
  const run = (raw ?? {}) as Partial<Record<keyof WorkflowRun, unknown>>
  const own = completeRepository(run.repository, repository)
  const head = (run.head_repository ?? {}) as { id?: unknown; full_name?: unknown }
  const { id, run_number: number, run_attempt: attempt, check_suite_id: suiteId } = run
  const { path, event, status, head_sha: sha, head_branch: branch, conclusion } = run
  if (
    !isId(id) ||
    !isId(number) ||
    !isId(attempt) ||
    !isId(suiteId) ||
    !isText(path) ||
    !isText(event) ||
    !isText(sha) ||
    !isText(branch) ||
    !isText(status) ||
    own === undefined ||
    !isId(head.id) ||
    !isText(head.full_name) ||
    (head.id === own.id) !== (head.full_name === own.full_name) ||
    // Only a completed run has a conclusion.
    (status === "completed" ? !isText(conclusion) : conclusion !== null)
  ) {
    throw new Error(`run ${String(id)} has incomplete or contradictory metadata`)
  }
  return {
    ...{ id, number, attempt, suiteId, path, event, sha, branch, status },
    conclusion: isText(conclusion) ? conclusion : null,
    repositoryId: own.id,
    headRepositoryId: head.id,
    headRepository: head.full_name,
  }
}

// The runs of one commit, by id. Different runs may end differently; one run listed twice may not
// be counted at all, because nothing says which line is true.
export const coherentRuns = (
  raw: readonly unknown[],
  expected: { sha: string; repository: string }
): Map<number, RunIdentity> => {
  const runs = new Map<number, RunIdentity>()
  for (const item of raw) {
    const run = runIdentity(item, expected.repository)
    if (runs.has(run.id)) throw new Error(`run ${run.id} is listed more than once`)
    const twin = [...runs.values()].find(({ number }) => number === run.number)
    if (twin) {
      throw new Error(`runs ${twin.id} and ${run.id} have the same run number ${run.number}`)
    }
    if (run.sha !== expected.sha || run.path !== PRODUCT_CI_WORKFLOW) {
      throw new Error(`run ${run.id} is not a Product CI run of ${expected.sha}`)
    }
    runs.set(run.id, run)
  }
  if (new Set([...runs.values()].map(({ repositoryId }) => repositoryId)).size > 1) {
    throw new Error(`the runs of ${expected.sha} belong to different repositories`)
  }
  return runs
}

export const confirmRun = (listed: RunIdentity, detail: RunIdentity): void => {
  if (JSON.stringify(listed) !== JSON.stringify(detail)) {
    throw new Error(`run ${listed.id} contradicts its own listing`)
  }
}

// Only a push on main of the repository itself says how a commit of main ended, green or not. Runs
// of pull requests may come from any branch and from forks.
export const isMainPush = (run: RunIdentity): boolean =>
  run.event === "push" && run.branch === "main" && run.headRepositoryId === run.repositoryId

// What certifies a commit of main. A pull request with the same commit as its head never does.
export const isGreenPush = (run: RunIdentity): boolean =>
  isMainPush(run) && run.status === "completed" && run.conclusion === "success"

// main may return to a commit in another push. Its latest event is the one with the greatest run
// number of GitHub: a recent rerun of an earlier event does not make it later.
export const latestMainPush = (runs: ReadonlyMap<number, RunIdentity>): RunIdentity | undefined =>
  [...runs.values()].filter(isMainPush).sort((a, b) => b.number - a.number)[0]

// The push that releases a commit of main: only the latest one, and only while its last attempt is
// green. An earlier event says nothing about it.
const authorizingPush = (runs: ReadonlyMap<number, RunIdentity>): RunIdentity | undefined => {
  const latest = latestMainPush(runs)
  return latest && isGreenPush(latest) ? latest : undefined
}

type PushApi = {
  runs: (repository: string, sha: string) => readonly unknown[]
  run: (repository: string, runId: number) => unknown
}

// What releases the commit right now, in the list and in the detail.
const readApproval = (repository: string, sha: string, api: PushApi): RunIdentity | undefined => {
  const push = authorizingPush(coherentRuns(api.runs(repository, sha), { sha, repository }))
  if (push) confirmRun(push, runIdentity(api.run(repository, push.id), repository))
  return push
}

// Between the first proof and the result there are downloads and checks, and meanwhile the push may
// run again or stop being the latest. Whoever publishes calls this at the very end, once: only the
// same event and attempt still release the commit, not another one, even if it is green too.
export const reconfirmApproval = (
  repository: string,
  approval: RunIdentity,
  api: PushApi = { runs: fetchMainPushRuns, run: readRun }
): void => {
  let current: RunIdentity | undefined
  let reason = ""
  try {
    current = readApproval(repository, approval.sha, api)
  } catch (error) {
    reason = `: ${errorText(error)}`
  }
  if (JSON.stringify(current) !== JSON.stringify(approval)) {
    throw new Error(
      `the push run ${approval.id} that released ${approval.sha} is not confirmed at the end${reason}`
    )
  }
}

export const readMainTip = (repository: string): unknown =>
  JSON.parse(gh(["api", `repos/${repository}/git/ref/heads/main`])) as unknown

// Only the remote says where main is now: an event that runs again repeats its old commit.
export const assertMainTip = (
  repository: string,
  sha: string,
  read: (repository: string) => unknown = readMainTip
): void => {
  const tip = read(repository) as { ref?: unknown; object?: Record<string, unknown> } | null
  const current = tip?.object?.sha
  if (tip?.ref !== "refs/heads/main" || tip.object?.type !== "commit" || current !== sha) {
    throw new Error(`main is not at ${sha} any more, but at ${String(current)}`)
  }
}

export const assertMainPushApproval = (
  repository: string,
  sha: string,
  runs?: readonly WorkflowRun[],
  detail: (repository: string, runId: number) => unknown = readRun
): RunIdentity => {
  let approval: RunIdentity | undefined
  let reason = ""
  try {
    approval = readApproval(repository, sha, {
      runs: () => runs ?? fetchMainPushRuns(repository, sha),
      run: detail,
    })
  } catch (error) {
    reason = `: ${errorText(error)}`
  }
  if (!approval) {
    throw new Error(
      `manual inventory recovery requires an independent completed successful Product CI push on main for exact SHA ${sha} of ${repository}; cannot recover without that proof${reason}`
    )
  }
  return approval
}

export type RecoveryDispatch = { sha: string; tree: string; repository: string }

// Manual recovery is only the Product CI workflow_dispatch on the current main commit. The caller
// must confirm the exact SHA in the workflow input; other refs, missing input, invalid or zero SHAs
// cannot reconstruct a base inventory or stand in for a pull-request/push run.
export const recoveryDispatch = (
  root = ROOT,
  env: NodeJS.ProcessEnv = process.env
): RecoveryDispatch | undefined => {
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") return undefined
  const problems: string[] = []
  if (env.GITHUB_REF !== "refs/heads/main") {
    problems.push(`ref ${String(env.GITHUB_REF)} is not refs/heads/main`)
  }
  const sha = env.GITHUB_SHA?.trim() ?? ""
  if (!/^[0-9a-f]{40}$/.test(sha) || /^0+$/.test(sha)) {
    problems.push("GITHUB_SHA is missing, zero or not a full commit SHA")
  }
  const confirm = env.RECOVERY_SHA?.trim() ?? ""
  if (!/^[0-9a-f]{40}$/.test(confirm) || /^0+$/.test(confirm)) {
    problems.push("confirm_sha (RECOVERY_SHA) is missing, zero or not a full commit SHA")
  } else if (sha.length > 0 && confirm !== sha) {
    problems.push(`confirm_sha ${confirm} differs from the dispatched SHA ${sha}`)
  }
  const head = git(root, ["rev-parse", "HEAD"]).trim()
  const tree = git(root, ["rev-parse", "HEAD^{tree}"]).trim()
  if (sha.length > 0 && head !== sha) {
    problems.push(`checked-out HEAD ${head} differs from the dispatched SHA ${sha}`)
  }
  if (confirm.length > 0 && head !== confirm) {
    problems.push(`confirm_sha ${confirm} differs from checked-out HEAD ${head}`)
  }
  if (problems.length > 0) {
    throw new Error(`manual inventory recovery rejected: ${problems.join("; ")}`)
  }
  return {
    sha: head,
    tree,
    repository: env.GITHUB_REPOSITORY ?? repositoryFromGit(root),
  }
}

// In a pull-request checkout HEAD is the merge commit tested; HEAD^1 is the exact base branch commit.
// In a main push the exact previous main commit is github.event.before: never HEAD^1 from another
// history or an ancestor found later. The head SHA for the artifact is never the merge SHA on a PR.
export const resolveBaseRef = (root = ROOT, env: NodeJS.ProcessEnv = process.env): BaseRef => {
  const repository = env.GITHUB_REPOSITORY ?? repositoryFromGit(root)
  if (env.GITHUB_EVENT_NAME === "push") {
    const before = env.GITHUB_EVENT_BEFORE?.trim() ?? ""
    if (!/^[0-9a-f]{40}$/.test(before) || /^0+$/.test(before)) {
      throw new Error(
        "the push base is unavailable: github.event.before (GITHUB_EVENT_BEFORE) must be the exact previous commit SHA"
      )
    }
    const exists = spawnSync("git", ["cat-file", "-e", `${before}^{commit}`], {
      cwd: root,
      encoding: "utf8",
    })
    if (exists.status !== 0) {
      throw new Error(`the push base ${before} is not a commit in this checkout`)
    }
    const head = git(root, ["rev-parse", "HEAD"]).trim()
    const declared = env.GITHUB_SHA?.trim()
    if (declared !== undefined) {
      if (!/^[0-9a-f]{40}$/.test(declared) || /^0+$/.test(declared)) {
        throw new Error("the push head SHA is invalid")
      }
      if (declared !== head) {
        throw new Error(`checked-out HEAD ${head} differs from the pushed SHA ${declared}`)
      }
    }
    const baseTree = git(root, ["rev-parse", `${before}^{tree}`]).trim()
    return { baseSha: before, baseTree, repository }
  }
  const parent = git(root, ["rev-parse", "HEAD^1"]).trim()
  const baseTree = git(root, ["rev-parse", `${parent}^{tree}`]).trim()
  const target = env.GITHUB_BASE_REF?.trim() ?? ""
  const stacked = env.GITHUB_EVENT_NAME === "pull_request" && target !== "" && target !== "main"
  return { baseSha: parent, baseTree, repository, ...(stacked ? { stacked } : {}) }
}

// The commit and tree of the repository tree that this CI tested, suitable for the inventory artifact.
// For a pull request this is the PR head commit (HEAD^2), never the synthetic merge commit.
export const testedCommit = (
  root = ROOT,
  env: NodeJS.ProcessEnv = process.env
): { commit: string; tree: string } => {
  if (env.GITHUB_EVENT_NAME === "pull_request") {
    const head = git(root, ["rev-parse", "HEAD^2"]).trim()
    const tree = git(root, ["rev-parse", "HEAD^{tree}"]).trim()
    const headTree = git(root, ["rev-parse", `${head}^{tree}`]).trim()
    if (tree !== headTree) {
      throw new Error(
        "the pull-request merge tree differs from its head tree; do not publish an inventory"
      )
    }
    const declared = env.GITHUB_HEAD_SHA
    if (declared !== undefined && declared !== head) {
      throw new Error(`pull-request head SHA ${declared} differs from HEAD^2 ${head}`)
    }
    return { commit: head, tree }
  }
  const commit = git(root, ["rev-parse", "HEAD"]).trim()
  const tree = git(root, ["rev-parse", "HEAD^{tree}"]).trim()
  const declared = env.GITHUB_SHA?.trim()
  if (declared !== undefined && declared !== commit) {
    throw new Error(`checked-out HEAD ${commit} differs from GITHUB_SHA ${declared}`)
  }
  return { commit, tree }
}

export type ArtifactSelection = { candidates: number; valid: Artifact[]; errors: string[] }

// Validates the provenance metadata of all artifacts of the exact base SHA. Ancestor artifacts and
// other SHAs are never considered. Content equivalence is checked by fetchBaseInventory.
export const selectInventoryArtifacts = (options: {
  baseSha: string
  repository: string
  artifacts: readonly Artifact[]
  runs: readonly WorkflowRun[] | ReadonlyMap<number, WorkflowRun>
  // Independent successful push-on-main runs for the exact base SHA. Required to trust any
  // workflow_dispatch artifact, both during recovery and when that artifact later becomes a base.
  mainPushRuns?: readonly WorkflowRun[]
  // False only for a stacked pull request and for the fixed adoption reference.
  requireMainPush?: boolean
}): ArtifactSelection => {
  const { baseSha, repository, artifacts, requireMainPush = true } = options
  const runOf = (id: number): WorkflowRun | undefined =>
    options.runs instanceof Map
      ? options.runs.get(id)
      : (options.runs as readonly WorkflowRun[]).find((run) => run.id === id)
  let pushes = new Map<number, RunIdentity>()
  let approval: RunIdentity | undefined
  let contradiction: string | undefined
  try {
    pushes = coherentRuns(options.mainPushRuns ?? [], { sha: baseSha, repository })
    const push = authorizingPush(pushes)
    const detail = push && runOf(push.id)
    // Without its detail the push authorizes no other run; a push artifact brings its own.
    if (detail) {
      confirmRun(push, runIdentity(detail, repository))
      approval = push
    }
  } catch (error) {
    contradiction = errorText(error)
  }
  const hasGreenPush = (run: WorkflowRun): boolean =>
    approval !== undefined && approval.repositoryId === run.repository?.id
  const candidates = artifacts.filter(
    (artifact) =>
      artifact.name === INVENTORY_ARTIFACT && artifact.workflow_run?.head_sha === baseSha
  )
  const errors: string[] = []
  const valid: Artifact[] = []
  for (const artifact of candidates) {
    const problems: string[] = []
    if (artifact.expired) problems.push("artifact expired")
    if (contradiction !== undefined) problems.push(contradiction)
    if (
      requireMainPush &&
      (typeof artifact.expired !== "boolean" ||
        completeArtifactWorkflowRun(artifact.workflow_run) === undefined)
    ) {
      problems.push("artifact with incomplete identity or expiration")
    }
    const run = runOf(artifact.workflow_run.id)
    if (!run) {
      problems.push("workflow run metadata missing")
    } else {
      if (run.id !== artifact.workflow_run.id) problems.push("run id mismatch")
      if (requireMainPush) {
        try {
          const own = runIdentity(run, repository)
          const listed = pushes.get(own.id)
          if (listed !== undefined) confirmRun(listed, own)
          if (own.event === "push" && (listed === undefined || !isGreenPush(own))) {
            problems.push("run is not a certified push on main")
          } else if (own.event === "push" && !hasGreenPush(run)) {
            problems.push("the latest push on main of the exact base SHA is not green")
          }
        } catch (error) {
          problems.push(errorText(error))
        }
      }
      if (run.path !== PRODUCT_CI_WORKFLOW) problems.push(`wrong workflow ${run.path}`)
      if (run.status !== "completed" || run.conclusion !== "success") {
        problems.push(`run not successful (${run.status}/${run.conclusion})`)
      }
      if (run.head_sha !== baseSha) problems.push("run head SHA differs from base")
      if (!["push", "pull_request", "workflow_dispatch"].includes(run.event)) {
        problems.push(`unexpected event ${run.event}`)
      }
      if (run.event === "workflow_dispatch") {
        if (run.head_branch !== "main") {
          problems.push(`manual recovery dispatch is not on main (${String(run.head_branch)})`)
        }
        if (!hasGreenPush(run)) {
          problems.push(
            "manual recovery dispatch lacks an independent completed successful Product CI push on main for the exact base SHA"
          )
        }
      }
      if (requireMainPush && run.event === "pull_request" && !hasGreenPush(run)) {
        problems.push(
          "pull request inventory lacks an independent completed successful Product CI push on main for the exact base SHA"
        )
      }
      if (run.repository?.full_name !== repository) {
        problems.push(`different repository ${String(run.repository?.full_name)}`)
      }
      if (run.head_repository?.full_name !== repository) {
        problems.push(
          `different head repository ${String(run.head_repository?.full_name)} (forks are not usable)`
        )
      }
      if (run.repository?.id !== run.head_repository?.id) {
        problems.push("run and head repository ids differ")
      }
      if (
        artifact.workflow_run.repository_id !== undefined &&
        run.repository?.id !== undefined &&
        artifact.workflow_run.repository_id !== run.repository.id
      ) {
        problems.push("artifact repository id differs from its run")
      }
      if (
        artifact.workflow_run.head_repository_id !== undefined &&
        run.head_repository?.id !== undefined &&
        artifact.workflow_run.head_repository_id !== run.head_repository.id
      ) {
        problems.push("artifact head repository id differs from its run")
      }
    }
    if (problems.length > 0) {
      errors.push(
        `artifact ${artifact.id} (run ${artifact.workflow_run.id}): ${problems.join("; ")}`
      )
    } else valid.push(artifact)
  }
  return { candidates: candidates.length, valid, errors }
}

// Metadata-only selection for callers that hold a single artifact. Multiple candidates require
// downloading and validating equivalent content in fetchBaseInventory, never guessing.
export const selectInventoryArtifact = (options: {
  baseSha: string
  repository: string
  artifacts: readonly Artifact[]
  runs: readonly WorkflowRun[] | ReadonlyMap<number, WorkflowRun>
  mainPushRuns?: readonly WorkflowRun[]
}): Artifact => {
  const selection = selectInventoryArtifacts(options)
  if (selection.candidates === 0) {
    throw new Error(
      `No ${INVENTORY_ARTIFACT} artifact for the exact base ${options.baseSha} of ${options.repository} from a successful ${PRODUCT_CI_WORKFLOW} run; run the Product CI on that exact commit and retry`
    )
  }
  if (selection.valid.length === 0) {
    throw new Error(
      `No valid ${INVENTORY_ARTIFACT} artifact for base ${options.baseSha} of ${options.repository}: ${selection.errors.join(" | ")}`
    )
  }
  if (selection.valid.length > 1) {
    throw new Error(
      `Multiple ${INVENTORY_ARTIFACT} artifacts for base ${options.baseSha} need content equivalence validation: ${selection.valid.map(({ id }) => id).join(", ")}`
    )
  }
  const chosen = selection.valid[0]
  if (!chosen) throw new Error("No valid inventory artifact")
  return chosen
}

export const validateInventoryForBase = (inventory: Inventory, expected: BaseRef): string[] => {
  const problems: string[] = []
  if (inventory.workflow !== PRODUCT_CI_WORKFLOW) problems.push("wrong workflow")
  if (inventory.repository !== expected.repository) problems.push("different repository")
  if (inventory.commit !== expected.baseSha) {
    problems.push(`commit ${inventory.commit} is not the exact base SHA ${expected.baseSha}`)
  }
  if (inventory.tree !== expected.baseTree) {
    problems.push(`tree ${inventory.tree} is not the base tree ${expected.baseTree}`)
  }
  return problems
}

export const gh = (args: readonly string[]): string => {
  const { status, stdout, stderr } = spawnSync("gh", args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
  if (status !== 0) throw new Error(`gh ${args.join(" ")} failed: ${stderr}`)
  return stdout
}

export const readRun = (repository: string, runId: number): WorkflowRun =>
  JSON.parse(gh(["api", `repos/${repository}/actions/runs/${runId}`])) as WorkflowRun

export const fetchMainPushRuns = (repository: string, sha: string): WorkflowRun[] => {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`invalid exact push SHA ${sha}`)
  const raw = gh([
    "api",
    `repos/${repository}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${sha}&per_page=100`,
  ])
  const parsed = JSON.parse(raw) as { total_count?: unknown; workflow_runs?: unknown } | null
  if (typeof parsed !== "object" || parsed === null || !Array.isArray(parsed.workflow_runs)) {
    throw new Error("GitHub Actions push-run metadata is malformed")
  }
  if (parsed.total_count !== parsed.workflow_runs.length) {
    throw new Error(
      `GitHub Actions push-run metadata is incomplete (${String(parsed.total_count)} runs, ${parsed.workflow_runs.length} listed)`
    )
  }
  return parsed.workflow_runs as WorkflowRun[]
}

export const fetchArtifacts = (repository: string): Artifact[] => {
  const pages = gh([
    ...["api", "--paginate", "--jq", ".artifacts[]"],
    `repos/${repository}/actions/artifacts?name=${INVENTORY_ARTIFACT}&per_page=100`,
  ])
  return pages
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Artifact)
}

// Minimal single-file ZIP reader (stored or deflate) so the gate does not depend on an external
// unzip binary. Artifacts are tiny, single-entry GitHub ZIP archives.
export const unpackArtifactInventory = (zip: Buffer): string => {
  const EOCD = Buffer.from([0x50, 0x4b, 0x05, 0x06])
  const central = Buffer.from([0x50, 0x4b, 0x01, 0x02])
  const local = Buffer.from([0x50, 0x4b, 0x03, 0x04])
  const eocd = zip.lastIndexOf(EOCD)
  if (eocd < 0 || eocd + 22 > zip.length) throw new Error("not a ZIP archive")
  const entries = zip.readUInt16LE(eocd + 10)
  const directorySize = zip.readUInt32LE(eocd + 12)
  const directoryOffset = zip.readUInt32LE(eocd + 16)
  if (entries === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new Error("ZIP64 artifacts are not supported")
  }
  let offset = directoryOffset
  const end = directoryOffset + directorySize
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > end || !zip.subarray(offset, offset + 4).equals(central)) {
      throw new Error("malformed ZIP central directory")
    }
    const flags = zip.readUInt16LE(offset + 8)
    const method = zip.readUInt16LE(offset + 10)
    // The local header may leave the checksum and the sizes for after the data, as GitHub does.
    const checksum = zip.readUInt32LE(offset + 16)
    const compressedSize = zip.readUInt32LE(offset + 20)
    const uncompressedSize = zip.readUInt32LE(offset + 24)
    const nameLength = zip.readUInt16LE(offset + 28)
    const extraLength = zip.readUInt16LE(offset + 30)
    const commentLength = zip.readUInt16LE(offset + 32)
    const localOffset = zip.readUInt32LE(offset + 42)
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8")
    offset += 46 + nameLength + extraLength + commentLength
    if (name !== "inventory.json") continue
    if ((flags & 1) !== 0) throw new Error("encrypted ZIP entry")
    if (
      localOffset + 30 > zip.length ||
      !zip.subarray(localOffset, localOffset + 4).equals(local)
    ) {
      throw new Error("malformed ZIP local header")
    }
    const localName = zip.readUInt16LE(localOffset + 26)
    const localExtra = zip.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localName + localExtra
    if (dataStart + compressedSize > zip.length) throw new Error("truncated ZIP entry")
    const compressed = zip.subarray(dataStart, dataStart + compressedSize)
    let content: Buffer
    if (method === 0) content = Buffer.from(compressed)
    else if (method === 8) content = inflateRawSync(compressed)
    else throw new Error(`unsupported ZIP compression ${method}`)
    if (content.length !== uncompressedSize) throw new Error("ZIP entry size mismatch")
    if (crc32(content) !== checksum) throw new Error("ZIP entry checksum mismatch")
    return content.toString("utf8")
  }
  throw new Error("artifact ZIP has no inventory.json")
}

export const fetchInventory = (repository: string, artifact: Artifact): unknown => {
  const result = spawnSync(
    "gh",
    ["api", `repos/${repository}/actions/artifacts/${artifact.id}/zip`],
    { encoding: "buffer", maxBuffer: 128 * 1024 * 1024 }
  )
  if (result.status !== 0) {
    throw new Error(`could not download artifact ${artifact.id}: ${String(result.stderr)}`)
  }
  const zip = Buffer.isBuffer(result.stdout)
    ? result.stdout
    : Buffer.from(result.stdout as string | Uint8Array)
  return JSON.parse(unpackArtifactInventory(zip)) as unknown
}

type AdoptionApi = {
  artifacts: (repository: string) => Artifact[]
  run: (repository: string, runId: number) => WorkflowRun
  download?: (artifact: Artifact) => unknown
}

const defaultAdoptionApi = (): AdoptionApi => ({
  artifacts: fetchArtifacts,
  run: readRun,
  download: (artifact) => fetchInventory(ADOPTION_REFERENCE.repository, artifact),
})

export const completeRepository = (
  repository: unknown,
  expectedName: string
): { id: number; full_name: string } | undefined => {
  if (typeof repository !== "object" || repository === null || Array.isArray(repository)) {
    return undefined
  }
  const raw = repository as { id?: unknown; full_name?: unknown }
  if (
    typeof raw.id !== "number" ||
    !Number.isSafeInteger(raw.id) ||
    raw.id <= 0 ||
    raw.full_name !== expectedName
  ) {
    return undefined
  }
  return { id: raw.id, full_name: raw.full_name }
}

export const completeArtifactWorkflowRun = (
  value: unknown
):
  | {
      id: number
      head_sha: string
      repository_id: number
      head_repository_id: number
    }
  | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (
    typeof raw.id !== "number" ||
    !Number.isSafeInteger(raw.id) ||
    raw.id <= 0 ||
    typeof raw.head_sha !== "string" ||
    !/^[0-9a-f]{40}$/.test(raw.head_sha) ||
    typeof raw.repository_id !== "number" ||
    !Number.isSafeInteger(raw.repository_id) ||
    raw.repository_id <= 0 ||
    typeof raw.head_repository_id !== "number" ||
    !Number.isSafeInteger(raw.head_repository_id) ||
    raw.head_repository_id <= 0
  ) {
    return undefined
  }
  return {
    id: raw.id,
    head_sha: raw.head_sha,
    repository_id: raw.repository_id,
    head_repository_id: raw.head_repository_id,
  }
}

export const fetchAdoptionReference = (
  expected: BaseRef = resolveBaseRef(),
  api?: AdoptionApi
): Inventory => {
  const reference = ADOPTION_REFERENCE
  if (expected.baseSha !== BOOTSTRAP_BASE_SHA) {
    throw new Error(
      `the validated adoption transition reference applies only to base ${BOOTSTRAP_BASE_SHA}, not ${expected.baseSha}`
    )
  }
  if (expected.repository !== reference.repository) {
    throw new Error(
      `the validated adoption transition reference belongs to ${reference.repository}, not ${expected.repository}`
    )
  }
  const resolved = api ?? defaultAdoptionApi()
  const artifacts = resolved.artifacts(reference.repository)
  if (!Array.isArray(artifacts)) {
    throw new Error("adoption transition reference artifact metadata is not an array")
  }
  const matches = artifacts.filter(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      (item as { id?: unknown }).id === reference.artifactId
  )
  if (matches.length === 0) {
    throw new Error(
      `missing adoption transition reference artifact ${reference.artifactId} of run ${reference.runId} for ${reference.repository}`
    )
  }
  if (matches.length !== 1) {
    throw new Error(
      `ambiguous adoption transition reference artifact ${reference.artifactId} of run ${reference.runId}: found ${matches.length} candidates`
    )
  }
  const artifact = matches[0] as Artifact
  const fixedProblems: string[] = []
  if (artifact.name !== INVENTORY_ARTIFACT) {
    fixedProblems.push(`artifact name ${String(artifact.name)} is not ${INVENTORY_ARTIFACT}`)
  }
  if ((artifact as { expired?: unknown }).expired !== false) {
    fixedProblems.push(
      `artifact expired field must be explicitly false (got ${String((artifact as { expired?: unknown }).expired)})`
    )
  }
  const artifactRun = completeArtifactWorkflowRun(
    (artifact as { workflow_run?: unknown }).workflow_run
  )
  if (artifactRun === undefined) {
    fixedProblems.push("artifact workflow_run metadata is incomplete")
  } else {
    if (artifactRun.id !== reference.runId) {
      fixedProblems.push(`artifact run id ${artifactRun.id} is not ${reference.runId}`)
    }
    if (artifactRun.head_sha !== reference.headSha) {
      fixedProblems.push(
        `artifact run head SHA ${artifactRun.head_sha} differs from ${reference.headSha}`
      )
    }
  }
  const run = resolved.run(reference.repository, reference.runId)
  try {
    runIdentity(run, reference.repository)
  } catch (error) {
    fixedProblems.push(errorText(error))
  }
  if (run.id !== reference.runId) {
    fixedProblems.push(`run id ${run.id} is not the fixed ${reference.runId}`)
  }
  if (run.path !== PRODUCT_CI_WORKFLOW) {
    fixedProblems.push(`wrong workflow ${String(run.path)}`)
  }
  if (run.event !== "pull_request") {
    fixedProblems.push(`run event ${String(run.event)} is not pull_request`)
  }
  if (run.status !== "completed" || run.conclusion !== "success") {
    fixedProblems.push(`run not successful (${String(run.status)}/${String(run.conclusion)})`)
  }
  if (run.head_sha !== reference.headSha) {
    fixedProblems.push(`run head SHA ${run.head_sha} differs from ${reference.headSha}`)
  }
  const runRepository = completeRepository(run.repository, reference.repository)
  const runHeadRepository = completeRepository(run.head_repository, reference.repository)
  if (runRepository === undefined) {
    fixedProblems.push("run repository metadata is incomplete or differs from the reference")
  }
  if (runHeadRepository === undefined) {
    fixedProblems.push("run head repository metadata is incomplete or differs from the reference")
  }
  if (
    runRepository !== undefined &&
    runHeadRepository !== undefined &&
    runRepository.id !== runHeadRepository.id
  ) {
    fixedProblems.push("run and head repository ids differ")
  }
  const artifactBranch = artifact.workflow_run?.head_branch
  if (!isText(artifactBranch) || artifactBranch !== run.head_branch) {
    fixedProblems.push(
      `artifact head branch ${String(artifactBranch)} is missing or differs from its run ${String(run.head_branch)}`
    )
  }
  if (artifactRun !== undefined) {
    if (runRepository !== undefined && artifactRun.repository_id !== runRepository.id) {
      fixedProblems.push("artifact repository id differs from its run")
    }
    if (
      runHeadRepository !== undefined &&
      artifactRun.head_repository_id !== runHeadRepository.id
    ) {
      fixedProblems.push("artifact head repository id differs from its run")
    }
  }
  const selection = selectInventoryArtifacts({
    baseSha: reference.headSha,
    repository: reference.repository,
    artifacts: [artifact],
    runs: new Map([[run.id, run]]),
    requireMainPush: false,
  })
  fixedProblems.push(...selection.errors)
  if (selection.candidates !== 1 || selection.valid.length !== 1) {
    fixedProblems.push(
      `expected one exact valid adoption reference candidate, got ${selection.candidates} candidate(s) and ${selection.valid.length} valid`
    )
  }
  if (fixedProblems.length > 0) {
    throw new Error(
      `invalid adoption transition reference artifact ${reference.artifactId} of run ${reference.runId}: ${fixedProblems.join("; ")}`
    )
  }
  let inventory: Inventory
  try {
    const download =
      resolved.download ??
      ((candidate: Artifact) => fetchInventory(ADOPTION_REFERENCE.repository, candidate))
    inventory = parseInventory(download(artifact))
  } catch (error) {
    throw new Error(
      `Invalid adoption transition reference inventory for artifact ${reference.artifactId}: ${errorText(error)}`,
      { cause: error }
    )
  }
  const expectedReference: BaseRef = {
    baseSha: reference.headSha,
    baseTree: reference.tree,
    repository: reference.repository,
  }
  const problems = validateInventoryForBase(inventory, expectedReference)
  if (problems.length > 0) {
    throw new Error(
      `Invalid adoption transition reference inventory for artifact ${reference.artifactId}: ${problems.join("; ")}`
    )
  }
  return inventory
}

export const projectAdoptionReference = (reference: Inventory): Inventory => {
  const outcomes: InventoryOutcome[] = []
  const seen = new Set<string>()
  for (const outcome of reference.outcomes) {
    if (ADOPTION_GUARD_FILES.has(outcome.file)) continue
    let file = outcome.file
    const group = outcome.groups.length === 1 ? outcome.groups[0] : undefined
    if (file === DEPLOY_CLI && group !== undefined && PROVEN_GROUPS.has(group)) {
      file = DEPLOY_PROVEN
    } else if (file === DEPLOY_CRASH && group === OUTLIVES_GROUP) {
      file = DEPLOY_OUTLIVES
    }
    const projected: InventoryOutcome = {
      ...structuredClone(outcome),
      file,
      groups: [...outcome.groups],
      context: structuredClone(outcome.context),
    }
    const key = JSON.stringify([
      projected.file,
      projected.groups,
      projected.title,
      projected.context,
      projected.status,
    ])
    if (seen.has(key)) {
      throw new Error(`adoption reference projection has duplicate outcome ${key}`)
    }
    seen.add(key)
    outcomes.push(projected)
  }
  const outcomeSort = (item: InventoryOutcome): string =>
    JSON.stringify([item.file, item.groups, item.title, item.context, item.status, item.count])
  outcomes.sort((a, b) => outcomeSort(a).localeCompare(outcomeSort(b)))
  const files = new Set(outcomes.map(({ file }) => file))
  let executed = 0
  let skipped = 0
  let todo = 0
  for (const outcome of outcomes) {
    if (outcome.status === "passed" || outcome.status === "failed") executed += outcome.count
    else if (outcome.status === "skipped") skipped += outcome.count
    else todo += outcome.count
  }
  return {
    ...reference,
    counts: { files: files.size, executed, skipped, todo },
    outcomes,
  }
}

// An inventory and the push that released it, to be confirmed before the result is published. Without
// a push, another rule approved it: the adoption reference or a stacked pull request.
export type BaseInventory = { inventory: Inventory; approval?: RunIdentity }

const releasedInventory = (
  expected: BaseRef,
  api: {
    artifacts: (repository: string) => Artifact[]
    run: (repository: string, runId: number) => WorkflowRun
    download: (artifact: Artifact) => unknown
    mainPushRuns?: (repository: string, sha: string) => readonly WorkflowRun[]
  } = {
    artifacts: fetchArtifacts,
    run: (repository, id) => readRun(repository, id),
    download: (artifact) => fetchInventory(expected.repository, artifact),
    mainPushRuns: fetchMainPushRuns,
  }
): BaseInventory => {
  const artifacts = api.artifacts(expected.repository)
  const candidates = artifacts.filter(
    ({ name, workflow_run }) =>
      name === INVENTORY_ARTIFACT && workflow_run?.head_sha === expected.baseSha
  )
  const runs = new Map<number, WorkflowRun>()
  for (const artifact of candidates) {
    if (!runs.has(artifact.workflow_run.id)) {
      runs.set(artifact.workflow_run.id, api.run(expected.repository, artifact.workflow_run.id))
    }
  }
  const requireMainPush = expected.stacked !== true
  // One request for a base on main, whatever its artifact says of itself: the list of its pushes
  // decides, and the detail of the run has to agree.
  const needsMainPushApproval = candidates.some(
    (artifact) =>
      requireMainPush || runs.get(artifact.workflow_run.id)?.event === "workflow_dispatch"
  )
  let mainPushRuns: readonly WorkflowRun[] | undefined
  let push: RunIdentity | undefined
  if (needsMainPushApproval) {
    try {
      const { baseSha: sha, repository } = expected
      mainPushRuns = (api.mainPushRuns ?? fetchMainPushRuns)(repository, sha)
      push = authorizingPush(coherentRuns(mainPushRuns, { sha, repository }))
      // The push authorizes these runs, so its detail is read too, unless an artifact brought it.
      if (push && !runs.has(push.id)) runs.set(push.id, api.run(repository, push.id))
    } catch (error) {
      throw new Error(
        `Could not verify the independent main push approval for base ${expected.baseSha}: ${errorText(error)}`,
        { cause: error }
      )
    }
  }
  const selection = selectInventoryArtifacts({
    baseSha: expected.baseSha,
    repository: expected.repository,
    artifacts,
    runs,
    ...(mainPushRuns === undefined ? {} : { mainPushRuns }),
    requireMainPush,
  })
  if (selection.candidates === 0) {
    throw new Error(
      `No ${INVENTORY_ARTIFACT} artifact for the exact base ${expected.baseSha} of ${expected.repository} from a successful ${PRODUCT_CI_WORKFLOW} run; run the Product CI on that exact commit and retry`
    )
  }
  if (selection.valid.length === 0) {
    throw new Error(
      `No valid ${INVENTORY_ARTIFACT} artifact for base ${expected.baseSha} of ${expected.repository}: ${selection.errors.join(" | ")}`
    )
  }
  const validated = selection.valid.map((artifact) => {
    let inventory: Inventory
    try {
      inventory = parseInventory(api.download(artifact))
    } catch (error) {
      throw new Error(
        `Invalid ${INVENTORY_ARTIFACT} artifact ${artifact.id} for base ${expected.baseSha}: ${errorText(error)}`,
        { cause: error }
      )
    }
    const problems = validateInventoryForBase(inventory, expected)
    if (problems.length > 0) {
      throw new Error(
        `Invalid ${INVENTORY_ARTIFACT} artifact ${artifact.id} for base ${expected.baseSha}: ${problems.join("; ")}`
      )
    }
    return { artifact, inventory }
  })
  const ordered = [...validated].sort(
    (a, b) =>
      a.artifact.id - b.artifact.id || a.artifact.workflow_run.id - b.artifact.workflow_run.id
  )
  const chosen = ordered[0]
  if (!chosen) throw new Error("No valid inventory artifact")
  const canonical = JSON.stringify(chosen.inventory)
  for (const other of ordered.slice(1)) {
    if (JSON.stringify(other.inventory) !== canonical) {
      throw new Error(
        `Divergent ${INVENTORY_ARTIFACT} artifacts for base ${expected.baseSha}: artifact ${chosen.artifact.id} and artifact ${other.artifact.id} disagree`
      )
    }
  }
  console.log(
    `Tests compared with the inventory of run ${chosen.artifact.workflow_run.id}, artifact ${chosen.artifact.id}${ordered.length > 1 ? ` (${ordered.length} equivalent artifacts validated)` : ""}.`
  )
  const released =
    requireMainPush ||
    selection.valid.some(({ workflow_run: { id } }) => runs.get(id)?.event === "workflow_dispatch")
  return { inventory: chosen.inventory, ...(released && push ? { approval: push } : {}) }
}

export const fetchBaseInventory = (...args: Parameters<typeof releasedInventory>): Inventory =>
  releasedInventory(...args).inventory

// The first real adoption predates the suite gate and has no own inventory; only that exact base
// uses the validated r5 transition reference. Any later base needs its own exact inventory; the
// caller handles the exact revert of a failed squash (suite-revert.mts).
export const readBaseInventory = (
  expected: BaseRef = resolveBaseRef(),
  api?: Parameters<typeof fetchBaseInventory>[1] | AdoptionApi
): BaseInventory => {
  try {
    if (isBootstrapBase(expected.baseSha)) {
      const reference = fetchAdoptionReference(expected, api as AdoptionApi | undefined)
      return { inventory: projectAdoptionReference(reference) }
    }
    return releasedInventory(expected, api as Parameters<typeof fetchBaseInventory>[1] | undefined)
  } catch (error) {
    throw new Error(errorText(error), { cause: error })
  }
}

export const readBaseExceptions = (baseSha: string, root = ROOT): Exceptions | undefined => {
  if (isBootstrapBase(baseSha)) return undefined
  const exists = spawnSync("git", ["cat-file", "-e", `${baseSha}:${EXCEPTIONS_FILE}`], {
    cwd: root,
    encoding: "utf8",
  })
  if (exists.status !== 0) {
    throw new Error(
      `The base ${baseSha} has no ${EXCEPTIONS_FILE}; it must come from the same tested base`
    )
  }
  const text = git(root, ["show", `${baseSha}:${EXCEPTIONS_FILE}`])
  return parseExceptions(text)
}
