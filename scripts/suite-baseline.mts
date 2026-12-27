// The inventory of the exact base tested by this CI, from a successful Product CI run in this
// repository. There is no fallback to an ancestor: the base must have its own complete inventory,
// except for the single real adoption commit that predates the suite gate.
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { git } from "./suite-files.mts"
import { type Exceptions, EXCEPTIONS_FILE, parseExceptions, ROOT } from "./suite-projects.mts"
import {
  INVENTORY_ARTIFACT,
  type Inventory,
  parseInventory,
  PRODUCT_CI_WORKFLOW,
} from "./suite-report.mts"

// The real first adoption predates the suite gate: no commit in the history of the base has the
// baseline script. Once the gate is merged, later commits keep it in history even if the file is
// deleted from a later tree, so absence of the script or of the inventory is never a bypass.
export const isBootstrapBase = (baseSha: string, root = ROOT): boolean => {
  const result = spawnSync(
    "git",
    ["rev-list", "--max-count=1", baseSha, "--", "scripts/suite-baseline.mts"],
    { cwd: root, encoding: "utf8" }
  )
  if (result.status !== 0) {
    throw new Error(`cannot inspect the history of base ${baseSha}: ${result.stderr}`)
  }
  return result.stdout.trim() === ""
}

export type Artifact = {
  id: number
  name?: string
  expired: boolean
  workflow_run: {
    id: number
    head_sha: string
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
  repository: { id?: number; full_name?: string }
  head_repository: { id?: number; full_name?: string }
}

export type BaseRef = {
  baseSha: string
  baseTree: string
  repository: string
  bootstrap?: boolean
}

const repositoryFromGit = (root: string): string => {
  const remote = git(root, ["remote", "get-url", "origin"]).trim()
  const match = /github\.com[:/]([^/]+\/[^/.]+)(?:\.git)?$/.exec(remote)
  if (!match?.[1]) throw new Error(`cannot determine the repository from origin: ${remote}`)
  return match[1]
}

// In a pull-request checkout HEAD is the merge commit tested; HEAD^1 is the exact base branch commit.
// In a main push HEAD^1 is the previous main commit. The head SHA for the artifact is never the merge
// SHA on a pull request.
export const resolveBaseRef = (root = ROOT, env: NodeJS.ProcessEnv = process.env): BaseRef => {
  const parent = git(root, ["rev-parse", "HEAD^1"]).trim()
  const baseTree = git(root, ["rev-parse", `${parent}^{tree}`]).trim()
  const repository = env.GITHUB_REPOSITORY ?? repositoryFromGit(root)
  return { baseSha: parent, baseTree, repository, bootstrap: isBootstrapBase(parent, root) }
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
  return { commit, tree }
}

// Validates all artifacts of the exact base SHA and returns the only valid one. An artifact from an
// ancestor is never considered; invalid or multiple candidates fail with a diagnostic.
export const selectInventoryArtifact = (options: {
  baseSha: string
  repository: string
  artifacts: readonly Artifact[]
  runs: readonly WorkflowRun[] | ReadonlyMap<number, WorkflowRun>
}): Artifact => {
  const { baseSha, repository, artifacts } = options
  const runOf = (id: number): WorkflowRun | undefined =>
    options.runs instanceof Map
      ? options.runs.get(id)
      : (options.runs as readonly WorkflowRun[]).find((run) => run.id === id)
  const candidates = artifacts.filter(
    (artifact) =>
      artifact.name === INVENTORY_ARTIFACT && artifact.workflow_run?.head_sha === baseSha
  )
  if (candidates.length === 0) {
    throw new Error(
      `No ${INVENTORY_ARTIFACT} artifact for the exact base ${baseSha} of ${repository} from a successful ${PRODUCT_CI_WORKFLOW} run; run the Product CI on that exact commit and retry`
    )
  }
  const errors: string[] = []
  const valid: Artifact[] = []
  for (const artifact of candidates) {
    const problems: string[] = []
    if (artifact.expired) problems.push("artifact expired")
    const run = runOf(artifact.workflow_run.id)
    if (!run) {
      problems.push("workflow run metadata missing")
    } else {
      if (run.id !== artifact.workflow_run.id) problems.push("run id mismatch")
      if (run.path !== PRODUCT_CI_WORKFLOW) problems.push(`wrong workflow ${run.path}`)
      if (run.status !== "completed" || run.conclusion !== "success") {
        problems.push(`run not successful (${run.status}/${run.conclusion})`)
      }
      if (run.head_sha !== baseSha) problems.push("run head SHA differs from base")
      if (!["push", "pull_request"].includes(run.event)) {
        problems.push(`unexpected event ${run.event}`)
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
  if (valid.length > 1) {
    throw new Error(
      `Ambiguous ${INVENTORY_ARTIFACT} artifacts for base ${baseSha}: ${valid.map(({ id }) => id).join(", ")}`
    )
  }
  if (valid.length === 0) {
    throw new Error(
      `No valid ${INVENTORY_ARTIFACT} artifact for base ${baseSha} of ${repository}: ${errors.join(" | ")}`
    )
  }
  const chosen = valid[0]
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

const gh = (args: readonly string[]): string => {
  const { status, stdout, stderr } = spawnSync("gh", args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
  if (status !== 0) throw new Error(`gh ${args.join(" ")} failed: ${stderr}`)
  return stdout
}

const readRun = (repository: string, runId: number): WorkflowRun =>
  JSON.parse(gh(["api", `repos/${repository}/actions/runs/${runId}`])) as WorkflowRun

const fetchArtifacts = (repository: string): Artifact[] => {
  const pages = gh([
    ...["api", "--paginate", "--jq", ".artifacts[]"],
    `repos/${repository}/actions/artifacts?name=${INVENTORY_ARTIFACT}&per_page=100`,
  ])
  return pages
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Artifact)
}

const fetchInventory = (repository: string, artifact: Artifact): unknown => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-inventory-download-"))
  try {
    const zip = join(directory, "artifact.zip")
    const result = spawnSync(
      "gh",
      ["api", `repos/${repository}/actions/artifacts/${artifact.id}/zip`],
      { encoding: "buffer", maxBuffer: 128 * 1024 * 1024 }
    )
    if (result.status !== 0) {
      throw new Error(`could not download artifact ${artifact.id}: ${result.stderr?.toString()}`)
    }
    writeFileSync(zip, result.stdout as Buffer)
    const unzip = spawnSync("unzip", ["-o", "-q", zip, "-d", directory], { encoding: "utf8" })
    if (unzip.status !== 0) {
      throw new Error(`could not unpack artifact ${artifact.id}: ${unzip.stderr}`)
    }
    return JSON.parse(readFileSync(join(directory, "inventory.json"), "utf8")) as unknown
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export const fetchBaseInventory = (
  expected: BaseRef,
  api: {
    artifacts: (repository: string) => Artifact[]
    run: (repository: string, runId: number) => WorkflowRun
    download: (artifact: Artifact) => unknown
  } = {
    artifacts: fetchArtifacts,
    run: (repository, id) => readRun(repository, id),
    download: (artifact) => fetchInventory(expected.repository, artifact),
  }
): Inventory => {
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
  const artifact = selectInventoryArtifact({
    baseSha: expected.baseSha,
    repository: expected.repository,
    artifacts,
    runs,
  })
  const inventory = parseInventory(api.download(artifact))
  const problems = validateInventoryForBase(inventory, expected)
  if (problems.length > 0) {
    throw new Error(
      `Invalid ${INVENTORY_ARTIFACT} artifact ${artifact.id} for base ${expected.baseSha}: ${problems.join("; ")}`
    )
  }
  console.log(
    `Tests compared with the inventory of run ${artifact.workflow_run.id}, artifact ${artifact.id}.`
  )
  return inventory
}

// The first real adoption predates the suite gate. Only that exact commit bootstraps; absence of the
// script or inventory on any later base fails like any other missing base inventory.
export const readBaseInventory = (
  expected: BaseRef = resolveBaseRef(),
  api?: Parameters<typeof fetchBaseInventory>[1]
): Inventory | undefined => {
  const bootstrap = expected.bootstrap ?? isBootstrapBase(expected.baseSha)
  if (bootstrap) {
    console.log(
      `Bootstrap: base ${expected.baseSha} predates the suite gate; there is no inventory to compare yet.`
    )
    return undefined
  }
  try {
    return fetchBaseInventory(expected, api)
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error), { cause: error })
  }
}

export const readBaseExceptions = (
  baseSha: string,
  root = ROOT,
  bootstrap = isBootstrapBase(baseSha, root)
): Exceptions | undefined => {
  if (bootstrap) return undefined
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
