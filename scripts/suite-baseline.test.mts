import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"

import {
  ADOPTION_GUARD_FILES,
  ADOPTION_REFERENCE,
  type Artifact,
  BOOTSTRAP_BASE_SHA,
  assertMainPushApproval,
  fetchAdoptionReference,
  fetchBaseInventory,
  isBootstrapBase,
  projectAdoptionReference,
  readBaseExceptions,
  readBaseInventory,
  recoveryDispatch,
  resolveBaseRef,
  selectInventoryArtifact,
  testedCommit,
  unpackArtifactInventory,
  validateInventoryForBase,
  type WorkflowRun,
} from "./suite-baseline.mts"
import {
  compileInventory,
  INVENTORY_VERSION,
  inventoryProblems,
  makeContext,
  type Inventory,
  type InventoryOutcome,
  parseInventory,
} from "./suite-report.mts"
import { type Exceptions, EXCEPTIONS_FILE } from "./suite-projects.mts"
import type { JobReport } from "./suite-report.mts"

const cleanGitEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key)
}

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

const inventoryOf = (
  outcomes: readonly InventoryOutcome[],
  metadata: { repository: string; commit: string; tree: string } = {
    repository: ADOPTION_REFERENCE.repository,
    commit: ADOPTION_REFERENCE.headSha,
    tree: ADOPTION_REFERENCE.tree,
  }
): Inventory => {
  const files = new Set(outcomes.map(({ file }) => file))
  let executed = 0
  let skipped = 0
  let todo = 0
  for (const outcome of outcomes) {
    if (outcome.status === "passed" || outcome.status === "failed") executed += outcome.count
    else if (outcome.status === "skipped") skipped += outcome.count
    else todo += outcome.count
  }
  return parseInventory({
    version: INVENTORY_VERSION,
    repository: metadata.repository,
    commit: metadata.commit,
    tree: metadata.tree,
    workflow: ".github/workflows/ci.yml",
    counts: { files: files.size, executed, skipped, todo },
    outcomes,
  })
}

const nodeOutcome = (
  file: string,
  groups: string[],
  title: string,
  status: InventoryOutcome["status"] = "passed"
): InventoryOutcome => ({
  file,
  groups,
  title,
  context: makeContext("node"),
  status,
  count: 1,
})

const adoptionReferenceInventory = (): Inventory => {
  const cli = "infra/deploy/test/integration/cli.integration.test.mts"
  const crash = "infra/deploy/test/integration/cli-crash.integration.test.mts"
  return inventoryOf([
    nodeOutcome("scripts/suite-projects.test.mts", [], "old guard case"),
    nodeOutcome(cli, ["operator CLI: the daily path"], "daily case"),
    nodeOutcome(
      cli,
      ["operator CLI: what is down or unproven at the end is never exit 0"],
      "unproven case"
    ),
    nodeOutcome(cli, ["operator CLI: two at the same time"], "concurrent case"),
    nodeOutcome(crash, ["operator CLI: killed in the middle"], "killed case"),
    nodeOutcome(crash, ["operator CLI: a client that outlives its operation"], "outlives case"),
    {
      ...nodeOutcome("apps/web/e2e/release-rum.spec.ts", [], "release case"),
      context: makeContext("playwright", [], {
        mode: "production",
        project: "desktop",
        browser: "chromium",
      }),
    },
    {
      ...nodeOutcome("apps/web/e2e/release-rum.spec.ts", [], "declared skip", "skipped"),
      context: makeContext("playwright", [], {
        mode: "production",
        project: "tablet",
        browser: "chromium",
      }),
    },
  ])
}

