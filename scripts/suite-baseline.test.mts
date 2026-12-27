import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"

import {
  type Artifact,
  BOOTSTRAP_BASE_SHA,
  fetchBaseInventory,
  isBootstrapBase,
  readBaseExceptions,
  readBaseInventory,
  resolveBaseRef,
  selectInventoryArtifact,
  testedCommit,
  validateInventoryForBase,
  type WorkflowRun,
} from "./suite-baseline.mts"
import {
  compileInventory,
  INVENTORY_VERSION,
  inventoryProblems,
  makeContext,
  type Inventory,
  parseInventory,
} from "./suite-report.mts"
import { type Exceptions, EXCEPTIONS_FILE } from "./suite-projects.mts"
import type { JobReport } from "./suite-report.mts"

const REPO = "alfredo-petri/portfolio"
const BASE_SHA = "1".repeat(40)
const BASE_TREE = "2".repeat(40)
const PARENT_SHA = "3".repeat(40)
const HEAD_SHA = "4".repeat(40)
const HEAD_TREE = "5".repeat(40)
const REPO_ID = 1157846958

const report = (): JobReport[] => [
  {
    job: "fast",
    units: [
      {
        project: "functional",
        part: "1/1",
        exitCode: 0,
        durationMs: 1,
        context: makeContext("vitest"),
        files: [
          {
            file: "packages/x/src/x.test.ts",
            durationMs: 1,
            outcomes: [
              {
                file: "packages/x/src/x.test.ts",
                groups: ["group"],
                title: "passes",
                context: makeContext("vitest"),
                status: "passed",
              },
            ],
            failures: [],
          },
        ],
      },
    ],
  },
]

const meta = (commit = BASE_SHA, tree = BASE_TREE) => ({
  repository: REPO,
  commit,
  tree,
})

const candidate = (commit = BASE_SHA, tree = BASE_TREE): Inventory =>
  compileInventory(report(), meta(commit, tree))

const artifact = (changes: Partial<Artifact> = {}): Artifact => ({
  id: 10,
  name: "test-inventory",
  expired: false,
  workflow_run: {
    id: 20,
    head_sha: BASE_SHA,
    head_repository_id: REPO_ID,
    repository_id: REPO_ID,
  },
  ...changes,
})

const run = (changes: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: 20,
  path: ".github/workflows/ci.yml",
  event: "pull_request",
  status: "completed",
  conclusion: "success",
  head_sha: BASE_SHA,
  head_branch: "feature",
  repository: { id: REPO_ID, full_name: REPO },
  head_repository: { id: REPO_ID, full_name: REPO },
  ...changes,
})

const treeGit = (root: string, ...args: string[]): string => {
  const { status, stdout, stderr } = spawnSync("git", args, { cwd: root, encoding: "utf8" })
  assert.equal(status, 0, stderr)
  return stdout
}

const commit = (root: string, message: string): string => {
  treeGit(root, "add", "-A")
  treeGit(
    root,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--quiet",
    "-m",
    message
  )
  return treeGit(root, "rev-parse", "HEAD").trim()
}

const write = (root: string, file: string, content: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), content)
}

const cleanGitEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) Reflect.deleteProperty(env, key)
  return env
}

