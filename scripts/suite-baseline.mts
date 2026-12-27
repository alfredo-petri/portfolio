// The tests that the base of this commit runs, from the artifact of its CI.
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { git } from "./suite-files.mts"
import { ROOT } from "./suite-projects.mts"
import { type Inventory, normalizeInventory } from "./suite-report.mts"

const ARTIFACT = "test-inventory"
// A base whose run failed, or did not finish yet, gives way to the one before it.
const ANCESTORS = 100

export type Artifact = {
  id: number
  expired: boolean
  workflow_run: { id: number; head_sha: string; head_repository_id: number; repository_id: number }
}

// The newest inventory of the closest commit. A fork cannot provide one.
export const closestRun = (
  commits: readonly string[],
  artifacts: readonly Artifact[]
): number | undefined => {
  const usable = artifacts
    .filter(
      ({ expired, workflow_run: run }) => !expired && run.head_repository_id === run.repository_id
    )
    .sort((a, b) => b.id - a.id)
  for (const commit of commits) {
    const found = usable.find(({ workflow_run: run }) => run.head_sha === commit)
    if (found) return found.workflow_run.id
  }
  return undefined
}

// The CI of a pull request tests the merge with its base. When the branch is behind, the tests that ran
// are not the ones of its commit, and a pull request on top of it would miss the difference.
export const testsItsOwnCommit = (): boolean => {
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") return true
  const [merged, own] = git(ROOT, ["rev-parse", "HEAD^{tree}", "HEAD^2^{tree}"]).split("\n")
  return merged === own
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

// The first parent is the previous commit of main in a push, and the tip of the base in a pull
// request, which the CI tests already merged. `undefined` only when it predates the inventory.
export const readBaseInventory = (): Inventory | undefined => {
  if (git(ROOT, ["ls-tree", "HEAD^1", "scripts/suite-baseline.mts"]) === "") return undefined
  const commits = git(ROOT, ["rev-list", "--first-parent", `--max-count=${ANCESTORS}`, "HEAD^1"])
  const pages = gh([
    ...["api", "--paginate", "--jq", ".artifacts[]"],
    `repos/{owner}/{repo}/actions/artifacts?name=${ARTIFACT}&per_page=100`,
  ])
  const artifacts = pages
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Artifact)
  const run = closestRun(commits.split("\n").filter(Boolean), artifacts)
  if (run === undefined) {
    throw new Error("No complete CI run of the base has an inventory of tests: run it again.")
  }
  const directory = mkdtempSync(join(tmpdir(), "portfolio-inventory-"))
  try {
    gh(["run", "download", String(run), "--name", ARTIFACT, "--dir", directory])
    console.log(`Tests compared with the run ${run}.`)
    return normalizeInventory(JSON.parse(readFileSync(join(directory, "inventory.json"), "utf8")))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