const adoptionApi = (
  inventory: unknown = adoptionReferenceInventory(),
  changes: {
    artifacts?: Artifact[]
    run?: WorkflowRun
    download?: (artifact: Artifact) => unknown
  } = {}
) => {
  const referenceArtifact = artifact({
    id: ADOPTION_REFERENCE.artifactId,
    workflow_run: {
      id: ADOPTION_REFERENCE.runId,
      head_sha: ADOPTION_REFERENCE.headSha,
      head_repository_id: REPO_ID,
      repository_id: REPO_ID,
    },
  })
  const referenceRun = run({
    id: ADOPTION_REFERENCE.runId,
    event: "pull_request",
    head_sha: ADOPTION_REFERENCE.headSha,
    head_branch: "ci/test-projects",
  })
  return {
    artifacts: () => changes.artifacts ?? [referenceArtifact],
    run: () => changes.run ?? referenceRun,
    download: changes.download ?? (() => inventory),
  }
}

const bootstrapRef = {
  baseSha: BOOTSTRAP_BASE_SHA,
  baseTree: BASE_TREE,
  repository: REPO,
}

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
  const { status, stdout, stderr } = spawnSync("git", args, {
    cwd: root,
    env: cleanGitEnvironment(),
    encoding: "utf8",
  })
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

const cleanGitEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(cleanGitEnvironment()).filter(([key]) => !key.startsWith("GITHUB_"))
  )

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
      /content equivalence/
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

  it("requires an independent completed successful push on main for dispatch artifacts", () => {
    const dispatchRun = run({ event: "workflow_dispatch", head_branch: "main" })
    const pushRun = run({ event: "push", head_branch: "main" })
    const expected = { baseSha: BASE_SHA, baseTree: BASE_TREE, repository: REPO }
    const api = {
      artifacts: () => [artifact()],
      run: () => dispatchRun,
      download: () => candidate(),
    }
    assert.throws(
      () =>
        fetchBaseInventory(expected, {
          ...api,
          mainPushRuns: () => [],
        }),
      /manual recovery dispatch lacks an independent completed successful Product CI push on main/
    )
    assert.throws(
      () =>
        fetchBaseInventory(expected, {
          ...api,
          mainPushRuns: () => {
            throw new Error("actions API unavailable")
          },
        }),
      /Could not verify the independent main push approval.*actions API unavailable/
    )
    assert.deepEqual(
      fetchBaseInventory(expected, {
        ...api,
        mainPushRuns: () => [pushRun],
      }),
      candidate()
    )
    assert.equal(assertMainPushApproval(REPO, BASE_SHA, [pushRun]).id, pushRun.id)
    for (const [runs, pattern] of [
      [[], /requires an independent completed successful Product CI push on main/],
      [[dispatchRun], /requires an independent completed successful Product CI push on main/],
      [[run({ event: "pull_request", head_branch: "main" })], /requires an independent/],
      [[run({ event: "push", head_branch: "feature" })], /requires an independent/],
      [
        [run({ event: "push", head_branch: "main", head_sha: PARENT_SHA })],
        /requires an independent/,
      ],
      [
        [run({ event: "push", head_branch: "main", status: "in_progress" })],
        /requires an independent/,
      ],
      [
        [run({ event: "push", head_branch: "main", conclusion: "failure" })],
        /requires an independent/,
      ],
      [
        [run({ event: "push", head_branch: "main", path: ".github/workflows/docs.yml" })],
        /requires an independent/,
      ],
      [
        [
          run({
            event: "push",
            head_branch: "main",
            repository: { id: REPO_ID, full_name: "other/portfolio" },
          }),
        ],
        /requires an independent/,
      ],
      [
        [
          run({
            event: "push",
            head_branch: "main",
            head_repository: { id: REPO_ID, full_name: "fork/portfolio" },
          }),
        ],
        /requires an independent/,
      ],
    ] as const) {
      assert.throws(() => assertMainPushApproval(REPO, BASE_SHA, runs), pattern)
    }
    // A dispatch artifact is accepted as a base only when that independent push proof is present;
    // a circular dispatch, pull request or failed run cannot stand in for it.
    const dispatchArtifact = artifact()
    const runs = new Map([[20, dispatchRun]])
    assert.throws(
      () =>
        selectInventoryArtifact({
          baseSha: BASE_SHA,
          repository: REPO,
          artifacts: [dispatchArtifact],
          runs,
          mainPushRuns: [],
        }),
      /manual recovery dispatch lacks an independent completed successful Product CI push on main/
    )
    assert.equal(
      selectInventoryArtifact({
        baseSha: BASE_SHA,
        repository: REPO,
        artifacts: [dispatchArtifact],
        runs,
        mainPushRuns: [pushRun],
      }).id,
      dispatchArtifact.id
    )
    assert.throws(
      () =>
        selectInventoryArtifact({
          baseSha: BASE_SHA,
          repository: REPO,
          artifacts: [dispatchArtifact],
          runs,
          mainPushRuns: [dispatchRun],
        }),
      /manual recovery dispatch lacks an independent completed successful Product CI push on main/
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

  it("requires the validated r5 transition reference only for the pinned adoption base", () => {
    const reference = adoptionReferenceInventory()
    const expected = bootstrapRef
    assert.deepEqual(fetchAdoptionReference(expected, adoptionApi(reference)), reference)
    const projected = projectAdoptionReference(reference)
    assert.equal(
      projected.outcomes.some(({ file }) => ADOPTION_GUARD_FILES.has(file)),
      false,
      "guard files from r5 are excluded from adoption maintenance requirements"
    )
    assert.ok(
      projected.outcomes.some(
        ({ file, title }) =>
          file === "infra/deploy/test/integration/cli-proven.integration.test.mts" &&
          title === "unproven case"
      )
    )
    assert.ok(
      projected.outcomes.some(
        ({ file, title }) =>
          file === "infra/deploy/test/integration/cli-proven.integration.test.mts" &&
          title === "concurrent case"
      )
    )
    assert.ok(
      projected.outcomes.some(
        ({ file, title }) =>
          file === "infra/deploy/test/integration/cli-outlives.integration.test.mts" &&
          title === "outlives case"
      )
    )
    assert.ok(
      projected.outcomes.some(
        ({ file, title }) =>
          file === "infra/deploy/test/integration/cli.integration.test.mts" &&
          title === "daily case"
      )
    )
    assert.equal(readBaseInventory(expected, adoptionApi(reference)).counts.executed, 6)

    const candidateOutcomes = [
      ...projected.outcomes,
      nodeOutcome("scripts/suite-report.test.mts", [], "new guard case"),
      nodeOutcome("infra/deploy/test/integration/environment.integration.test.mts", [], "addition"),
    ]
    const candidate = inventoryOf(candidateOutcomes, {
      repository: REPO,
      commit: HEAD_SHA,
      tree: HEAD_TREE,
    })
    assert.deepEqual(inventoryProblems(projected, candidate, { removals: [] }), [])

    const removal = inventoryOf(
      candidateOutcomes.filter(({ title }) => title !== "release case"),
      { repository: REPO, commit: HEAD_SHA, tree: HEAD_TREE }
    )
    assert.deepEqual(
      inventoryProblems(projected, removal, { removals: [] }).map(({ kind, title }) => [
        kind,
        title,
      ]),
      [["removed", "release case"]]
    )
    const skipped = inventoryOf(
      [
        ...candidateOutcomes,
        nodeOutcome("scripts/suite-report.test.mts", [], "new guard skip", "skipped"),
      ],
      { repository: REPO, commit: HEAD_SHA, tree: HEAD_TREE }
    )
    assert.ok(
      inventoryProblems(projected, skipped, { removals: [] }).some(
        ({ kind, title }) => kind === "new-skip" && title === "new guard skip"
      )
    )

    const exactArtifact = artifact({
      id: ADOPTION_REFERENCE.artifactId,
      workflow_run: {
        id: ADOPTION_REFERENCE.runId,
        head_sha: ADOPTION_REFERENCE.headSha,
        head_repository_id: REPO_ID,
        repository_id: REPO_ID,
      },
    })
    for (const [api, pattern] of [
      [adoptionApi(reference, { artifacts: [] }), /missing adoption transition reference artifact/],
      [
        adoptionApi(reference, { artifacts: [exactArtifact, exactArtifact] }),
        /ambiguous adoption transition reference artifact/,
      ],
      [
        adoptionApi(reference, { artifacts: [{ ...exactArtifact, name: "other" }] }),
        /artifact name other is not test-inventory/,
      ],
      [
        adoptionApi(reference, {
          artifacts: [
            {
              ...exactArtifact,
              workflow_run: undefined,
            } as unknown as Artifact,
          ],
        }),
        /artifact workflow_run metadata is incomplete/,
      ],
      [
        adoptionApi(reference, {
          artifacts: [
            {
              ...exactArtifact,
              workflow_run: { ...exactArtifact.workflow_run, head_sha: PARENT_SHA },
            },
          ],
        }),
        /artifact run head SHA .* differs/,
      ],
      [
        adoptionApi(reference, {
          artifacts: [
            {
              ...exactArtifact,
              workflow_run: {
                ...exactArtifact.workflow_run,
                id: ADOPTION_REFERENCE.runId + 1,
              },
            },
          ],
        }),
        /artifact run id .* is not/,
      ],
      [
        adoptionApi(reference, {
          artifacts: [
            {
              ...exactArtifact,
              workflow_run: { ...exactArtifact.workflow_run, repository_id: REPO_ID + 1 },
            },
          ],
        }),
        /artifact repository id differs from its run/,
      ],
      [
        adoptionApi(reference, {
          artifacts: [
            {
              ...exactArtifact,
              workflow_run: {
                ...exactArtifact.workflow_run,
                head_repository_id: REPO_ID + 1,
              },
            },
          ],
        }),
        /artifact head repository id differs from its run/,
      ],
      [
        adoptionApi(reference, {
          artifacts: [
            {
              ...exactArtifact,
              expired: undefined,
            } as unknown as Artifact,
          ],
        }),
        /artifact expired field must be explicitly false/,
      ],
      [
        adoptionApi(reference, {
          artifacts: [
            artifact({
              id: ADOPTION_REFERENCE.artifactId,
              expired: true,
              workflow_run: {
                id: ADOPTION_REFERENCE.runId,
                head_sha: ADOPTION_REFERENCE.headSha,
                head_repository_id: REPO_ID,
                repository_id: REPO_ID,
              },
            }),
          ],
        }),
        /expired field must be explicitly false/,
      ],
      [
        adoptionApi(reference, {
          run: run({
            id: ADOPTION_REFERENCE.runId,
            event: "push",
            head_sha: ADOPTION_REFERENCE.headSha,
            head_branch: "ci/test-projects",
          }),
        }),
        /invalid adoption transition reference artifact/,
      ],
      [
        adoptionApi(reference, {
          run: run({
            id: ADOPTION_REFERENCE.runId,
            event: "pull_request",
            conclusion: "failure",
            head_sha: ADOPTION_REFERENCE.headSha,
            head_branch: "ci/test-projects",
          }),
        }),
        /invalid adoption transition reference artifact/,
      ],
      [
        adoptionApi(reference, {
          run: run({
            id: ADOPTION_REFERENCE.runId,
            event: "pull_request",
            head_sha: ADOPTION_REFERENCE.headSha,
            head_branch: "ci/test-projects",
            repository: { full_name: REPO },
          }),
        }),
        /run repository metadata is incomplete/,
      ],
      [
        adoptionApi(reference, { download: () => ({ ...reference, tree: BASE_TREE }) }),
        /Invalid adoption transition reference inventory/,
      ],
      [
        adoptionApi(reference, { download: () => ({ ...reference, commit: BASE_SHA }) }),
        /Invalid adoption transition reference inventory/,
      ],
      [
        adoptionApi(reference, {
          download: () => {
            throw new Error("download unavailable")
          },
        }),
        /Invalid adoption transition reference inventory.*download unavailable/,
      ],
      [
        adoptionApi(reference, { download: () => null }),
        /Invalid adoption transition reference inventory/,
      ],
      [
        adoptionApi(reference, { download: () => "{" }),
        /Invalid adoption transition reference inventory/,
      ],
    ] as const) {
      assert.throws(() => fetchAdoptionReference(expected, api), pattern)
    }
    assert.throws(
      () => fetchAdoptionReference({ ...expected, baseSha: PARENT_SHA }, adoptionApi(reference)),
      /applies only to base/
    )
    assert.throws(
      () => readBaseInventory({ ...expected, baseSha: PARENT_SHA }, adoptionApi(reference)),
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

  it("accepts equivalent repeated artifacts deterministically and rejects divergent content", () => {
    const expected = { baseSha: BASE_SHA, baseTree: BASE_TREE, repository: REPO }
    const equivalent = candidate()
    const twoArtifacts = [
      artifact({ id: 11, workflow_run: { ...artifact().workflow_run, id: 21 } }),
      artifact(),
    ]
    const runs = new Map([
      [20, run()],
      [21, run({ id: 21 })],
    ])
    const read = fetchBaseInventory(expected, {
      artifacts: () => twoArtifacts,
      run: (_repository, id) => runs.get(id) ?? run(),
      download: () => equivalent,
    })
    assert.deepEqual(read, equivalent)
    const reversed = fetchBaseInventory(expected, {
      artifacts: () => [...twoArtifacts].reverse(),
      run: (_repository, id) => runs.get(id) ?? run(),
      download: () => equivalent,
    })
    assert.deepEqual(reversed, equivalent)
    const divergent = compileInventory(
      [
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
                      title: "other title",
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
      ],
      meta()
    )
    assert.throws(
      () =>
        fetchBaseInventory(expected, {
          artifacts: () => twoArtifacts,
          run: (_repository, id) => runs.get(id) ?? run(),
          download: (chosen) => (chosen.id === 10 ? equivalent : divergent),
        }),
      /Divergent test-inventory artifacts.*artifact 10.*artifact 11/
    )
    assert.throws(
      () =>
        fetchBaseInventory(expected, {
          artifacts: () => twoArtifacts,
          run: (_repository, id) => runs.get(id) ?? run(),
          download: (chosen) => (chosen.id === 10 ? equivalent : null),
        }),
      /Invalid test-inventory artifact 11/
    )
  })

  it("unpacks a real artifact ZIP without external unzip and rejects malformed archives", () => {
    const root = mkdtempSync(join(tmpdir(), "suite-zip-"))
    try {
      write(root, "inventory.json", JSON.stringify(candidate()))
      const zipPath = join(root, "artifact.zip")
      const made = spawnSync(
        "python3",
        [
          "-c",
          "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:\n z.write(sys.argv[2], 'inventory.json')",
          zipPath,
          join(root, "inventory.json"),
        ],
        { encoding: "utf8" }
      )
      assert.equal(made.status, 0, made.stderr)
      assert.deepEqual(JSON.parse(unpackArtifactInventory(readFileSync(zipPath))), candidate())
      assert.throws(() => unpackArtifactInventory(Buffer.from("not a zip")), /not a ZIP archive/)
      assert.throws(() => unpackArtifactInventory(readFileSync(zipPath).subarray(0, 40)), /ZIP/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("accepts manual recovery only for the dispatched current main SHA", () => {
    const root = mkdtempSync(join(tmpdir(), "suite-recovery-"))
    const saved = { ...process.env }
    for (const key of Object.keys(saved))
      if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key)
    try {
      write(root, "package.json", "{}\n")
      treeGit(root, "init", "--quiet", "--initial-branch=main")
      const sha = commit(root, "main")
      const tree = treeGit(root, "rev-parse", "HEAD^{tree}").trim()
      const env = {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: sha,
        RECOVERY_SHA: sha,
        GITHUB_REPOSITORY: REPO,
      }
      assert.deepEqual(recoveryDispatch(root, env), { sha, tree, repository: REPO })
      assert.equal(recoveryDispatch(root, { ...env, GITHUB_EVENT_NAME: "push" }), undefined)
      const rejections = [
        [{ ...env, GITHUB_REF: "refs/heads/other" }, /not refs\/heads\/main/],
        [{ ...env, GITHUB_REF: "refs/tags/v1" }, /not refs\/heads\/main/],
        [{ ...env, RECOVERY_SHA: "" }, /confirm_sha/],
        [{ ...env, RECOVERY_SHA: "0".repeat(40) }, /confirm_sha/],
        [{ ...env, GITHUB_SHA: "0".repeat(40), RECOVERY_SHA: "0".repeat(40) }, /GITHUB_SHA/],
        [{ ...env, GITHUB_SHA: PARENT_SHA, RECOVERY_SHA: PARENT_SHA }, /differs/],
        [{ ...env, RECOVERY_SHA: PARENT_SHA }, /confirm_sha/],
        [{ ...env, GITHUB_SHA: "", RECOVERY_SHA: sha }, /GITHUB_SHA/],
      ] as const
      for (const [broken, pattern] of rejections) {
        assert.throws(() => recoveryDispatch(root, broken), pattern)
      }
    } finally {
      Object.assign(process.env, saved)
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("Git identity of the tested tree", () => {
  it("resolves base and tested commit for a pull request and a main push", () => {
    const root = mkdtempSync(join(tmpdir(), "suite-baseline-git-"))
    const saved = { ...process.env }
    const env = cleanGitEnv()
    for (const key of Object.keys(saved))
      if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key)
    try {
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, {
          cwd: root,
          env: cleanGitEnvironment(),
          encoding: "utf8",
        })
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
          const result = spawnSync("git", args, {
            cwd: root2,
            env: cleanGitEnvironment(),
            encoding: "utf8",
          })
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

  it("uses the exact github.event.before on a push, never an ancestor search", () => {
    const root = mkdtempSync(join(tmpdir(), "suite-baseline-push-"))
    const saved = { ...process.env }
    const env = cleanGitEnv()
    for (const key of Object.keys(saved))
      if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key)
    try {
      write(root, "package.json", "{}\n")
      treeGit(root, "init", "--quiet", "--initial-branch=main")
      const first = commit(root, "first")
      write(root, "middle.txt", "never had CI\n")
      const middle = commit(root, "middle")
      write(root, "head.txt", "head\n")
      const head = commit(root, "head")
      const treeOf = (sha: string) => treeGit(root, "rev-parse", `${sha}^{tree}`).trim()
      const base = resolveBaseRef(root, {
        ...env,
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_BEFORE: first,
        GITHUB_SHA: head,
        GITHUB_REPOSITORY: REPO,
      })
      assert.deepEqual(base, { baseSha: first, baseTree: treeOf(first), repository: REPO })
      assert.notEqual(base.baseSha, middle)
      for (const invalid of [undefined, "", "0".repeat(40), "not-a-sha", PARENT_SHA]) {
        assert.throws(
          () =>
            resolveBaseRef(root, {
              ...env,
              GITHUB_EVENT_NAME: "push",
              GITHUB_EVENT_BEFORE: invalid,
              GITHUB_SHA: head,
              GITHUB_REPOSITORY: REPO,
            }),
          /previous commit SHA|not a commit/
        )
      }
      assert.throws(
        () =>
          resolveBaseRef(root, {
            ...env,
            GITHUB_EVENT_NAME: "push",
            GITHUB_EVENT_BEFORE: first,
            GITHUB_SHA: middle,
            GITHUB_REPOSITORY: REPO,
          }),
        /differs from the pushed SHA/
      )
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
      assert.equal(isBootstrapBase("4fad5cf5dfab02eb4fe60496ec89b6bf0691c11e"), false)
      assert.equal(isBootstrapBase("409c096fd93f5910f27b776095bedc53fe0e09c7"), false)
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
      const result = spawnSync("git", args, {
        cwd: root,
        env: cleanGitEnvironment(),
        encoding: "utf8",
      })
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
        env: cleanGitEnvironment(),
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