describe("provenance of the base inventory", () => {
  it("selects the only valid artifact of the exact base and rejects ancestors", () => {
    const selected = selectInventoryArtifact({
      baseSha: BASE_SHA,
      repository: REPO,
      artifacts: [artifact()],
      runs: new Map([[20, run()]]),
    })
    assert.equal(selected.id, 10)
    assert.throws(
      () =>
        selectInventoryArtifact({
          baseSha: BASE_SHA,
          repository: REPO,
          artifacts: [
            artifact({ workflow_run: { ...artifact().workflow_run, head_sha: PARENT_SHA } }),
          ],
          runs: new Map([[20, run({ head_sha: PARENT_SHA })]]),
        }),
      /exact base/
    )
  })

  it("rejects merge SHA, wrong workflow, failure, expired, fork, repository and ambiguity", () => {
    const cases: [Partial<Artifact>, Partial<WorkflowRun> | undefined, RegExp][] = [
      [
        { workflow_run: { ...artifact().workflow_run, head_sha: HEAD_SHA } },
        undefined,
        /exact base/,
      ],
      [{}, { path: ".github/workflows/docs.yml" }, /wrong workflow/],
      [{}, { conclusion: "failure" }, /not successful/],
      [{ expired: true }, undefined, /expired/],
      [
        {},
        { head_repository: { id: 7, full_name: "fork/portfolio" } },
        /different head repository/,
      ],
      [{}, { repository: { id: 7, full_name: "other/portfolio" } }, /different repository/],
      [{}, { head_sha: HEAD_SHA }, /head SHA differs/],
      [
        { workflow_run: { ...artifact().workflow_run, head_sha: BASE_SHA } },
        { event: "schedule" },
        /unexpected event/,
      ],
    ]
    for (const [artifactChange, runChange, pattern] of cases) {
      const candidateArtifact = artifact(artifactChange)
      const map = new Map([[20, run(runChange ?? {})]])
      assert.throws(
        () =>
          selectInventoryArtifact({
            baseSha: BASE_SHA,
            repository: REPO,
            artifacts: [candidateArtifact],
            runs: map,
          }),
        pattern
      )
    }
    assert.throws(
      () =>
        selectInventoryArtifact({
          baseSha: BASE_SHA,
          repository: REPO,
          artifacts: [artifact(), artifact({ id: 11 })],
          runs: new Map([[20, run()]]),
        }),
      /Ambiguous/
    )
    assert.throws(
      () =>
        selectInventoryArtifact({
          baseSha: BASE_SHA,
          repository: REPO,
          artifacts: [artifact()],
          runs: new Map(),
        }),
      /run metadata missing/
    )
  })

  it("rejects null, legacy and invalid inventory JSON without empty fallback", () => {
    for (const raw of [
      null,
      [],
      { version: 2, tests: null },
      { version: 1, tests: {}, skipped: {} },
    ]) {
      assert.throws(() => parseInventory(raw))
    }
    const valid = JSON.parse(JSON.stringify(candidate())) as Record<string, unknown>
    assert.equal(parseInventory(valid).version, INVENTORY_VERSION)
    for (const bad of [
      { ...valid, workflow: ".github/workflows/docs.yml" },
      { ...valid, commit: "x" },
      { ...valid, tree: null },
      { ...valid, counts: { files: 1, executed: 99, skipped: 0, todo: 0 } },
      { ...valid, repository: 7 },
    ]) {
      assert.throws(() => parseInventory(bad))
    }
    const expected = { baseSha: BASE_SHA, baseTree: BASE_TREE, repository: REPO }
    assert.deepEqual(validateInventoryForBase(candidate(), expected), [])
    assert.match(
      validateInventoryForBase(candidate(HEAD_SHA, BASE_TREE), expected).join(),
      /exact base SHA/
    )
    assert.match(
      validateInventoryForBase(candidate(BASE_SHA, HEAD_TREE), expected).join(),
      /base tree/
    )
    assert.match(
      validateInventoryForBase(candidate(), { ...expected, repository: "other/repo" }).join(),
      /different repository/
    )
  })

  it("reads the artifact of the exact base through the API and rejects invalid downloads", () => {
    const expected = { baseSha: BASE_SHA, baseTree: BASE_TREE, repository: REPO }
    const api = {
      artifacts: () => [artifact()],
      run: () => run(),
      download: () => candidate(),
    }
    assert.deepEqual(fetchBaseInventory(expected, api), candidate())
    assert.throws(
      () =>
        fetchBaseInventory(expected, {
          ...api,
          download: () => null,
        }),
      /inventory: expected an object/
    )
    assert.throws(
      () =>
        fetchBaseInventory(expected, {
          ...api,
          artifacts: () => [
            artifact({ workflow_run: { ...artifact().workflow_run, head_sha: PARENT_SHA } }),
          ],
        }),
      /No test-inventory artifact for the exact base/
    )
    assert.throws(
      () =>
        fetchBaseInventory(expected, {
          ...api,
          download: () => candidate(HEAD_SHA, BASE_TREE),
        }),
      /Invalid test-inventory artifact/
    )
  })

  it("bootstraps only the pinned adoption and never bypasses later absence", () => {
    let called = false
    const api = {
      artifacts: () => {
        called = true
        return []
      },
      run: () => {
        called = true
        return run()
      },
      download: () => {
        called = true
        return null
      },
    }
    assert.equal(
      readBaseInventory(
        { baseSha: BOOTSTRAP_BASE_SHA, baseTree: BASE_TREE, repository: REPO },
        api
      ),
      undefined
    )
    assert.equal(called, false)
    assert.throws(
      () => readBaseInventory({ baseSha: PARENT_SHA, baseTree: BASE_TREE, repository: REPO }, api),
      /No test-inventory artifact for the exact base/
    )
    assert.equal(readBaseExceptions(BOOTSTRAP_BASE_SHA), undefined)
    assert.throws(() => readBaseExceptions(PARENT_SHA), /no scripts\/suite-exceptions\.json/)
  })

  it("publishes a candidate usable as the base of the next cycle", () => {
    const mainCommit = BASE_SHA
    const mainTree = BASE_TREE
    const inventory = compileInventory(report(), meta(mainCommit, mainTree))
    const published = parseInventory(JSON.parse(JSON.stringify(inventory)))
    const expected = { baseSha: mainCommit, baseTree: mainTree, repository: REPO }
    const artifactMain = artifact({
      workflow_run: {
        ...artifact().workflow_run,
        head_sha: mainCommit,
        head_repository_id: REPO_ID,
        repository_id: REPO_ID,
      },
    })
    const runMain = run({
      event: "push",
      head_sha: mainCommit,
      head_branch: "main",
    })
    const base = fetchBaseInventory(expected, {
      artifacts: () => [artifactMain],
      run: () => runMain,
      download: () => published,
    })
    assert.deepEqual(inventoryProblems(base, inventory, { removals: [] }), [])
    assert.equal(inventory.counts.executed, 1)
  })
})

describe("Git identity of the tested tree", () => {
  it("resolves base and tested commit for a pull request and a main push", () => {
    const root = mkdtempSync(join(tmpdir(), "suite-baseline-git-"))
    const saved = { ...process.env }
    const env = cleanGitEnv()
    for (const key of Object.keys(saved))
      if (key.startsWith("GIT_")) Reflect.deleteProperty(saved, key)
    try {
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
        assert.equal(result.status, 0, result.stderr)
        return result.stdout
      }
      write(root, "package.json", "{}")
      git("init", "--quiet", "--initial-branch=main")
      commit(root, "base")
      git("checkout", "-q", "-b", "feature")
      write(root, "file.txt", "feature\n")
      const feature = commit(root, "feature")
      git("checkout", "-q", "main")
      write(root, "main.txt", "main\n")
      commit(root, "main after branch")
      git("checkout", "-q", "main")
      git(
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.test",
        "merge",
        "-q",
        "--no-edit",
        "--no-ff",
        "feature"
      )
      const merge = git("rev-parse", "HEAD").trim()
      const firstParent = git("rev-parse", "HEAD^1").trim()
      const secondParent = git("rev-parse", "HEAD^2").trim()
      assert.notEqual(merge, feature)
      assert.equal(secondParent, feature)
      // Merge tree includes main's extra file; testedCommit refuses to publish it as the feature tree.
      assert.throws(
        () =>
          testedCommit(root, {
            ...env,
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_HEAD_SHA: feature,
          }),
        /differs from its head tree/
      )
      assert.equal(resolveBaseRef(root, { ...env, GITHUB_REPOSITORY: REPO }).baseSha, firstParent)
      // On an up-to-date feature, merge tree equals the feature tree.
      const root2 = mkdtempSync(join(tmpdir(), "suite-baseline-git2-"))
      try {
        const git2 = (...args: string[]) => {
          const result = spawnSync("git", args, { cwd: root2, encoding: "utf8" })
          assert.equal(result.status, 0, result.stderr)
          return result.stdout
        }
        write(root2, "package.json", "{}")
        git2("init", "--quiet", "--initial-branch=main")
        commit(root2, "base")
        git2("checkout", "-q", "-b", "feature")
        write(root2, "file.txt", "feature\n")
        const feature2 = commit(root2, "feature")
        const featureTree2 = git2("rev-parse", "HEAD^{tree}").trim()
        git2("checkout", "-q", "main")
        git2(
          "-c",
          "user.name=test",
          "-c",
          "user.email=test@example.test",
          "merge",
          "-q",
          "--no-edit",
          "--no-ff",
          "feature"
        )
        assert.deepEqual(
          testedCommit(root2, {
            ...env,
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_HEAD_SHA: feature2,
          }),
          { commit: feature2, tree: featureTree2 }
        )
        const mainCommit = git2("rev-parse", "HEAD").trim()
        const mainTree = git2("rev-parse", "HEAD^{tree}").trim()
        assert.deepEqual(testedCommit(root2, { ...env, GITHUB_EVENT_NAME: "push" }), {
          commit: mainCommit,
          tree: mainTree,
        })
        assert.throws(
          () =>
            testedCommit(root2, {
              ...env,
              GITHUB_EVENT_NAME: "pull_request",
              GITHUB_HEAD_SHA: "0000000000000000000000000000000000000000",
            }),
          /differs from HEAD\^2/
        )
      } finally {
        rmSync(root2, { recursive: true, force: true })
      }
    } finally {
      Object.assign(process.env, saved)
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("never bootstraps a later commit that lacks the baseline script", () => {
    const root = mkdtempSync(join(tmpdir(), "suite-bootstrap-missing-"))
    const saved = { ...process.env }
    for (const key of Object.keys(saved))
      if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key)
    try {
      write(root, "package.json", "{}\n")
      treeGit(root, "init", "--quiet", "--initial-branch=main")
      const sha = commit(root, "without gate script")
      assert.throws(() => readBaseExceptions(sha, root), /no scripts\/suite-exceptions\.json/)
      // readBaseInventory also does not accept it as bootstrap: without an artifact it fails.
      assert.equal(isBootstrapBase(sha), false)
      assert.equal(isBootstrapBase(BOOTSTRAP_BASE_SHA), true)
      assert.equal(isBootstrapBase("409c096fd93f5910f27b776095bedc53fe0e09c7"), true)
      assert.throws(
        () =>
          readBaseInventory(
            { baseSha: sha, baseTree: BASE_TREE, repository: REPO },
            {
              artifacts: () => [],
              run: () => run(),
              download: () => null,
            }
          ),
        /No test-inventory artifact for the exact base/
      )
    } finally {
      Object.assign(process.env, saved)
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("reads base exceptions from the git base and rejects a later missing file", () => {
    const root = mkdtempSync(join(tmpdir(), "suite-baseline-exc-"))
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout
    }
    try {
      write(root, EXCEPTIONS_FILE, JSON.stringify({ skips: [], removals: [], support: [] }))
      write(root, "scripts/suite-baseline.mts", "export {}\n")
      git("init", "--quiet", "--initial-branch=main")
      const sha = commit(root, "with exceptions")
      const parsed: Exceptions | undefined = readBaseExceptions(sha, root)
      assert.deepEqual(parsed, { skips: [], removals: [], support: [] })
      const before = spawnSync("git", ["rm", "-q", EXCEPTIONS_FILE], {
        cwd: root,
        encoding: "utf8",
      })
      assert.equal(before.status, 0, before.stderr)
      const missing = commit(root, "removed exceptions")
      assert.throws(() => readBaseExceptions(missing, root), /no scripts\/suite-exceptions\.json/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
