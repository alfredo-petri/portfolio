import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"

import {
  ADOPTION_GUARD_FILES,
  ADOPTION_REFERENCE,
  type Artifact,
  BOOTSTRAP_BASE_SHA,
  assertMainPushApproval,
  assertMainTip,
  fetchAdoptionReference,
  fetchBaseInventory,
  isBootstrapBase,
  projectAdoptionReference,
  readBaseExceptions,
  readBaseInventory,
  reconfirmApproval,
  recoveryDispatch,
  resolveBaseRef,
  runIdentity,
  selectInventoryArtifact,
  testedCommit,
  unpackArtifactInventory,
  validateInventoryForBase,
  type WorkflowRun,
} from "./suite-baseline.mts"
import { evaluateChanges, parseChangeset } from "./changeset-check.mts"
import {
  compileInventory,
  exactInventoryProblems,
  INVENTORY_VERSION,
  inventoryProblems,
  makeContext,
  type Inventory,
  type InventoryOutcome,
  parseInventory,
} from "./suite-report.mts"
import { type Exceptions, EXCEPTIONS_FILE, ROOT } from "./suite-projects.mts"
import type { JobReport } from "./suite-report.mts"
import {
  certifiedRevert,
  provePersistentFailure,
  proveSquash,
  type RevertApi,
  type SquashRevert,
  squashRevert,
} from "./suite-revert.mts"

// The fixtures see no configuration of the host, neither its identity nor its hooks, and Git does not
// guess an identity: a commit without its own fails here as it does on a clean runner.
const cleanGitEnvironment = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "user.useConfigOnly",
  GIT_CONFIG_VALUE_0: "true",
})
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
      head_branch: "ci/test-projects",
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
  // Later runs have greater numbers, and these fixtures give greater ids to later runs.
  run_number: changes.id ?? 20,
  run_attempt: 1,
  check_suite_id: 30,
  path: ".github/workflows/ci.yml",
  event: "push",
  status: "completed",
  conclusion: "success",
  head_sha: BASE_SHA,
  head_branch: "main",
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

const commit = (root: string, message: string, ...options: string[]): string => {
  treeGit(root, "add", "-A")
  treeGit(
    root,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--quiet",
    ...options,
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
      mainPushRuns: [run()],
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
          mainPushRuns: [run()],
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
    const dispatchRun = run({ id: 21, event: "workflow_dispatch", head_branch: "main" })
    const recovered = artifact({ workflow_run: { ...artifact().workflow_run, id: 21 } })
    const pushRun = run({ event: "push", head_branch: "main" })
    const expected = { baseSha: BASE_SHA, baseTree: BASE_TREE, repository: REPO }
    const api = {
      artifacts: () => [recovered],
      run: (_repository: string, id: number) => (id === 21 ? dispatchRun : pushRun),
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
    const read: number[] = []
    const detailOf = (detail: unknown) => (_repository: string, id: number) => {
      read.push(id)
      return detail
    }
    assert.equal(
      assertMainPushApproval(REPO, BASE_SHA, [dispatchRun, pushRun], detailOf(pushRun)).id,
      pushRun.id
    )
    assert.deepEqual(read, [20])
    for (const detail of [{ ...pushRun, conclusion: "failure" }, { ...pushRun, id: 22 }, null]) {
      assert.throws(
        () => assertMainPushApproval(REPO, BASE_SHA, [pushRun], detailOf(detail)),
        /requires an independent .*contradict/
      )
    }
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
    const dispatchArtifact = recovered
    const runs = new Map([
      [21, dispatchRun],
      [20, pushRun],
    ])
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

  it("accepts the inventory of a pull request for a base on main only with its own green push", () => {
    const expected = { baseSha: BASE_SHA, baseTree: BASE_TREE, repository: REPO }
    const side = run({ id: 21, event: "pull_request", head_branch: "side" })
    const owned = { ...artifact().workflow_run, id: 21 }
    const api = (changes: Partial<NonNullable<Parameters<typeof fetchBaseInventory>[1]>> = {}) => ({
      artifacts: () => [artifact({ workflow_run: owned })],
      run: (_repository: string, id: number) => (id === 21 ? side : run()),
      download: (): unknown => candidate(),
      mainPushRuns: () => [run()],
      ...changes,
    })
    assert.deepEqual(fetchBaseInventory(expected, api()), candidate())
    // The proof comes from the list of runs: an earlier failure does not hide the latest green push,
    // and a later one does.
    const earlier = run({ id: 19, conclusion: "failure" })
    const later = run({ id: 22, conclusion: "failure" })
    assert.deepEqual(
      fetchBaseInventory(expected, api({ mainPushRuns: () => [earlier, side, run()] })),
      candidate()
    )
    assert.throws(
      () => fetchBaseInventory(expected, api({ mainPushRuns: () => [run(), side, later] })),
      /pull request inventory lacks an independent/
    )

    const other = { id: 7, full_name: REPO }
    const anonymous = { full_name: REPO }
    const refused: [string, Partial<WorkflowRun>[]][] = [
      ["no push", []],
      ["the pull request itself", [side]],
      ["failure", [{ conclusion: "failure" }]],
      ["cancelled", [{ conclusion: "cancelled" }]],
      ["pending", [{ status: "in_progress", conclusion: null }]],
      ["other SHA", [{ head_sha: PARENT_SHA }]],
      ["other branch", [{ head_branch: "side" }]],
      ["dispatch", [{ event: "workflow_dispatch" }]],
      ["other workflow", [{ path: ".github/workflows/docs.yml" }]],
      ["fork", [{ head_repository: { id: 7, full_name: "f/portfolio" } }]],
      ["other repository", [{ repository: { id: 7, full_name: "f/portfolio" } }]],
      ["no repository ids", [{ repository: anonymous, head_repository: anonymous }]],
      ["no head repository id", [{ head_repository: anonymous }]],
      ["other repository ids", [{ repository: other, head_repository: other }]],
      ["no run id", [{ id: undefined as unknown as number }]],
    ]
    for (const [name, runs] of refused) {
      assert.throws(
        () =>
          fetchBaseInventory(
            expected,
            api({
              mainPushRuns: () => runs.map((changes) => run(changes)),
              run: (_repository, id) => (id === 21 ? side : run(runs[0])),
            })
          ),
        /pull request inventory lacks an independent completed successful Product CI push on main|Could not verify the independent main push approval/,
        name
      )
    }
    assert.throws(
      () =>
        fetchBaseInventory(
          expected,
          api({
            mainPushRuns: () => {
              throw new Error("actions API unavailable")
            },
          })
        ),
      /Could not verify the independent main push approval.*actions API unavailable/
    )
    // A run is read whole or not at all.
    for (const field of [
      ...(["id", "run_number", "run_attempt", "check_suite_id", "path"] as const),
      ...([
        "event",
        "status",
        "conclusion",
        "head_sha",
        "head_branch",
        "repository",
        "head_repository",
      ] as const),
    ]) {
      assert.throws(
        () => runIdentity({ ...run(), [field]: undefined }, REPO),
        /incomplete or contradictory metadata/,
        field
      )
    }
    const fork = { full_name: "fork/portfolio" }
    assert.throws(() => runIdentity({ ...run(), head_repository: fork }, REPO), /incomplete/)
    const pending = { ...run(), status: "queued", conclusion: null }
    assert.equal(runIdentity(pending, REPO).conclusion, null)
    assert.throws(() => runIdentity({ ...pending, status: undefined }, REPO), /incomplete/)

    // One run listed twice is not two runs, whatever the order and the results.
    for (const conclusions of [
      ["failure", "success"],
      ["success", "failure"],
      ["success", "success"],
    ]) {
      const listed = conclusions.map((conclusion) => run({ conclusion }))
      for (const source of [api(), api({ artifacts: () => [artifact()], run: () => run() })]) {
        assert.throws(
          () => fetchBaseInventory(expected, { ...source, mainPushRuns: () => listed }),
          /run 20 is listed more than once/
        )
      }
      assert.throws(
        () => assertMainPushApproval(REPO, BASE_SHA, listed),
        /requires an independent .*run 20 is listed more than once/
      )
    }
    // The list and the detail of the run of the artifact have to agree, in both directions.
    const pushed = { artifacts: () => [artifact()], run: () => run() }
    assert.deepEqual(fetchBaseInventory(expected, api(pushed)), candidate())
    for (const [listed, pattern] of [
      [[], /is not a certified push on main/],
      [[run({ id: 22 })], /is not a certified push on main/],
      [[run({ conclusion: "failure" })], /run 20 contradicts its own listing/],
      [[run({ event: "pull_request", head_branch: "side" })], /run 20 contradicts its own/],
      [[run({ run_attempt: 2 })], /run 20 contradicts its own listing/],
      [[run({ check_suite_id: 31 })], /run 20 contradicts its own listing/],
    ] as const) {
      assert.throws(
        () => fetchBaseInventory(expected, api({ ...pushed, mainPushRuns: () => [...listed] })),
        pattern
      )
    }
    // The push that authorizes the run of another event agrees with its own detail as well.
    for (const event of ["pull_request", "workflow_dispatch"]) {
      const branch = event === "pull_request" ? "side" : "main"
      const borrowed = run({ id: 21, event, head_branch: branch })
      const details: number[] = []
      const withDetail = (detail: unknown, listed: WorkflowRun[] = [run()]) =>
        api({
          mainPushRuns: () => listed,
          run: (_repository, id) => {
            details.push(id)
            return id === 21 ? borrowed : (detail as WorkflowRun)
          },
        })
      assert.deepEqual(fetchBaseInventory(expected, withDetail(run())), candidate())
      assert.deepEqual(details, [21, 20])
      for (const change of [
        { conclusion: "failure" },
        { status: "in_progress", conclusion: null },
        { run_attempt: 2 },
        { event: "workflow_dispatch" },
        { head_branch: "side" },
        { head_sha: PARENT_SHA },
        { repository: null },
      ]) {
        assert.throws(
          () => fetchBaseInventory(expected, withDetail({ ...run(), ...change })),
          /run 20 (?:contradicts its own listing|has incomplete or contradictory metadata)/
        )
      }
      // Another green push does not make up for the contradiction of the one that authorizes.
      const contradicted = withDetail({ ...run(), conclusion: "failure" }, [run({ id: 19 }), run()])
      assert.throws(() => fetchBaseInventory(expected, contradicted), /run 20 contradicts/)
      assert.throws(
        () =>
          fetchBaseInventory(expected, {
            ...withDetail(run()),
            run: (_repository, id) => {
              if (id === 20) throw new Error("actions API unavailable")
              return borrowed
            },
          }),
        /Could not verify the independent main push approval.*actions API unavailable/
      )
    }
    // The detail that an artifact of the push already brought is not read again.
    const both: number[] = []
    fetchBaseInventory(
      expected,
      api({
        artifacts: () => [artifact(), artifact({ id: 11, workflow_run: owned })],
        run: (_repository, id) => {
          both.push(id)
          return id === 21 ? side : run()
        },
      })
    )
    assert.deepEqual(both, [20, 21])
    // Nor is the detail of an earlier push that authorizes nothing.
    const second = run({ id: 22 })
    const only: number[] = []
    fetchBaseInventory(
      expected,
      api({
        artifacts: () => [artifact({ workflow_run: { ...owned, id: 22 } })],
        mainPushRuns: () => [run(), second],
        run: (_repository, id) => {
          only.push(id)
          return id === 22 ? second : run()
        },
      })
    )
    assert.deepEqual(only, [22])
    // The selection itself does not trust a list without that detail.
    assert.throws(
      () =>
        selectInventoryArtifact({
          baseSha: BASE_SHA,
          repository: REPO,
          artifacts: [artifact({ workflow_run: owned })],
          runs: [side],
          mainPushRuns: [run()],
        }),
      /pull request inventory lacks an independent/
    )

    // A single request for the list, and none for a stacked pull request.
    let requests = 0
    const counted = api({
      ...pushed,
      mainPushRuns: () => {
        requests += 1
        return [run()]
      },
    })
    fetchBaseInventory(expected, counted)
    assert.equal(requests, 1)
    fetchBaseInventory({ ...expected, stacked: true }, counted)
    assert.equal(requests, 1)

    // The proof does not replace the validation of the inventory itself.
    for (const [changes, pattern] of [
      [{ download: () => candidate(PARENT_SHA) }, /is not the exact base SHA/],
      [
        {
          run: (_repository: string, id: number) =>
            id === 21 ? { ...side, conclusion: "failure" } : run(),
        },
        /run not successful/,
      ],
      [
        {
          artifacts: () => [artifact({ workflow_run: owned }), artifact({ id: 11 })],
          run: (_repository: string, id: number) => (id === 21 ? side : run()),
          download: ({ id }: Artifact) =>
            id === 11 ? candidate() : { ...candidate(), outcomes: [], counts: {} },
        },
        /Invalid test-inventory/,
      ],
    ] as const) {
      assert.throws(() => fetchBaseInventory(expected, api(changes)), pattern)
    }

    // A push on main proves itself, but only with a complete identity.
    const own = (artifactChange: Partial<Artifact>, runChange: Partial<WorkflowRun> = {}) =>
      fetchBaseInventory(expected, {
        ...api({ mainPushRuns: () => [run(runChange)] }),
        artifacts: () => [artifact(artifactChange)],
        run: () => run(runChange),
      })
    assert.deepEqual(own({}), candidate())
    const incomplete = { ...artifact().workflow_run, repository_id: undefined as unknown as number }
    for (const [artifactChange, runChange, pattern] of [
      [{}, { head_branch: "side" }, /is not a certified push on main/],
      [
        {},
        { repository: anonymous, head_repository: anonymous },
        /run 20 has incomplete or contradictory metadata/,
      ],
      [{ workflow_run: incomplete }, {}, /incomplete identity or expiration/],
      [{ expired: undefined as unknown as boolean }, {}, /incomplete identity or expiration/],
    ] as const) {
      assert.throws(() => own(artifactChange, runChange), pattern)
    }

    // The selection is strict unless the caller says otherwise.
    assert.throws(
      () =>
        selectInventoryArtifact({
          baseSha: BASE_SHA,
          repository: REPO,
          artifacts: [artifact({ workflow_run: owned })],
          runs: [side],
        }),
      /pull request inventory lacks an independent/
    )

    // A pull request stacked on another branch keeps its own rule.
    const stacked = { ...expected, stacked: true as const }
    const unproven = api({ mainPushRuns: () => [] })
    assert.deepEqual(fetchBaseInventory(stacked, unproven), candidate())
    assert.throws(
      () =>
        fetchBaseInventory(stacked, {
          ...unproven,
          run: (_repository, id) => (id === 21 ? run({ id, event: "workflow_dispatch" }) : run()),
        }),
      /manual recovery dispatch lacks an independent/
    )
  })

  it("follows only the latest attempt of a run, never an earlier success", () => {
    const expected = { baseSha: BASE_SHA, baseTree: BASE_TREE, repository: REPO }
    const rerun = (
      attempt: number,
      conclusion: string | null,
      changes: Partial<WorkflowRun> = {}
    ) =>
      run({
        run_attempt: attempt,
        status: conclusion === null ? "in_progress" : "completed",
        conclusion,
        ...changes,
      })
    const recover = (push: WorkflowRun) =>
      assertMainPushApproval(REPO, BASE_SHA, [push], () => push)
    const sources: [string, Partial<WorkflowRun>][] = [
      ["the push itself", {}],
      ["pull request", { id: 21, event: "pull_request", head_branch: "side" }],
      ["dispatch", { id: 21, event: "workflow_dispatch" }],
    ]
    // The list and the detail agree, and the inventory of the green attempt is still there.
    for (const [name, changes] of sources) {
      const read = (
        push: WorkflowRun,
        owner = changes.id === undefined ? push : run(changes),
        stored: Partial<Artifact>[] = [{}],
        inventory = candidate()
      ) =>
        fetchBaseInventory(expected, {
          artifacts: () =>
            stored.map((item) =>
              artifact({ workflow_run: { ...artifact().workflow_run, id: owner.id }, ...item })
            ),
          run: (_repository, id) => (id === owner.id ? owner : push),
          download: () => inventory,
          mainPushRuns: () => [push],
        })
      for (const conclusion of ["failure", "cancelled", null]) {
        const where = `${name}: ${String(conclusion)}`
        assert.throws(
          () => read(rerun(2, conclusion)),
          /is not a certified push on main|lacks an independent completed successful/,
          where
        )
        if (changes.id === undefined) continue
        const owner = rerun(2, conclusion, changes)
        assert.throws(() => read(run(), owner), /run not successful/, where)
      }
      // A later green attempt authorizes again, but it does not replace the inventory.
      const green = rerun(3, "success")
      assert.deepEqual(read(green), candidate(), name)
      assert.throws(() => read(green, undefined, []), /No test-inventory artifact/, name)
      assert.throws(() => read(green, undefined, [{ expired: true }]), /artifact expired/, name)
      assert.throws(
        () => read(green, undefined, undefined, candidate(PARENT_SHA)),
        /is not the exact base SHA/,
        name
      )
    }
    for (const conclusion of ["failure", "cancelled", null]) {
      assert.throws(() => recover(rerun(2, conclusion)), /requires an independent completed/)
    }
    assert.equal(recover(rerun(3, "success")).attempt, 3)
  })

  it("lets only the latest push event of a commit release it, whatever the source of the inventory", () => {
    const expected = { baseSha: BASE_SHA, baseTree: BASE_TREE, repository: REPO }
    const old = run()
    const latest = (changes: Partial<WorkflowRun> = {}) => run({ id: 22, ...changes })
    const sources: [string, WorkflowRun][] = [
      ["old push", old],
      ["pull request", run({ id: 21, event: "pull_request", head_branch: "side" })],
      ["dispatch", run({ id: 21, event: "workflow_dispatch" })],
    ]
    const read = (
      owner: WorkflowRun,
      listed: WorkflowRun[],
      detail: (id: number) => unknown = (id) => listed.find((item) => item.id === id),
      base: Parameters<typeof fetchBaseInventory>[0] = expected
    ) =>
      fetchBaseInventory(base, {
        artifacts: () => [artifact({ workflow_run: { ...artifact().workflow_run, id: owner.id } })],
        run: (_repository, id) => (id === owner.id ? owner : (detail(id) as WorkflowRun)),
        download: () => candidate(),
        mainPushRuns: () => listed,
      })
    const recover = (
      listed: WorkflowRun[],
      detail: (id: number) => unknown = (id) => listed.find((item) => item.id === id)
    ) => assertMainPushApproval(REPO, BASE_SHA, listed, (_repository, id) => detail(id))
    const orders = (...items: WorkflowRun[]) => [items, [...items].reverse()]

    for (const changes of [
      { conclusion: "failure" },
      { conclusion: "cancelled" },
      { status: "in_progress", conclusion: null },
      { status: "queued", conclusion: null },
    ]) {
      for (const listed of [
        ...orders(old, latest(changes)),
        // A rerun of the old event is more recent in time, but it is not a later event.
        ...orders({ ...old, run_attempt: 5 }, latest(changes)),
      ]) {
        const where = `${JSON.stringify(changes)} ${listed.map(({ id }) => id).join()}`
        for (const [name, source] of sources) {
          const owner = source === old ? (listed.find(({ id }) => id === 20) ?? old) : source
          assert.throws(
            () => read(owner, listed),
            /latest push on main .* is not green|lacks an independent completed successful/,
            `${name}: ${where}`
          )
          // A pull request stacked on another branch keeps its own rule.
          if (owner.event !== "workflow_dispatch") {
            const stacked = { ...expected, stacked: true as const }
            assert.deepEqual(read(owner, listed, undefined, stacked), candidate())
          }
        }
        assert.throws(() => recover(listed), /requires an independent completed successful/, where)
      }
    }

    // The latest event is green: every source serves, also after an old failure.
    for (const listed of orders(old, latest())) {
      for (const [name, source] of sources) {
        assert.deepEqual(read(source, listed), candidate(), name)
      }
      assert.deepEqual(read(latest(), listed), candidate())
      assert.equal(recover(listed).id, 22)
    }
    for (const listed of orders({ ...old, run_attempt: 5, conclusion: "failure" }, latest())) {
      for (const [name, source] of sources.slice(1)) {
        assert.deepEqual(read(source, listed), candidate(), name)
      }
      assert.deepEqual(read(latest(), listed), candidate())
      assert.equal(recover(listed).id, 22)
      const failedOwner = listed.find(({ id }) => id === 20) ?? old
      assert.throws(() => read(failedOwner, listed), /is not a certified push on main/)
    }
    // Neither the ids nor the attempts order the events.
    const reversed = [run({ run_number: 40 }), latest({ run_number: 39, run_attempt: 9 })]
    assert.equal(recover(reversed).id, 20)

    // The detail of the latest push has to agree with the list, whoever owns the inventory.
    const listed = [old, latest()]
    for (const change of [
      { conclusion: "failure" },
      { status: "in_progress", conclusion: null },
      { run_attempt: 2 },
      { run_number: 23 },
      { run_number: undefined },
      { check_suite_id: 31 },
      { head_sha: PARENT_SHA },
      { head_branch: "side" },
      { event: "workflow_dispatch" },
    ]) {
      const detail = () => ({ ...latest(), ...change })
      const pattern =
        /run 22 (?:contradicts its own listing|has incomplete or contradictory metadata)/
      for (const [name, source] of sources) {
        assert.throws(() => read(source, listed, detail), pattern, name)
      }
      assert.throws(() => recover(listed, detail), pattern)
    }
    const unavailable = (): never => {
      throw new Error("actions API unavailable")
    }
    for (const [name, source] of sources) {
      assert.throws(() => read(source, listed, unavailable), /actions API unavailable/, name)
    }
    // Without a single order there is no latest event.
    for (const [change, pattern] of [
      [{ run_number: 20 }, /runs 2[02] and 2[02] have the same run number 20/],
      [{ run_number: undefined }, /run 22 has incomplete or contradictory metadata/],
      [{ run_number: 0 }, /run 22 has incomplete or contradictory metadata/],
      [{ run_number: "22" as unknown as number }, /run 22 has incomplete or contradictory/],
    ] as const) {
      for (const ambiguous of orders(old, latest(change))) {
        for (const [name, source] of sources) {
          assert.throws(() => read(source, ambiguous), pattern, name)
        }
        assert.throws(() => recover(ambiguous), pattern)
      }
    }
  })

  it("confirms at the end the same push that released the base, with a new list and a new detail", () => {
    const expected = { baseSha: BASE_SHA, baseTree: BASE_TREE, repository: REPO }
    const old = run()
    const latest = run({ id: 22 })
    const side = run({ id: 21, event: "pull_request", head_branch: "side" })
    const dispatch = run({ id: 21, event: "workflow_dispatch" })
    const read = (owner: WorkflowRun, stacked = false, pushes = [old, latest]) => {
      let downloads = 0
      const result = () =>
        readBaseInventory(stacked ? { ...expected, stacked: true } : expected, {
          artifacts: () => [
            artifact({ workflow_run: { ...artifact().workflow_run, id: owner.id } }),
          ],
          run: (_repository, id) => [owner, ...pushes].find((item) => item.id === id) ?? owner,
          download: () => {
            downloads += 1
            return candidate()
          },
          mainPushRuns: () => pushes,
        })
      return { result, downloads: () => downloads }
    }
    // Whatever the source of the inventory, what released it is the latest push.
    const approval = runIdentity(latest, REPO)
    for (const owner of [old, latest, side, dispatch]) {
      assert.deepEqual(read(owner).result(), { inventory: candidate(), approval }, owner.event)
      const unproven = read(owner, false, [old, { ...latest, conclusion: "failure" }])
      assert.throws(() => unproven.result())
      assert.equal(unproven.downloads(), 0, "nothing is downloaded without the first proof")
    }
    // A stacked pull request depends on a push only for the inventory of a recovery.
    assert.deepEqual(read(side, true).result(), { inventory: candidate() })
    assert.deepEqual(read(old, true).result(), { inventory: candidate() })
    assert.deepEqual(read(dispatch, true).result(), { inventory: candidate(), approval })

    // A recovery that was refused does not make the pull request depend on the push.
    const beside = readBaseInventory(
      { ...expected, stacked: true },
      {
        artifacts: () => [
          artifact({ workflow_run: { ...artifact().workflow_run, id: 20 } }),
          artifact({
            id: 11,
            expired: true,
            workflow_run: { ...artifact().workflow_run, id: 21 },
          }),
        ],
        run: (_repository, id) => [old, dispatch, latest].find((item) => item.id === id) ?? old,
        download: () => candidate(),
        mainPushRuns: () => [old, latest],
      }
    )
    assert.deepEqual(beside, { inventory: candidate() })

    const confirm = (listed: unknown[], detail: unknown = latest) =>
      reconfirmApproval(REPO, approval, {
        runs: () => listed as WorkflowRun[],
        run: (_repository, id) => {
          assert.equal(id, 22)
          return detail
        },
      })
    confirm([old, latest])
    confirm([latest, old])
    // What happens to an earlier event changes nothing.
    confirm([{ ...old, run_attempt: 2, conclusion: "failure" }, latest])
    const rerun = { ...latest, run_attempt: 2 }
    const later = run({ id: 23 })
    const pending = { status: "in_progress", conclusion: null }
    const lost = /the push run 22 that released .* is not confirmed at the end/
    for (const [name, listed, detail] of [
      ["rerun pending", [old, { ...rerun, ...pending }], { ...rerun, ...pending }],
      [
        "rerun red",
        [old, { ...rerun, conclusion: "failure" }],
        { ...rerun, conclusion: "failure" },
      ],
      ["rerun cancelled", [{ ...rerun, conclusion: "cancelled" }], latest],
      // Even green: the result was compared under another authorization.
      ["rerun green", [old, rerun], rerun],
      ["rerun only in the list", [old, rerun], latest],
      ["rerun only in the detail", [old, latest], { ...rerun, ...pending }],
      ["green rerun only in the detail", [old, latest], rerun],
      ["same attempt red in the detail", [old, latest], { ...latest, conclusion: "failure" }],
      ["later push green", [old, latest, later], latest],
      ["later push pending", [old, latest, { ...later, ...pending }], latest],
      ["later push red", [{ ...later, conclusion: "failure" }, latest], latest],
      ["gone from the list", [old], latest],
      ["empty list", [], latest],
      ["listed twice", [latest, latest], latest],
      ["other suite", [{ ...latest, check_suite_id: 31 }], { ...latest, check_suite_id: 31 }],
      ["incomplete list", [{ ...latest, run_number: undefined }], latest],
      ["incomplete detail", [latest], { ...latest, head_branch: undefined }],
      ["no detail", [latest], null],
    ] as [string, unknown[], unknown][]) {
      assert.throws(
        () =>
          reconfirmApproval(REPO, approval, {
            runs: () => listed as WorkflowRun[],
            run: () => detail,
          }),
        lost,
        name
      )
    }
    const unavailable = (): never => {
      throw new Error("actions API unavailable")
    }
    for (const api of [
      { runs: unavailable, run: () => latest },
      { runs: () => [latest], run: unavailable },
    ]) {
      assert.throws(
        () => reconfirmApproval(REPO, approval, api),
        /is not confirmed at the end: actions API unavailable/
      )
    }

    const tip = { ref: "refs/heads/main", object: { type: "commit", sha: BASE_SHA } }
    assertMainTip(REPO, BASE_SHA, () => tip)
    for (const answer of [
      { ...tip, object: { type: "commit", sha: PARENT_SHA } },
      { ...tip, object: { type: "tag", sha: BASE_SHA } },
      { ...tip, object: { sha: BASE_SHA } },
      { ...tip, object: { type: "commit" } },
      { ...tip, object: null },
      { ...tip, ref: "refs/heads/main-next" },
      { object: tip.object },
      [tip],
      {},
      null,
      "main",
    ]) {
      assert.throws(() => assertMainTip(REPO, BASE_SHA, () => answer), /main is not at 1{40}/)
    }
    assert.throws(() => assertMainTip(REPO, BASE_SHA, unavailable), /actions API unavailable/)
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
      mainPushRuns: () => [run()],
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
    assert.equal(readBaseInventory(expected, adoptionApi(reference)).inventory.counts.executed, 6)
    // Its own rule approves the reference: there is no push to confirm at the end.
    assert.equal(readBaseInventory(expected, adoptionApi(reference)).approval, undefined)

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
        head_branch: "ci/test-projects",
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
                head_branch: "ci/test-projects",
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
    // The fixed run is read like any other one: whole and coherent, or not at all.
    const referenceRun = adoptionApi(reference).run()
    const invalid: Record<string, unknown[]> = {
      id: ["52091344488"],
      run_number: [0, "283", null],
      run_attempt: [0, 1.5, "1", null],
      check_suite_id: [0, "30", null],
      path: [""],
      event: [""],
      head_sha: [""],
      head_branch: ["", 1, null],
      status: [""],
      conclusion: ["", null],
      repository: [null, { full_name: REPO }],
      head_repository: [
        null,
        { full_name: REPO },
        { id: REPO_ID, full_name: "fork/portfolio" },
        { id: REPO_ID + 1, full_name: REPO },
      ],
    }
    for (const [field, values] of Object.entries(invalid)) {
      for (const value of [undefined, ...values]) {
        let downloads = 0
        const api = adoptionApi(reference, {
          run: { ...referenceRun, [field]: value } as WorkflowRun,
          download: () => {
            downloads += 1
            return reference
          },
        })
        const where = `${field}: ${JSON.stringify(value)}`
        assert.throws(
          () => readBaseInventory(expected, api),
          /invalid adoption transition reference .*has incomplete or contradictory metadata/,
          where
        )
        assert.equal(downloads, 0, where)
      }
    }
    // The artifact and its run name the same branch, before anything is downloaded.
    for (const [ofArtifact, ofRun] of [
      [undefined, "ci/test-projects"],
      ["", "ci/test-projects"],
      [null, "ci/test-projects"],
      ["main", "ci/test-projects"],
      ["ci/test-projects", "main"],
      ["ci/test-projects", undefined],
      [undefined, undefined],
      ["", ""],
    ] as [unknown, unknown][]) {
      const api = adoptionApi(reference, {
        artifacts: [
          {
            ...exactArtifact,
            workflow_run: { ...exactArtifact.workflow_run, head_branch: ofArtifact },
          } as Artifact,
        ],
        run: { ...referenceRun, head_branch: ofRun } as WorkflowRun,
        download: () => assert.fail("downloaded"),
      })
      assert.throws(
        () => readBaseInventory(expected, api),
        /invalid adoption transition reference .*artifact head branch .* is missing or differs from its run/,
        `${String(ofArtifact)} and ${String(ofRun)}`
      )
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
      mainPushRuns: () => [runMain],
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
      mainPushRuns: () => [...runs.values()],
      download: () => equivalent,
    })
    assert.deepEqual(read, equivalent)
    const reversed = fetchBaseInventory(expected, {
      artifacts: () => [...twoArtifacts].reverse(),
      run: (_repository, id) => runs.get(id) ?? run(),
      mainPushRuns: () => [...runs.values()],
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
          mainPushRuns: () => [...runs.values()],
          download: (chosen) => (chosen.id === 10 ? equivalent : divergent),
        }),
      /Divergent test-inventory artifacts.*artifact 10.*artifact 11/
    )
    assert.throws(
      () =>
        fetchBaseInventory(expected, {
          artifacts: () => twoArtifacts,
          run: (_repository, id) => runs.get(id) ?? run(),
          mainPushRuns: () => [...runs.values()],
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

      // GitHub writes the archive as a stream: the checksum and the sizes come after the data, and
      // the local header has none of them.
      const streamed = (method: "STORED" | "DEFLATED", text: string): Buffer => {
        const result = spawnSync(
          "python3",
          [
            "-c",
            "import sys, zipfile\nclass Stream:\n def write(self, data): return sys.stdout.buffer.write(data)\n def flush(self): sys.stdout.buffer.flush()\nwith zipfile.ZipFile(Stream(), 'w', getattr(zipfile, 'ZIP_' + sys.argv[1])) as z:\n z.writestr('inventory.json', sys.stdin.buffer.read())",
            method,
          ],
          { input: text }
        )
        assert.equal(result.status, 0, String(result.stderr))
        return result.stdout
      }
      const text = JSON.stringify(candidate())
      const altered = text.replace('"passes"', '"passed"')
      assert.notEqual(altered, text)
      assert.equal(altered.length, text.length)
      assert.doesNotThrow(() => parseInventory(JSON.parse(altered)))
      const checksumOf = (zip: Buffer): number =>
        zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 16
      for (const method of ["STORED", "DEFLATED"] as const) {
        const zip = streamed(method, text)
        assert.equal(zip.readUInt16LE(6) & 8, 8, method)
        assert.equal(zip.readUInt32LE(14), 0, method)
        assert.equal(unpackArtifactInventory(zip), text, method)
        // Another title, with the same size and sound JSON, under the checksum of the original.
        const corrupted = streamed(method, altered)
        assert.equal(unpackArtifactInventory(corrupted), altered, method)
        zip.copy(corrupted, checksumOf(corrupted), checksumOf(zip), checksumOf(zip) + 4)
        assert.throws(
          () => unpackArtifactInventory(corrupted),
          /ZIP entry checksum mismatch/,
          method
        )
      }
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
      // Only a pull request to another named branch is stacked; anything else has a base on main.
      for (const [event, base, stacked] of [
        ["pull_request", "next", true],
        ["pull_request", "main", undefined],
        ["pull_request", "", undefined],
        ["pull_request", undefined, undefined],
        [undefined, "next", undefined],
      ] as const) {
        const resolved = resolveBaseRef(root, {
          ...env,
          GITHUB_REPOSITORY: REPO,
          GITHUB_EVENT_NAME: event,
          GITHUB_BASE_REF: base,
        })
        assert.equal(resolved.stacked, stacked, `${event} ${base}`)
      }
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

type Json = Record<string, unknown>

// Certified A, failed squash B and revert C in a small repository, with the Actions metadata of a
// push of B that failed twice.
const revertFixture = () => {
  const root = mkdtempSync(join(tmpdir(), "suite-revert-"))
  const note = ".changeset/revert.md"
  const noteText = (sha: string, entries = '"@portfolio/web": patch') =>
    `---\n${entries}\n---\n\nRestore the certified tree.\n\nThis reverts commit ${sha}.\n`
  treeGit(root, "init", "--quiet", "--initial-branch=main")
  write(root, "apps/web/package.json", '{ "name": "@portfolio/web" }\n')
  write(root, "kept.txt", "certified\n")
  write(root, "removed.txt", "certified\n")
  // Git orders the folder of changesets as if its name ended in a slash, after this file.
  write(root, ".changeset-order.txt", "certified\n")
  write(root, ".changeset/consumed.md", '---\n"@portfolio/web": patch\n---\n\nConsumed.\n')
  const certified = commit(root, "certified")
  write(root, "kept.txt", "failed\n")
  write(root, "added.txt", "failed\n")
  write(root, ".changeset/failed.md", '---\n"@portfolio/web": patch\n---\n\nFails.\n')
  rmSync(join(root, "removed.txt"))
  rmSync(join(root, ".changeset/consumed.md"))
  const failed = commit(root, "failed squash")

  const restore = (): void => {
    treeGit(root, "rm", "-r", "-q", "--ignore-unmatch", ".")
    treeGit(root, "checkout", certified, "--", ".")
  }
  // A squash of the revert on top of `parent`, after `change` touches the restored tree.
  const revert = (change: () => void = () => {}, parent = failed): string => {
    treeGit(root, "checkout", "--quiet", "--force", "-B", "main", parent)
    restore()
    write(root, note, noteText(failed))
    change()
    return commit(root, "revert")
  }
  const push = (before = failed): NodeJS.ProcessEnv => ({
    ...cleanGitEnv(),
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    GITHUB_EVENT_BEFORE: before,
    GITHUB_SHA: treeGit(root, "rev-parse", "HEAD").trim(),
    GITHUB_REPOSITORY: REPO,
  })
  const shape = (env = push()) => squashRevert(resolveBaseRef(root, env), root, env)
  return { root, note, noteText, certified, failed, revert, push, shape }
}

const startOf = (attempt: number): string => `2026-01-01T0${attempt}:00:00Z`

const failedPush = (attempt: number, changes: Json = {}): Json => ({
  ...run({ event: "push", head_branch: "main", conclusion: "failure" }),
  check_suite_id: 30,
  run_attempt: attempt,
  run_started_at: startOf(attempt),
  ...changes,
})

const jobStep = (attempt: number, changes: Json = {}): Json => ({
  name: "Test",
  number: 2,
  status: "completed",
  conclusion: "failure",
  started_at: startOf(attempt),
  completed_at: startOf(attempt),
  ...changes,
})

const failedJob = (attempt: number, changes: Json = {}): Json => ({
  run_id: 20,
  run_attempt: attempt,
  head_sha: BASE_SHA,
  name: "db",
  status: "completed",
  conclusion: "failure",
  started_at: startOf(attempt),
  completed_at: startOf(attempt),
  steps: [
    jobStep(attempt, { name: "Install", number: 1, conclusion: "success" }),
    jobStep(attempt),
  ],
  ...changes,
})

const listOf = (key: string, items: readonly unknown[]): Json => ({
  total_count: items.length,
  [key]: items,
})

const failureApi = (
  changes: { runs?: unknown; attempts?: unknown[]; jobs?: unknown[] } = {}
): Pick<RevertApi, "runs" | "attempt" | "jobs"> => {
  const attempts = changes.attempts ?? [failedPush(1), failedPush(2)]
  return {
    runs: () => ("runs" in changes ? changes.runs : listOf("workflow_runs", attempts.slice(-1))),
    attempt: (_repository, _run, attempt) => attempts[attempt - 1],
    jobs: (_repository, _run, attempt) =>
      changes.jobs?.[attempt - 1] ?? listOf("jobs", [failedJob(attempt)]),
  }
}

// What GitHub records of a squash; the shapes come from real pushes on main.
const squashApi = (
  { failed, failedTree, certified }: Pick<SquashRevert, "failed" | "failedTree" | "certified">,
  changes: { suite?: Json; commit?: Json; proposed?: Json; pulls?: unknown; pull?: Json } = {}
): Pick<RevertApi, "suite" | "commit" | "pulls" | "pull"> => {
  const repository = { id: REPO_ID, full_name: REPO }
  const squash = {
    parents: [{ sha: certified.baseSha }],
    committer: { login: "web-flow", id: 19864447 },
    commit: { tree: { sha: failedTree }, verification: { verified: true, reason: "valid" } },
    ...changes.commit,
  }
  const proposed = { commit: { tree: { sha: failedTree } }, ...changes.proposed }
  return {
    suite: () => ({
      id: 30,
      head_branch: "main",
      head_sha: failed,
      before: certified.baseSha,
      after: failed,
      status: "completed",
      conclusion: "failure",
      app: { slug: "github-actions" },
      repository,
      ...changes.suite,
    }),
    commit: (_repository, sha) => ({ sha, ...(sha === failed ? squash : proposed) }),
    pulls: () => changes.pulls ?? [{ number: 1, merge_commit_sha: failed, base: { ref: "main" } }],
    pull: () => ({
      number: 1,
      merged: true,
      merge_commit_sha: failed,
      head: { sha: "8".repeat(40) },
      base: { ref: "main", repo: repository },
      ...changes.pull,
    }),
  }
}

const notMainPush: [string, Json][] = [
  ["other branch", { head_branch: "side" }],
  ["fork", { head_repository: { id: 7, full_name: "fork/portfolio" } }],
]

describe("exact revert of a failed squash", () => {
  it("proves the topology and the restored tree on a push and on a pull request", () => {
    const { root, note, certified, failed, revert, shape, push } = revertFixture()
    try {
      const pushed = revert()
      const expected = {
        failed,
        failedTree: treeGit(root, "rev-parse", `${failed}^{tree}`).trim(),
        certified: {
          baseSha: certified,
          baseTree: treeGit(root, "rev-parse", `${certified}^{tree}`).trim(),
          repository: REPO,
        },
        head: { commit: pushed, tree: treeGit(root, "rev-parse", "HEAD^{tree}").trim() },
        note,
      }
      assert.deepEqual(shape(), expected)

      const identity = ["-c", "user.name=test", "-c", "user.email=test@example.test"]
      const merge = (...parents: string[]): NodeJS.ProcessEnv => {
        const sha = treeGit(
          root,
          ...[...identity, "commit-tree", `${pushed}^{tree}`, "-m", "merge"],
          ...parents.flatMap((parent) => ["-p", parent])
        ).trim()
        treeGit(root, "checkout", "--quiet", "--detach", sha)
        return {
          ...push(),
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_BASE_REF: "main",
          GITHUB_BASE_SHA: failed,
          GITHUB_HEAD_SHA: parents[1],
          GITHUB_REF: "refs/pull/2/merge",
        }
      }
      const pullRequest = merge(failed, pushed)
      assert.deepEqual(shape(pullRequest), expected)

      // Only a pull request to main and a push on main; never a dispatch or a local run.
      for (const [change, pattern] of [
        [{ GITHUB_BASE_REF: "other" }, /only a pull request to main/],
        [{ GITHUB_BASE_REF: undefined }, /only a pull request to main/],
        [{ GITHUB_EVENT_NAME: "workflow_dispatch" }, /only a pull request to main/],
        [{ GITHUB_EVENT_NAME: undefined }, /only a pull request to main/],
        [{ GITHUB_REF: undefined }, /only a pull request to main/],
        [{ GITHUB_REF: "refs/heads/main" }, /only a pull request to main/],
        [{ GITHUB_REF: "refs/pull/2/head" }, /only a pull request to main/],
        [{ GITHUB_SHA: undefined }, /event does not name the checked-out commit/],
        [{ GITHUB_SHA: pushed }, /event does not name the checked-out commit/],
        [{ GITHUB_BASE_SHA: undefined }, /event does not name the failed squash/],
        [{ GITHUB_BASE_SHA: "" }, /event does not name the failed squash/],
        [{ GITHUB_BASE_SHA: certified }, /event does not name the failed squash/],
        [{ GITHUB_HEAD_SHA: undefined }, /event does not name the head/],
        [{ GITHUB_HEAD_SHA: certified }, /event does not name the head/],
      ] as const) {
        assert.throws(() => shape({ ...pullRequest, ...change }), pattern)
      }
      // The head restores the tree, but it never contained the failed squash.
      const orphan = treeGit(
        root,
        ...[...identity, "commit-tree", `${pushed}^{tree}`, "-p", certified, "-m", "orphan"]
      ).trim()
      assert.throws(() => shape(merge(failed, orphan)), /does not descend from the failed squash/)
      assert.throws(() => shape(merge(failed, pushed, certified)), /not the merge of the head/)

      treeGit(root, "checkout", "--quiet", "--force", "main")
      for (const [change, pattern] of [
        [{ GITHUB_REF: "refs/heads/other" }, /only a pull request to main or a push on main/],
        [{ GITHUB_EVENT_NAME: "workflow_dispatch" }, /only a pull request to main or a push on/],
        [{ GITHUB_SHA: undefined }, /event does not name the checked-out commit/],
        [{ GITHUB_SHA: failed }, /event does not name the checked-out commit/],
        [{ GITHUB_EVENT_BEFORE: undefined }, /event does not name the failed squash/],
        [{ GITHUB_EVENT_BEFORE: certified }, /event does not name the failed squash/],
      ] as const) {
        assert.throws(
          () =>
            squashRevert({ ...expected.certified, baseSha: failed }, root, {
              ...push(),
              ...change,
            }),
          pattern
        )
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("receives the exact event from the workflow and accepts the example of the release guide", () => {
    const workflow = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")
    for (const line of [
      "GITHUB_BASE_SHA: ${{ github.event.pull_request.base.sha }}",
      "GITHUB_HEAD_SHA: ${{ github.event.pull_request.head.sha }}",
      "GITHUB_EVENT_BEFORE: ${{ github.event.before }}",
    ]) {
      assert.ok(workflow.includes(line), line)
    }
    const guide = readFileSync(join(ROOT, "aicontext/releases.md"), "utf8")
    const [, example] = /```sh\n([^`]*This reverts commit[^`]*)```/.exec(guide) ?? []
    assert.ok(example)
    const { root, failed, shape } = revertFixture()
    try {
      treeGit(root, "update-ref", "refs/remotes/origin/main", failed)
      const author = { GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.test" }
      const committer = { GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.test" }
      const ran = spawnSync("sh", ["-eu"], {
        cwd: root,
        env: { ...cleanGitEnvironment(), ...author, ...committer },
        encoding: "utf8",
        input: example,
      })
      assert.equal(ran.status, 0, ran.stderr)
      assert.match(shape().note, /^\.changeset\/[a-z0-9-]+\.md$/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("refuses more than one commit, a merge and an older squash", () => {
    const { root, failed, certified, revert, shape, push } = revertFixture()
    try {
      const first = revert()
      commit(root, "another", "--allow-empty")
      assert.throws(() => shape(push(failed)), /not a single squash/)
      // Reverting the revert's own base never reaches the certified ancestor behind the failed one.
      assert.throws(() => shape(push(first)), /path\(s\) differ|single new changeset/)

      // B is a merge commit: there is no single certified parent.
      treeGit(root, "checkout", "--quiet", "--force", "-B", "side", certified)
      write(root, "side.txt", "side\n")
      const side = commit(root, "side")
      const merged = treeGit(
        root,
        ...["-c", "user.name=test", "-c", "user.email=test@example.test"],
        ...["commit-tree", `${failed}^{tree}`, "-p", certified, "-p", side, "-m", "merge"]
      ).trim()
      revert(() => {}, merged)
      assert.throws(() => shape(push(merged)), /does not have a single parent/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("refuses any difference from the certified tree besides one new valid revert note", () => {
    const { root, note, noteText, failed, revert, shape } = revertFixture()
    try {
      const other = '---\n"@portfolio/web": patch\n---\n\nOther.\n'
      const cases: [string, () => void, RegExp][] = [
        ["kept change", () => write(root, "kept.txt", "failed\n"), /2 path\(s\) differ.*kept/],
        ["kept addition", () => write(root, "added.txt", "failed\n"), /2 path\(s\) differ.*added/],
        ["missing file", () => rmSync(join(root, "removed.txt")), /2 path\(s\) differ.*removed/],
        ["mode", () => chmodSync(join(root, "kept.txt"), 0o755), /2 path\(s\) differ.*kept/],
        ["second note", () => write(root, ".changeset/two.md", other), /2 path\(s\) differ/],
        ["no note", () => rmSync(join(root, note)), /0 path\(s\) differ/],
        [
          "documentation instead of a note",
          () => renameSync(join(root, note), join(root, "note.md")),
          /1 path\(s\) differ: note\.md/,
        ],
        [
          "changeset README",
          () => renameSync(join(root, note), join(root, ".changeset/README.md")),
          /1 path\(s\) differ/,
        ],
        [
          "note of the failed squash rewritten",
          () => renameSync(join(root, note), join(root, ".changeset/failed.md")),
          /1 path\(s\) differ/,
        ],
        [
          "certified note rewritten",
          () => renameSync(join(root, note), join(root, ".changeset/consumed.md")),
          /1 path\(s\) differ/,
        ],
        ...["Revert.md", ".revert.md", "revert file.md", "readme.md"].map(
          (name): [string, () => void, RegExp] => [
            `note named ${name}`,
            () => renameSync(join(root, note), join(root, ".changeset", name)),
            /1 path\(s\) differ/,
          ]
        ),
        ["executable note", () => chmodSync(join(root, note), 0o755), /not a regular file/],
        [
          "symbolic link",
          () => {
            rmSync(join(root, note))
            symlinkSync("../kept.txt", join(root, note))
          },
          /not a regular file/,
        ],
      ]
      for (const [name, change, pattern] of cases) {
        revert(change)
        assert.throws(() => shape(), pattern, name)
      }
      const notes: [string, RegExp][] = [
        ["", /not a changeset/],
        [`This reverts commit ${failed}.\n`, /not a changeset/],
        [`---\n---\n\nThis reverts commit ${failed}.\n`, /not a changeset/],
        [noteText(failed, '"@portfolio/web": none'), /not a changeset/],
        [noteText(failed, '"@portfolio/ghost": patch'), /unknown packages: @portfolio\/ghost/],
        [noteText(failed, '"@portfolio/web": patch\n"@portfolio/web": minor'), /twice/],
        [other, /must say exactly once/],
        [noteText(failed.slice(0, 12)), /must say exactly once/],
        [noteText(BASE_SHA), /must say exactly once/],
        [`${noteText(failed)}This reverts commit ${BASE_SHA}.\n`, /must say exactly once/],
        [`${noteText(failed)}This reverts commit ${failed}.\n`, /must say exactly once/],
        [noteText(failed).replace("tree.\n\n", "tree. "), /must say exactly once/],
        [noteText(failed).replaceAll("\n", "\r\n"), /has carriage returns/],
        [noteText(failed).replace("tree.\n", "tree.\r\n"), /has carriage returns/],
        [`${noteText(failed)}\r`, /has carriage returns/],
        [noteText(failed, "'@portfolio/web': patch"), /not a changeset/],
      ]
      for (const [content, pattern] of notes) {
        revert(() => write(root, note, content))
        assert.throws(() => shape(), pattern, content)
      }
      // Whatever this dependency-free reading accepts, the policy with the real parser accepts too.
      for (const entries of ['"@portfolio/web": patch', '"@portfolio/web": major']) {
        const content = noteText(failed, entries)
        revert(() => write(root, note, content))
        assert.equal(shape().note, note)
        assert.equal(
          evaluateChanges({
            files: [
              { path: note, status: "A" },
              { path: "kept.txt", status: "M" },
            ],
            addedChangesets: [parseChangeset(note, content)],
            versionOnlyManifests: [],
            workspacePackages: ["@portfolio/web"],
          }).ok,
          true
        )
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("compares the exact Git trees, with empty subtrees and names byte by byte", () => {
    const { root, note, certified, failed, revert, shape, push } = revertFixture()
    try {
      const restored = revert()
      // The check reads only the objects of Git.
      const state = () => [readFileSync(join(root, ".git/index")), treeGit(root, "status", "-z")]
      const clean = state()
      shape()
      assert.deepEqual(state(), clean)
      const raw = (args: string[], input: Uint8Array = Buffer.alloc(0)): Buffer => {
        const ran = spawnSync("git", args, { cwd: root, env: cleanGitEnvironment(), input })
        assert.equal(ran.status, 0, String(ran.stderr))
        return ran.stdout
      }
      const make = (entries: Buffer): string => raw(["mktree", "-z"], entries).toString().trim()
      const list = (tree: string): Buffer => raw(["ls-tree", "-z", tree])
      const entry = (mode: string, sha: string, name: Buffer | string): Buffer =>
        Buffer.concat([
          Buffer.from(`${mode} ${mode === "040000" ? "tree" : "blob"} ${sha}\t`),
          Buffer.from(name),
          Buffer.alloc(1),
        ])
      const identity = ["-c", "user.name=test", "-c", "user.email=test@example.test"]
      const commitOf = (tree: string, parent?: string): string =>
        raw([
          ...[...identity, "commit-tree", tree, "-m", "tree"],
          ...(parent === undefined ? [] : ["-p", parent]),
        ])
          .toString()
          .trim()
      const reach = (sha: string): void => void raw(["update-ref", "HEAD", sha])
      const treeOf = (spec: string): string => raw(["rev-parse", spec]).toString().trim()

      const empty = make(Buffer.alloc(0))
      const extra = entry("040000", empty, "extra")
      const nested = (folder: string): string => {
        const inner = make(Buffer.concat([list(`${restored}:${folder}`), extra]))
        const old = Buffer.from(treeOf(`${restored}:${folder}`))
        const outer = list(`${restored}^{tree}`)
        const at = outer.indexOf(old)
        assert.ok(at > 0)
        return make(
          Buffer.concat([
            outer.subarray(0, at),
            Buffer.from(inner),
            outer.subarray(at + old.length),
          ])
        )
      }
      const padded = {
        root: make(Buffer.concat([list(`${restored}^{tree}`), extra])),
        changesets: nested(".changeset"),
        apps: nested("apps"),
      }
      for (const [name, tree] of Object.entries(padded)) {
        assert.notEqual(tree, treeOf(`${restored}^{tree}`))
        reach(commitOf(tree, failed))
        assert.throws(() => shape(), /2 path\(s\) differ.*extra/, name)
      }

      // Git lists this old mode as 100644, but the tree object is another one.
      const object = raw(["cat-file", "tree", `${restored}^{tree}`]).toString("latin1")
      const old = Buffer.from(object.replace("100644 kept.txt", "100664 kept.txt"), "latin1")
      const loose = raw(["hash-object", "-t", "tree", "-w", "--stdin", "--literally"], old)
      reach(commitOf(loose.toString().trim(), failed))
      assert.deepEqual(list("HEAD"), list(restored))
      assert.throws(() => shape(), /the tree has to be the one of/)

      // Two names that are not UTF-8 decode to the same text, and only one of them is certified.
      const blob = treeOf(`${certified}:kept.txt`)
      const named = (base: string, byte: number): string =>
        make(
          Buffer.concat([list(base), entry("100644", blob, Buffer.from([0x63, byte, 0x2e, 0x74]))])
        )
      const binary = commitOf(named(`${certified}^{tree}`, 0xe9))
      const broken = commitOf(treeOf(`${failed}^{tree}`), binary)
      const text = raw(["show", `${restored}:${note}`])
        .toString()
        .replace(failed, broken)
      const noteBlob = raw(["hash-object", "-w", "--stdin"], Buffer.from(text)).toString().trim()
      const changesets = make(
        Buffer.concat([list(`${certified}:.changeset`), entry("100644", noteBlob, "revert.md")])
      )
      const outer = list(`${certified}^{tree}`).toString("latin1")
      const base = make(
        Buffer.from(outer.replace(treeOf(`${certified}:.changeset`), changesets), "latin1")
      )
      reach(commitOf(named(base, 0xe9), broken))
      assert.equal(shape(push(broken)).certified.baseSha, binary)
      reach(commitOf(named(base, 0xea), broken))
      assert.throws(() => shape(push(broken)), /3 path\(s\) differ/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("requires two final attempts that failed in the same step and no success", () => {
    const prove = (changes?: Parameters<typeof failureApi>[0]) =>
      provePersistentFailure(REPO, BASE_SHA, failureApi(changes))
    const proven = {
      runId: 20,
      suiteId: 30,
      repositoryId: REPO_ID,
      runs: [runIdentity(failedPush(2), REPO)],
      failures: ["db / Test"],
    }
    assert.deepEqual(prove(), { ...proven, attempts: [1, 2] })
    assert.deepEqual(prove({ attempts: [1, 2, 3].map((attempt) => failedPush(attempt)) }), {
      ...proven,
      attempts: [2, 3],
      runs: [runIdentity(failedPush(3), REPO)],
    })

    const attempts = (...changes: Json[]) => ({
      attempts: changes.map((change, index) => failedPush(index + 1, change)),
    })
    const rejectedAttempts: [string, Json[], RegExp][] = [
      ["single attempt", [{}], /at least two attempts/],
      ["cancelled last", [{}, { conclusion: "cancelled" }], /ended as cancelled/],
      ["cancelled previous", [{ conclusion: "cancelled" }, {}], /completed\/cancelled/],
      ["cancelled first", [{ conclusion: "cancelled" }, {}, {}], /completed\/cancelled/],
      ["timed out", [{ conclusion: "timed_out" }, {}], /completed\/timed_out/],
      ["old success", [{ conclusion: "success" }, {}, {}], /attempt 1 .*completed\/success/],
      ["pending", [{ status: "in_progress", conclusion: null }, {}], /in_progress\/null/],
      ["no conclusion", [{ conclusion: null }, {}], /incomplete or contradictory metadata/],
      ["other suite", [{ check_suite_id: 31 }, {}], /contradict/],
      ["other SHA", [{ head_sha: HEAD_SHA }, {}], /contradict/],
      ["other event", [{ event: "pull_request" }, {}], /contradict/],
      ["other branch", [{ head_branch: "feature" }, {}], /contradict/],
      ["other workflow", [{ path: ".github/workflows/docs.yml" }, {}], /contradict/],
      ["other run", [{ id: 21 }, {}], /contradict/],
      ["repeated attempt", [{ run_attempt: 2 }, {}], /contradict/],
      ["fork", [{ head_repository: { id: 7, full_name: "f/portfolio" } }, {}], /contradict/],
      ["other id", [{ head_repository: { id: 7, full_name: REPO } }, {}], /contradict/],
      ["no repository", [{ repository: null }, {}], /contradict/],
      [
        "repositories without ids",
        [{ repository: { full_name: REPO }, head_repository: { full_name: REPO } }, {}],
        /contradict/,
      ],
      [
        "another repository id",
        [
          { repository: { id: 7, full_name: REPO }, head_repository: { id: 7, full_name: REPO } },
          {},
        ],
        /contradict/,
      ],
      ["no start", [{ run_started_at: undefined }, {}], /no valid start time/],
    ]
    for (const [name, changes, pattern] of rejectedAttempts) {
      assert.throws(() => prove(attempts(...changes)), pattern, name)
    }

    const last = failedPush(2)
    const rejectedRuns: [string, unknown, RegExp][] = [
      ["no run (expired)", listOf("workflow_runs", []), /no workflow_runs to prove/],
      ["malformed", null, /malformed/],
      ["malformed run", listOf("workflow_runs", [null]), /malformed/],
      ["second page", { total_count: 101, workflow_runs: [last] }, /incomplete/],
      ["no total", { workflow_runs: [last] }, /incomplete/],
      [
        "pending",
        listOf("workflow_runs", [{ ...last, status: "queued", conclusion: null }]),
        /still pending/,
      ],
      [
        "success",
        listOf("workflow_runs", [{ ...last, conclusion: "success" }]),
        /ended as success/,
      ],
      [
        "no push",
        listOf("workflow_runs", [{ ...last, event: "workflow_dispatch" }]),
        /one Product CI push/,
      ],
      [
        "two pushes",
        listOf("workflow_runs", [last, { ...last, id: 21, run_number: 21 }]),
        /one Product CI push/,
      ],
      [
        "unexpected event",
        listOf("workflow_runs", [last, { ...last, id: 21, run_number: 21, event: "schedule" }]),
        /run 21 of .* has the unexpected event schedule/,
      ],
      [
        "unknown event",
        listOf("workflow_runs", [last, { ...last, id: 21, run_number: 21, event: undefined }]),
        /incomplete or contradictory metadata/,
      ],
      [
        "dispatch that passed",
        listOf("workflow_runs", [
          last,
          { ...last, id: 21, run_number: 21, event: "workflow_dispatch", conclusion: "success" },
        ]),
        /run 21 of .* ended as success/,
      ],
      [
        "repeated id",
        listOf("workflow_runs", [last, { ...last, event: "pull_request" }]),
        /run 20 is listed more than once/,
      ],
      [
        "other SHA",
        listOf("workflow_runs", [{ ...last, head_sha: HEAD_SHA }]),
        /not a Product CI run/,
      ],
      [
        "no attempt",
        listOf("workflow_runs", [{ ...last, run_attempt: undefined }]),
        /incomplete or contradictory metadata/,
      ],
    ]
    rejectedRuns.push([
      "no suite",
      listOf("workflow_runs", [{ ...last, check_suite_id: null }]),
      /incomplete or contradictory metadata/,
    ])
    for (const [name, runs, pattern] of rejectedRuns) {
      assert.throws(() => prove({ runs }), pattern, name)
    }

    // A pull request with the failed commit as its head proves nothing about the push on main.
    const side = {
      ...run({ id: 21, event: "pull_request", head_branch: "side" }),
      run_attempt: 1,
    }
    const beside = (changes: Json = {}) =>
      prove({ runs: listOf("workflow_runs", [{ ...side, ...changes }, last]) })
    for (const changes of [
      {},
      { conclusion: "failure" },
      { status: "in_progress", conclusion: null },
    ]) {
      assert.deepEqual(beside(changes), {
        ...proven,
        attempts: [1, 2],
        runs: [runIdentity({ ...side, ...changes }, REPO), ...proven.runs],
      })
    }
    const fork = beside({ head_repository: { id: 7, full_name: "fork/portfolio" } })
    assert.equal(fork.runs[0]?.headRepositoryId, 7)
    for (const changes of [
      { id: undefined },
      { repository: null },
      { repository: { full_name: REPO } },
      { repository: { id: 7, full_name: REPO } },
      { repository: { id: 7, full_name: REPO }, head_repository: { id: 7, full_name: REPO } },
      { repository: { id: 7, full_name: "fork/portfolio" } },
      { head_repository: null },
      { head_repository: { full_name: REPO } },
      { head_repository: { id: 7 } },
      { head_branch: undefined },
    ]) {
      assert.throws(
        () => beside(changes),
        /incomplete or contradictory metadata|belong to different repositories/
      )
    }
    // A list and attempts that agree with each other still have to describe a push on main itself.
    for (const [name, change] of notMainPush) {
      assert.throws(
        () => prove({ attempts: [failedPush(1, change), failedPush(2, change)] }),
        /run 20 is not a push on main of alfredo-petri\/portfolio/,
        name
      )
    }

    // The list and the last attempt describe the same run.
    for (const change of [{ conclusion: "success" }, { check_suite_id: 31 }, { run_attempt: 3 }]) {
      const listed = listOf("workflow_runs", [{ ...last, ...change }])
      assert.throws(() => prove({ runs: listed }), /ended as success|contradict/)
    }
    assert.throws(
      () => prove({ runs: listOf("workflow_runs", [side]) }),
      /expected one Product CI push run/
    )

    const jobs = (first: Json[], second: Json[]) => ({
      jobs: [listOf("jobs", first), listOf("jobs", second)],
    })
    const rejectedJobs: [string, { jobs: unknown[] }, RegExp][] = [
      // The final job alone also fails without an inventory or without the API.
      [
        "final job only",
        jobs([failedJob(1, { name: "ci" })], [failedJob(2, { name: "ci" })]),
        /share no failed step/,
      ],
      ["another job", jobs([failedJob(1)], [failedJob(2, { name: "nginx" })]), /share no failed/],
      [
        "another step",
        jobs([failedJob(1)], [failedJob(2, { steps: [jobStep(2, { name: "Install" })] })]),
        /share no failed step/,
      ],
      ["lost runner", jobs([failedJob(1)], [failedJob(2, { steps: [] })]), /share no failed/],
      [
        "cancelled job",
        jobs([failedJob(1)], [failedJob(2, { conclusion: "cancelled" })]),
        /share no failed step/,
      ],
      // GitHub lists a job that did not run again with the new attempt and its old start.
      [
        "kept job",
        jobs([failedJob(1)], [failedJob(2, { started_at: startOf(1) })]),
        /share no failed step/,
      ],
      ["no start", jobs([failedJob(1)], [failedJob(2, { started_at: null })]), /valid start time/],
      ["other attempt", jobs([failedJob(1)], [failedJob(1)]), /invalid metadata/],
      ["other SHA", jobs([failedJob(1)], [failedJob(2, { head_sha: HEAD_SHA })]), /invalid meta/],
      ["other run", jobs([failedJob(1)], [failedJob(2, { run_id: 21 })]), /invalid metadata/],
      ["pending job", jobs([failedJob(1)], [failedJob(2, { status: "queued" })]), /invalid meta/],
      ["no job", jobs([failedJob(1)], []), /no jobs to prove/],
      [
        "second page",
        { jobs: [listOf("jobs", [failedJob(1)]), { total_count: 2, jobs: [failedJob(2)] }] },
        /jobs metadata is incomplete/,
      ],
    ]
    const steps = (...changes: Json[]) =>
      jobs([failedJob(1)], [failedJob(2, { steps: changes.map((change) => jobStep(2, change)) })])
    const single = (attempt: number, job: string, step: string): Json =>
      failedJob(attempt, { name: job, steps: [jobStep(attempt, { name: step })] })
    rejectedJobs.push(
      ["queued step", steps({ status: "queued" }), /has invalid steps/],
      ["step without status", steps({ status: undefined }), /has invalid steps/],
      ["step without conclusion", steps({ conclusion: null }), /has invalid steps/],
      ["pending sibling", steps({}, { number: 3, status: "in_progress" }), /has invalid steps/],
      ["step without name", steps({ name: "" }), /has invalid steps/],
      ["step without number", steps({ number: undefined }), /has invalid steps/],
      ["repeated number", steps({}, { name: "Other" }), /has invalid steps/],
      ["step without start", steps({ started_at: null }), /no valid start time/],
      ["step without end", steps({ completed_at: null }), /no valid end time/],
      ["step of an earlier attempt", steps({ started_at: startOf(1) }), /contradictory times/],
      ["step that ends first", steps({ completed_at: startOf(1) }), /contradictory times/],
      ["other position", steps({ number: 4 }), /share no failed step/],
      ["no steps", jobs([failedJob(1)], [failedJob(2, { steps: undefined })]), /invalid steps/],
      [
        "job that ends first",
        jobs([failedJob(1)], [failedJob(2, { completed_at: startOf(1) })]),
        /contradictory times/,
      ],
      ["job without conclusion", jobs([failedJob(1)], [failedJob(2, { conclusion: null })]), /inv/],
      ["repeated job", jobs([failedJob(1)], [failedJob(2), failedJob(2)]), /is repeated/],
      // Joined names are equal, but the jobs and the steps are not.
      [
        "colliding names",
        jobs([single(1, "a / b", "c")], [single(2, "a", "b / c")]),
        /share no failed step/,
      ]
    )
    // Every step of a job that proves the failure tells when it ran, inside its job; the clock of
    // GitHub has whole seconds, so a step may start and end in the same one, also at either edge.
    const at = (seconds: number): string => `2026-01-01T02:00:${String(seconds).padStart(2, "0")}Z`
    const timed = (job: [number, number], ...own: Json[]) =>
      jobs(
        [failedJob(1)],
        [
          failedJob(2, {
            started_at: at(job[0]),
            completed_at: at(job[1]),
            steps: own.map((change, index) =>
              jobStep(2, {
                name: `Step ${index}`,
                number: index + 10,
                conclusion: "success",
                ...change,
              })
            ),
          }),
        ]
      )
    const red = { name: "Test", number: 2, conclusion: "failure" }
    const lasting = (from: number, to: number): Json => ({
      started_at: at(from),
      completed_at: at(to),
    })
    const inside = { ...red, ...lasting(10, 20) }
    for (const own of [
      [inside],
      [lasting(5, 5), inside, { ...lasting(20, 20), conclusion: "skipped" }, lasting(30, 30)],
      [lasting(5, 30), { ...red, ...lasting(5, 30) }],
      [lasting(5, 5), { ...red, ...lasting(30, 30) }],
    ]) {
      assert.deepEqual(prove(timed([5, 30], ...own)).failures, ["db / Test"])
    }
    assert.deepEqual(prove(timed([0, 0], { ...red, ...lasting(0, 0) })).failures, ["db / Test"])
    for (const [name, change, pattern] of [
      ["starts before its job", lasting(4, 10), /contradictory times/],
      ["ends after its job", lasting(10, 31), /contradictory times/],
      ["runs before its job", lasting(1, 2), /contradictory times/],
      ["runs after its job", lasting(40, 41), /contradictory times/],
      ["ends before it starts", lasting(12, 11), /contradictory times/],
      ["has no start", { ...lasting(10, 11), started_at: null }, /no valid start time/],
      ["has no end", { ...lasting(10, 11), completed_at: undefined }, /no valid end time/],
      ["has an invalid start", { ...lasting(10, 11), started_at: "soon" }, /no valid start time/],
      ["has an invalid end", { ...lasting(10, 11), completed_at: 11 }, /no valid end time/],
    ] as [string, Json, RegExp][]) {
      rejectedJobs.push([`failed step ${name}`, timed([5, 30], { ...red, ...change }), pattern])
      for (const conclusion of ["success", "skipped", "cancelled", "failure"]) {
        rejectedJobs.push(
          [
            `${conclusion} step before it ${name}`,
            timed([5, 30], { ...change, conclusion }, inside),
            pattern,
          ],
          [
            `${conclusion} step after it ${name}`,
            timed([5, 30], inside, { ...change, conclusion }),
            pattern,
          ]
        )
      }
    }
    for (const [name, changes, pattern] of rejectedJobs) {
      assert.throws(() => prove(changes), pattern, name)
    }
    const workflow = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")
    assert.match(
      workflow,
      /\n {2}ci:\n {4}if: always\(\)\n {4}needs: \[plan, static, test, db, images, test-image\]\n/
    )
  })

  it("requires one pull request squashed by GitHub in a single push from the certified parent", () => {
    const revert = {
      failed: BASE_SHA,
      failedTree: BASE_TREE,
      certified: { baseSha: PARENT_SHA, baseTree: HEAD_TREE, repository: REPO },
      head: { commit: "6".repeat(40), tree: "7".repeat(40) },
      note: ".changeset/revert.md",
    }
    const prove = (changes: Parameters<typeof squashApi>[1] = {}) =>
      proveSquash(revert, { suiteId: 30, repositoryId: REPO_ID }, squashApi(revert, changes))
    assert.deepEqual(prove(), { pull: 1 })
    // Pull requests that only have the failed commit as their head did not introduce it.
    const origin = (number: number): Json => ({
      number,
      merge_commit_sha: BASE_SHA,
      base: { ref: "main" },
    })
    const side = { number: 3, merge_commit_sha: HEAD_SHA, base: { ref: "next" } }
    const unmerged = { number: 4, merge_commit_sha: null, base: { ref: "main" } }
    const forwarded = { number: 5, merge_commit_sha: BASE_SHA, base: { ref: "next" } }
    assert.deepEqual(prove({ pulls: [side, unmerged, origin(1), forwarded] }), { pull: 1 })

    const inner = { tree: { sha: BASE_TREE }, verification: { verified: true, reason: "valid" } }
    const unsigned = { ...inner, verification: { verified: false, reason: "unsigned" } }
    const human = { login: "someone", id: 7 }
    const cases: [string, Parameters<typeof squashApi>[1], RegExp][] = [
      ["two commits in the push", { suite: { before: HEAD_SHA } }, /did not record one push/],
      ["other end of the push", { suite: { after: HEAD_SHA } }, /did not record one push/],
      ["no push record", { suite: { before: undefined } }, /did not record one push/],
      ["other suite", { suite: { id: 31 } }, /is not the failed Product CI push/],
      ["other application", { suite: { app: { slug: "vercel" } } }, /is not the failed Product/],
      ["other branch", { suite: { head_branch: "feature" } }, /is not the failed Product CI/],
      ["other suite SHA", { suite: { head_sha: HEAD_SHA } }, /is not the failed Product CI/],
      ["suite that passed", { suite: { conclusion: "success" } }, /is not the failed Product/],
      ["pending suite", { suite: { status: "queued" } }, /is not the failed Product CI/],
      ["suite of a fork", { suite: { repository: { id: 7, full_name: "f/p" } } }, /is not the fa/],
      [
        "suite of another repository id",
        { suite: { repository: { id: 7, full_name: REPO } } },
        /is not the failed Product CI/,
      ],
      ["other commit", { commit: { sha: HEAD_SHA } }, /does not describe/],
      ["other parent", { commit: { parents: [{ sha: HEAD_SHA }] } }, /does not describe/],
      [
        "merge commit",
        { commit: { parents: [{ sha: PARENT_SHA }, { sha: HEAD_SHA }] } },
        /does not describe/,
      ],
      ["no parents", { commit: { parents: undefined } }, /does not describe/],
      [
        "other tree",
        { commit: { commit: { ...inner, tree: { sha: HEAD_TREE } } } },
        /does not describe/,
      ],
      // A rebase of a single commit has the same parent, tree, push and pull request as a squash.
      [
        "rebase of one commit",
        { commit: { committer: human, commit: unsigned } },
        /not a squash signed by GitHub/,
      ],
      [
        "web-flow name without a signature",
        { commit: { commit: unsigned } },
        /not a squash signed/,
      ],
      ["signature of a person", { commit: { committer: human } }, /not a squash signed/],
      [
        "same login, other account",
        { commit: { committer: { login: "web-flow", id: 7 } } },
        /not a squash signed by GitHub/,
      ],
      [
        "same account, other login",
        { commit: { committer: { login: "someone", id: 19864447 } } },
        /not a squash signed by GitHub/,
      ],
      [
        "signature not valid",
        {
          commit: { commit: { ...inner, verification: { verified: true, reason: "expired_key" } } },
        },
        /not a squash signed by GitHub/,
      ],
      // The web editor signs a direct commit too, but no pull request introduced it.
      ["direct commit", { pulls: [] }, /expected one pull request/],
      ["two pull requests", { pulls: [origin(1), origin(2)] }, /expected one pull/],
      ["only a side pull request", { pulls: [side] }, /expected one pull/],
      ["unidentified pull request", { pulls: [origin(1), { number: 2 }] }, /malformed/],
      [
        "pull request without merge commit",
        { pulls: [origin(1), { ...origin(2), merge_commit_sha: undefined }] },
        /malformed/,
      ],
      ["pull request without number", { pulls: [{ ...origin(1), number: null }] }, /malformed/],
      [
        "pull request without base",
        { pulls: [origin(1), { ...origin(2), base: null }] },
        /malformed/,
      ],
      ["full page", { pulls: [origin(1), ...Array<Json>(99).fill(side)] }, /malformed/],
      ["malformed pull requests", { pulls: { message: "Not Found" } }, /malformed/],
      ["other number", { pull: { number: 2 } }, /was not merged into main/],
      ["open pull request", { pull: { merged: false } }, /was not merged into main/],
      ["other merge", { pull: { merge_commit_sha: HEAD_SHA } }, /was not merged into main/],
      [
        "other base",
        { pull: { base: { ref: "next", repo: { id: REPO_ID, full_name: REPO } } } },
        /was not merged into main/,
      ],
      [
        "base of a fork",
        { pull: { base: { ref: "main", repo: { id: 7, full_name: "f/p" } } } },
        /was not merged into main/,
      ],
      [
        "base of another repository id",
        { pull: { base: { ref: "main", repo: { id: 7, full_name: REPO } } } },
        /was not merged into main/,
      ],
      ["indirect merge", { pull: { head: { sha: BASE_SHA } } }, /merged indirectly/],
      ["no head", { pull: { head: null } }, /merged indirectly/],
      ["other head", { proposed: { sha: HEAD_SHA } }, /does not have the tree of the head/],
      [
        "head of another tree",
        { proposed: { commit: { tree: { sha: HEAD_TREE } } } },
        /does not have the tree of the head/,
      ],
    ]
    for (const [name, changes, pattern] of cases) {
      assert.throws(() => prove(changes), pattern, name)
    }
  })

  it("certifies only the direct parent and never the failed squash", () => {
    const { root, certified, failed, revert, push } = revertFixture()
    try {
      const head = revert()
      const env = push()
      const tree = treeGit(root, "rev-parse", `${certified}^{tree}`).trim()
      const inventory = candidate(certified, tree)
      const requested: unknown[] = []
      const ofFailed = (raw: unknown): unknown =>
        JSON.parse(JSON.stringify(raw).replaceAll(BASE_SHA, failed))
      const proof = failureApi()
      const owned = {
        ...artifact().workflow_run,
        id: 18,
        head_sha: certified,
        head_branch: "main",
      }
      const approved = run({ id: 18, event: "push", head_branch: "main", head_sha: certified })
      const push18 = { ...approved, run_attempt: 1 }
      const red = ofFailed(failedPush(2)) as WorkflowRun
      const api = (changes: Partial<RevertApi> = {}): RevertApi => ({
        artifacts: () => [artifact({ workflow_run: owned })],
        runs: (repository, sha) => {
          requested.push(sha)
          return sha === certified
            ? listOf("workflow_runs", [push18])
            : ofFailed(proof.runs(repository, sha))
        },
        attempt: (...args) => ofFailed(proof.attempt(...args)),
        jobs: (...args) => ofFailed(proof.jobs(...args)),
        ...squashApi({
          failed,
          failedTree: treeGit(root, "rev-parse", `${failed}^{tree}`).trim(),
          certified: { baseSha: certified, baseTree: tree, repository: REPO },
        }),
        run: (_repository, id) => (id === 20 ? red : approved),
        download: () => inventory,
        tip: () => assert.fail("a push asked for the tip of main"),
        ...changes,
      })
      // As the gate does: the last proofs run after everything else.
      const confirmed = (own: ReturnType<typeof certifiedRevert>) => {
        own.confirm()
        return own
      }
      const certify = (changes?: Partial<RevertApi>, base = resolveBaseRef(root, env)) =>
        confirmed(certifiedRevert(base, { root, env, api: api(changes) }))
      const result = certify()
      assert.equal(result.revert.head.commit, head)
      assert.deepEqual(result.inventory, inventory)
      assert.equal(result.pull, 1)
      assert.deepEqual(requested, [failed, certified, certified, failed])

      const unavailable = (): never => {
        throw new Error("unavailable")
      }
      for (const name of [
        ...(["artifacts", "runs", "attempt", "jobs", "suite", "commit"] as const),
        ...(["pulls", "pull", "run", "download"] as const),
      ]) {
        assert.throws(() => certify({ [name]: unavailable }), /unavailable/, name)
      }

      // Any inventory of the failed SHA, even expired, shows that it passed once.
      const stored = (...items: Json[]) => ({
        artifacts: () => items.map((item) => ({ ...artifact({ workflow_run: owned }), ...item })),
      })
      const anonymous = { full_name: REPO }
      const other = { id: 7, full_name: REPO }
      const artifacts: [string, Partial<RevertApi>, RegExp][] = [
        [
          "inventory of the failed squash",
          stored(
            {},
            { id: 11, expired: true, workflow_run: { ...owned, id: 20, head_sha: failed } }
          ),
          /inventory of .* that does not come from a side pull request/,
        ],
        ["none", stored(), /no test-inventory of the push run 18/],
        ["expired", stored({ expired: true }), /artifact expired/],
        ["unknown expiration", stored({ expired: undefined }), /incomplete metadata/],
        ["textual expiration", stored({ expired: "false" }), /incomplete metadata/],
        ["no id", stored({ id: undefined }), /incomplete metadata/],
        ["other name", stored({ name: "test-report" }), /incomplete metadata/],
        ["no run", stored({ workflow_run: undefined }), /incomplete metadata/],
        // It could belong to the failed squash, so it is not skipped.
        ["unknown run", stored({}, { workflow_run: null }), /incomplete metadata/],
        [
          "no repository",
          stored({ workflow_run: { ...owned, repository_id: undefined } }),
          /incomplete metadata/,
        ],
        [
          "no head repository",
          stored({ workflow_run: { ...owned, head_repository_id: undefined } }),
          /incomplete metadata/,
        ],
        [
          "other repository",
          stored({ workflow_run: { ...owned, repository_id: 7, head_repository_id: 7 } }),
          /artifact 10 of run 18 contradicts the runs of/,
        ],
        ["invalid content", { download: () => null }, /Invalid test-inventory/],
      ]
      const runs: [string, Json][] = [
        ["no repository ids", { repository: anonymous, head_repository: anonymous }],
        ["no repository id", { repository: anonymous }],
        ["no head repository", { head_repository: undefined }],
        ["other ids", { repository: other, head_repository: other }],
        ["fork", { head_repository: { id: 7, full_name: "f/p" } }],
        ["other run", { id: 21 }],
        ["other attempt", { run_attempt: 2 }],
        ["other suite", { check_suite_id: 31 }],
        ["other event", { event: "pull_request" }],
        ["other branch", { head_branch: "side" }],
        ["failure", { conclusion: "failure" }],
        ["pending", { status: "in_progress", conclusion: null }],
        ["other SHA", { head_sha: HEAD_SHA }],
      ]
      for (const [name, changes] of runs) {
        artifacts.push([
          `run: ${name}`,
          { run: () => ({ ...approved, ...changes }) },
          /run (?:18|21) (?:contradicts its own listing|has incomplete or contradictory metadata)/,
        ])
      }
      for (const [name, changes, pattern] of artifacts) {
        assert.throws(() => certify(changes), pattern, name)
      }

      // The green inventory of a pull request whose head is the failed commit changes nothing, but it
      // has to be identified beyond doubt.
      const sideRun = {
        ...run({ id: 21, event: "pull_request", head_branch: "side", head_sha: failed }),
        run_attempt: 1,
      }
      const sideOwned = { ...owned, id: 21, head_sha: failed, head_branch: "side" }
      const beside = (
        runChange: Json = {},
        artifactChange: Json = {},
        detail: Json = {}
      ): Partial<RevertApi> => ({
        ...stored({}, { id: 11, workflow_run: { ...sideOwned, ...artifactChange } }),
        runs: (_repository, sha) =>
          sha === certified
            ? listOf("workflow_runs", [push18])
            : listOf("workflow_runs", [{ ...sideRun, ...runChange }, red]),
        run: (_repository, id) =>
          id === 21 ? { ...sideRun, ...detail } : id === 20 ? red : approved,
      })
      assert.deepEqual(certify(beside()).inventory, inventory)
      for (const [name, changes] of [
        ["dispatch", beside({ event: "workflow_dispatch", conclusion: "failure" })],
        ["push", beside({}, { id: 20, head_branch: "main" })],
      ] as const) {
        assert.throws(
          () => certify(changes),
          /inventory of .* that does not come from a side pull request/,
          name
        )
      }

      for (const [name, change] of notMainPush) {
        const coherent = failureApi({ attempts: [failedPush(1, change), failedPush(2, change)] })
        assert.throws(
          () =>
            certify({
              runs: (repository, sha) =>
                sha === certified
                  ? listOf("workflow_runs", [push18])
                  : ofFailed(coherent.runs(repository, sha)),
              attempt: (...args) => ofFailed(coherent.attempt(...args)),
            }),
          /is not a push on main/,
          name
        )
      }

      // The list says pull request; the detail of the same run has to say so too.
      for (const detail of [
        { event: "workflow_dispatch", head_branch: "main" },
        { event: "push", head_branch: "main" },
        { id: 22 },
        { conclusion: "failure" },
        { run_attempt: 2 },
        { check_suite_id: 31 },
        { head_branch: "other" },
        { head_sha: HEAD_SHA },
        { head_repository: { id: 7, full_name: "f/p" } },
        { head_repository: undefined },
      ]) {
        assert.throws(() => certify(beside({}, {}, detail)), /run (?:21|22) .*contradict/)
      }
      // One more request for the detail, and only for a run that published an inventory of the failed squash.
      const details: number[] = []
      const twice = stored(
        {},
        { id: 11, workflow_run: sideOwned },
        { id: 12, workflow_run: sideOwned }
      )
      const counting: RevertApi["run"] = (_repository, id) => {
        details.push(id)
        return id === 21 ? sideRun : id === 20 ? red : approved
      }
      certify({ ...beside(), ...twice, run: counting })
      certify({ run: counting })
      assert.deepEqual(details, [21, 18, 18, 20, 18, 18, 20])

      // The parent needs its own approval: nothing else on main stands in for it.
      const approvals: [string, unknown, RegExp][] = [
        ["no runs", listOf("workflow_runs", []), /no workflow_runs/],
        ["second page", { total_count: 2, workflow_runs: [push18] }, /incomplete/],
        [
          "a later push without an inventory of its own",
          listOf("workflow_runs", [push18, { ...push18, id: 21, run_number: 21 }]),
          /no test-inventory of the push run 21/,
        ],
        [
          "a push event of another branch beside it",
          listOf("workflow_runs", [
            push18,
            { ...push18, id: 17, run_number: 17, head_branch: "x" },
          ]),
          /has a push run that is not on main/,
        ],
        [
          "one run twice",
          listOf("workflow_runs", [push18, { ...push18, conclusion: "failure" }]),
          /run 18 is listed more than once/,
        ],
        ...(
          [
            ["failure", { conclusion: "failure" }],
            ["pending", { status: "in_progress", conclusion: null }],
            ["contradictory status", { status: "in_progress" }],
            ["dispatch", { event: "workflow_dispatch" }],
            ["other branch", { head_branch: "feature" }],
            ["other SHA", { head_sha: HEAD_SHA }],
            ["other workflow", { path: ".github/workflows/docs.yml" }],
            ["no id", { id: undefined }],
            ["no attempt", { run_attempt: undefined }],
            ["no repository ids", { repository: anonymous, head_repository: anonymous }],
            ["no repository id", { repository: anonymous }],
            ["no head repository id", { head_repository: anonymous }],
            ["other ids", { repository: other, head_repository: other }],
            ["fork", { head_repository: { id: 7, full_name: "f/p" } }],
          ] as [string, Json][]
        ).map(([name, changes]): [string, unknown, RegExp] => [
          name,
          listOf("workflow_runs", [{ ...push18, ...changes }]),
          /has no Product CI push run|not on main|is not a completed successful|contradictory|is not a Product CI/,
        ]),
      ]
      for (const [name, raw, pattern] of approvals) {
        const own: RevertApi["runs"] = (repository, sha) =>
          sha === certified ? raw : ofFailed(proof.runs(repository, sha))
        assert.throws(() => certify({ runs: own }), pattern, name)
      }
      // The latest attempt decides for the parent too, although the inventory of its earlier green
      // attempt remains, and one success of the failed squash is enough to refuse.
      const parentRerun = (changes: Json): Partial<RevertApi> => {
        const latest = { ...approved, run_attempt: 2, ...changes } as WorkflowRun
        return {
          runs: (repository, sha) =>
            sha === certified
              ? listOf("workflow_runs", [latest])
              : ofFailed(proof.runs(repository, sha)),
          run: (_repository, id) => (id === 20 ? red : latest),
        }
      }
      for (const changes of [
        { conclusion: "failure" },
        { conclusion: "cancelled" },
        { status: "in_progress", conclusion: null },
      ]) {
        assert.throws(() => certify(parentRerun(changes)), /is not a completed successful/)
      }
      assert.deepEqual(certify(parentRerun({ run_attempt: 3 })).inventory, inventory)
      const passedOnce = failureApi({
        attempts: [failedPush(1, { conclusion: "success" }), failedPush(2), failedPush(3)],
      })
      assert.throws(
        () =>
          certify({
            runs: (repository, sha) =>
              sha === certified
                ? listOf("workflow_runs", [push18])
                : ofFailed(passedOnce.runs(repository, sha)),
            attempt: (...args) => ofFailed(passedOnce.attempt(...args)),
          }),
        /attempt 1 .*completed\/success/
      )
      // main may have returned to the parent in another push. Only its latest event certifies it, with
      // its last attempt green and with the inventory that this very event published.
      const latest = { ...approved, id: 19, run_number: 19 } as WorkflowRun
      const lateral = run({ id: 17, head_sha: certified, event: "workflow_dispatch" })
      const ofRun = (id: number, artifactId: number, changes: Json = {}): Json => ({
        id: artifactId,
        workflow_run: { ...owned, id },
        ...changes,
      })
      const twicePushed = (
        [first, second]: [WorkflowRun, WorkflowRun],
        items: Json[],
        detail: Json = {}
      ): Partial<RevertApi>[] =>
        [
          [first, second, lateral],
          [lateral, second, first],
        ].map((listed) => ({
          ...stored(...items),
          run: (_repository, id) =>
            id === 20
              ? red
              : ({ ...(id === second.id ? second : first), ...detail } as WorkflowRun),
          runs: (_repository, sha) =>
            sha === certified ? listOf("workflow_runs", listed) : listOf("workflow_runs", [red]),
          // Only the inventory of the latest event is read.
          download: (_repository, { id }) => (id === 19 ? inventory : null),
        }))
      const all = [ofRun(18, 10), ofRun(19, 19), ofRun(17, 11)]
      const notGreen: Json[] = [
        { conclusion: "failure" },
        { conclusion: "cancelled" },
        { status: "in_progress", conclusion: null },
      ]
      for (const old of [{}, ...notGreen, { run_attempt: 7 }]) {
        const pair: [WorkflowRun, WorkflowRun] = [{ ...approved, ...old } as WorkflowRun, latest]
        for (const changes of twicePushed(pair, all)) {
          assert.deepEqual(certify(changes).inventory, inventory, JSON.stringify(old))
        }
        for (const changes of twicePushed(pair, [ofRun(18, 10), ofRun(17, 11)])) {
          assert.throws(() => certify(changes), /no test-inventory of the push run 19/)
        }
        for (const changes of twicePushed(pair, [
          ...all.slice(0, 1),
          ofRun(19, 19, { expired: true }),
        ])) {
          assert.throws(() => certify(changes), /artifact expired/)
        }
        for (const change of [{ run_attempt: 2 }, { conclusion: "failure" }, { run_number: 30 }]) {
          for (const changes of twicePushed(pair, all, change)) {
            assert.throws(() => certify(changes), /run 19 contradicts its own listing/)
          }
        }
      }
      for (const change of notGreen) {
        const pair: [WorkflowRun, WorkflowRun] = [approved, { ...latest, ...change } as WorkflowRun]
        for (const changes of twicePushed(pair, all)) {
          assert.throws(
            () => certify(changes),
            /latest push run 19 .* is not a completed successful/
          )
        }
      }
      for (const changes of twicePushed([approved, { ...latest, run_number: 18 }], all)) {
        assert.throws(() => certify(changes), /have the same run number 18/)
      }

      // Only what the green push of the parent published itself certifies it. The inventory of a pull
      // request or of a recovery neither stands in for it nor is compared with it.
      for (const [name, event] of [
        ["dispatch", { event: "workflow_dispatch" }],
        ["pull request", { event: "pull_request", head_branch: "side" }],
      ] as const) {
        const other = run({ id: 22, head_sha: certified, ...event })
        const lateral = {
          id: 11,
          workflow_run: { ...owned, id: 22, head_branch: other.head_branch },
        }
        const withOther = (...items: Json[]): Partial<RevertApi> => ({
          ...stored(...items),
          run: (_repository, id) => (id === 22 ? other : id === 20 ? red : approved),
          runs: (repository, sha) =>
            sha === certified
              ? listOf("workflow_runs", [push18, other])
              : ofFailed(proof.runs(repository, sha)),
          download: (_repository, { id }) => (id === 11 ? null : inventory),
        })
        assert.throws(
          () => certify(withOther(lateral)),
          /no test-inventory of the push run 18/,
          name
        )
        assert.throws(
          () => certify(withOther({ expired: true }, lateral)),
          /artifact expired/,
          name
        )
        assert.deepEqual(certify(withOther(lateral, {})).inventory, inventory, name)
      }

      // An artifact belongs to a commit by its run or by its SHA, and both have to say the same: one
      // that names the failed push with another SHA is not a foreign one.
      const foreign = { id: 12, workflow_run: { ...owned, id: 99, head_sha: HEAD_SHA } }
      const ofParent = run({ id: 17, event: "workflow_dispatch", head_sha: certified })
      const redDispatch = { ...red, id: 23, run_number: 23, event: "workflow_dispatch" }
      const among = (...items: Json[]): Partial<RevertApi> => ({
        ...beside(),
        ...stored({}, foreign, ...items),
        runs: (_repository, sha) =>
          sha === certified
            ? listOf("workflow_runs", [push18, ofParent])
            : listOf("workflow_runs", [sideRun, red, redDispatch]),
      })
      const claims = (workflowRun: Json, changes: Json = {}): Json => ({
        id: 11,
        workflow_run: { ...owned, ...workflowRun },
        ...changes,
      })
      const accepted: [string, Partial<RevertApi>][] = [
        ["foreign", among()],
        [
          "foreign without branch",
          among({
            ...foreign,
            id: 13,
            workflow_run: artifact({
              workflow_run: { ...artifact().workflow_run, id: 98, head_sha: HEAD_SHA },
            }).workflow_run,
          }),
        ],
        ["side pull request", among(claims(sideOwned))],
        ["dispatch of the parent", among(claims({ id: 17 }))],
      ]
      const contradiction = /artifact 1[01] of run \d+ contradicts the runs of/
      const contradictions: [string, Partial<RevertApi>, RegExp][] = [
        ["failed push, other SHA", among(claims({ id: 20, head_sha: HEAD_SHA })), contradiction],
        ["failed push, SHA of the parent", among(claims({ id: 20 })), contradiction],
        [
          "failed push, other SHA, expired",
          among(claims({ id: 20, head_sha: HEAD_SHA }, { expired: true })),
          contradiction,
        ],
        [
          "failed dispatch, other SHA",
          among(claims({ id: 23, head_sha: HEAD_SHA })),
          contradiction,
        ],
        ["unknown run, failed SHA", among(claims({ id: 99, head_sha: failed })), contradiction],
        ["parent push, failed SHA", among(claims({ head_sha: failed })), contradiction],
        ...(
          [
            ["other SHA", { head_sha: HEAD_SHA }],
            ["other branch", { head_branch: "main" }],
            ["no branch", { head_branch: undefined }],
            ["other repository", { repository_id: 7 }],
            ["other head repository", { head_repository_id: 7 }],
          ] as [string, Json][]
        ).map(([name, change]): [string, Partial<RevertApi>, RegExp] => [
          `side pull request, ${name}`,
          among(claims({ ...sideOwned, ...change })),
          contradiction,
        ]),
        ["parent push, other SHA", among(claims({ head_sha: HEAD_SHA })), contradiction],
        ["parent push, other branch", among(claims({ head_branch: "side" })), contradiction],
        ["parent push, no branch", among(claims({ head_branch: undefined })), contradiction],
        [
          "parent dispatch, other SHA",
          among(claims({ id: 17, head_sha: HEAD_SHA })),
          contradiction,
        ],
        ["unknown run, parent SHA", among(claims({ id: 99 })), contradiction],
        ["same artifact twice", among({}), /artifact 10 is listed more than once/],
        ["foreign artifact twice", among(foreign), /artifact 12 is listed more than once/],
      ]

      // GitHub cannot be read all at once: these change after the inventory of the parent was read.
      const steps: string[] = []
      const during = (change: {
        detail?: Json
        listed?: Json
        added?: Json[]
        parent?: { detail?: Json; listed?: Json; added?: Json[] }
        fails?: "run" | "runs" | "parent run" | "parent runs"
      }): Partial<RevertApi> => {
        let late = false
        const now = (own: Json | undefined) => ({ ...red, ...(late ? own : {}) })
        const parent = (own: Json | undefined) => ({ ...approved, ...(late ? own : {}) })
        const step = (name: "run" | "runs" | "parent run" | "parent runs"): void => {
          if (!late) return
          steps.push(name)
          if (change.fails === name) throw new Error("unavailable")
        }
        return {
          // The first request of each certification.
          artifacts: () => {
            late = false
            return [artifact({ workflow_run: owned })]
          },
          download: () => {
            late = true
            steps.length = 0
            return inventory
          },
          run: (_repository, id) => {
            step(id === 20 ? "run" : "parent run")
            return (id === 20 ? now(change.detail) : parent(change.parent?.detail)) as WorkflowRun
          },
          runs: (_repository, sha) => {
            if (sha === certified) {
              step("parent runs")
              const added = late ? (change.parent?.added ?? []) : []
              return listOf("workflow_runs", [parent(change.parent?.listed), ...added])
            }
            step("runs")
            return listOf("workflow_runs", [
              now(change.listed),
              ...(late ? (change.added ?? []) : []),
            ])
          },
        }
      }
      const changed = /the runs of .* changed while its revert was being certified/
      const third = { run_attempt: 3 }
      for (const [name, change] of [
        ["third attempt in progress", { ...third, status: "in_progress", conclusion: null }],
        ["third attempt queued", { ...third, status: "queued", conclusion: null }],
        ["third attempt green", { ...third, conclusion: "success" }],
        ["third attempt red", third],
        ["third attempt cancelled", { ...third, conclusion: "cancelled" }],
        ["same attempt green", { conclusion: "success" }],
        ["same attempt pending", { status: "in_progress", conclusion: null }],
        ["other suite", { check_suite_id: 31 }],
        ["other number", { run_number: 25 }],
        ["other branch", { head_branch: "side" }],
        ["other event", { event: "workflow_dispatch" }],
      ] as [string, Json][]) {
        // Either answer may arrive before the other one is up to date.
        contradictions.push(
          [`detail: ${name}`, during({ detail: change }), changed],
          [`list: ${name}`, during({ listed: change }), changed],
          [`both: ${name}`, during({ detail: change, listed: change }), changed]
        )
      }
      const newRun = { ...red, id: 24, run_number: 24, run_attempt: 1 }
      const pending = { status: "in_progress", conclusion: null }
      contradictions.push(
        ["detail: other run", during({ detail: { id: 24 } }), changed],
        ["detail: other SHA", during({ detail: { head_sha: HEAD_SHA } }), changed],
        ["detail: incomplete", during({ detail: { head_branch: undefined } }), /incomplete/],
        ["new push event", during({ added: [{ ...newRun, ...pending }] }), changed],
        ["new red push event", during({ added: [newRun] }), changed],
        [
          "new dispatch",
          during({ added: [{ ...newRun, ...pending, event: "workflow_dispatch" }] }),
          changed,
        ],
        ["no detail", during({ fails: "run" }), /unavailable/],
        ["no list", during({ fails: "runs" }), /unavailable/]
      )
      // The parent is confirmed as well: its latest push may run again or stop being the latest.
      const unreleased = /the push run 18 that released .* is not confirmed at the end/
      for (const [name, change] of [
        ["rerun in progress", { run_attempt: 2, ...pending }],
        ["rerun red", { run_attempt: 2, conclusion: "failure" }],
        ["rerun green", { run_attempt: 2 }],
        ["same attempt red", { conclusion: "failure" }],
      ] as [string, Json][]) {
        contradictions.push(
          [`parent detail: ${name}`, during({ parent: { detail: change } }), unreleased],
          [`parent list: ${name}`, during({ parent: { listed: change } }), unreleased],
          [
            `parent, both: ${name}`,
            during({ parent: { detail: change, listed: change } }),
            unreleased,
          ]
        )
      }
      const nextPush = { ...approved, id: 19, run_number: 19 }
      contradictions.push(
        ["later push of the parent", during({ parent: { added: [nextPush] } }), unreleased],
        [
          "later pending push of the parent",
          during({ parent: { added: [{ ...nextPush, ...pending }] } }),
          unreleased,
        ],
        ["no detail of the parent", during({ fails: "parent run" }), /at the end: unavailable/],
        ["no list of the parent", during({ fails: "parent runs" }), /at the end: unavailable/]
      )
      accepted.push(
        ["nothing changed", during({})],
        [
          "new recovery and new pull request of the parent",
          during({
            parent: {
              added: [
                { ...nextPush, ...pending, event: "workflow_dispatch" },
                { ...nextPush, id: 17, run_number: 17, event: "pull_request", head_branch: "side" },
              ],
            },
          }),
        ],
        [
          "new pull request beside main",
          during({
            added: [{ ...newRun, ...pending, event: "pull_request", head_branch: "side" }],
          }),
        ]
      )
      for (const [name, changes, pattern] of contradictions) {
        assert.throws(() => certify(changes), pattern, `push, ${name}`)
      }
      for (const [name, changes] of accepted) {
        assert.deepEqual(certify(changes).inventory, inventory, `push, ${name}`)
      }
      certify(during({}))
      assert.deepEqual(steps, ["parent runs", "parent run", "runs", "run"])

      // A rerun repeats the event of the pull request, so main itself has to be still at the failed
      // squash. A push never asks: its own event says what it follows.
      const merge = treeGit(
        root,
        ...["-c", "user.name=test", "-c", "user.email=test@example.test"],
        ...["commit-tree", `${head}^{tree}`, "-p", failed, "-p", head, "-m", "merge"]
      ).trim()
      treeGit(root, "checkout", "--quiet", "--detach", merge)
      const pullEnv = {
        ...env,
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_REF: "refs/pull/2/merge",
        GITHUB_SHA: merge,
        GITHUB_BASE_REF: "main",
        GITHUB_BASE_SHA: failed,
        GITHUB_HEAD_SHA: head,
      }
      const propose = (tip: RevertApi["tip"], changes: Partial<RevertApi> = {}) =>
        confirmed(
          certifiedRevert(resolveBaseRef(root, pullEnv), {
            root,
            env: pullEnv,
            api: api({ ...changes, tip }),
          })
        )
      const tipAt = (sha: unknown, changes: Json = {}) => ({
        ref: "refs/heads/main",
        object: { type: "commit", sha },
        ...changes,
      })
      assert.deepEqual(propose(() => tipAt(failed)).inventory, inventory)
      for (const tip of [
        ...[HEAD_SHA, certified, head, merge, "", undefined, null].map((sha) => tipAt(sha)),
        tipAt(failed, { ref: "refs/heads/main-next" }),
        tipAt(failed, { ref: undefined }),
        tipAt(failed, { object: { type: "tag", sha: failed } }),
        tipAt(failed, { object: null }),
        [tipAt(failed)],
        null,
      ]) {
        assert.throws(() => propose(() => tip), /main is not at [0-9a-f]{40} any more/)
      }
      assert.throws(() => propose(unavailable), /unavailable/)
      // The same proofs hold in the pull request, and the tip of main is the last one.
      const last = () => {
        steps.push("tip")
        return tipAt(failed)
      }
      for (const [name, changes, pattern] of contradictions) {
        steps.length = 0
        assert.throws(() => propose(last, changes), pattern, `pull request, ${name}`)
        assert.equal(steps.includes("tip"), false, name)
      }
      for (const [name, changes] of accepted) {
        assert.deepEqual(propose(last, changes).inventory, inventory, `pull request, ${name}`)
      }
      propose(last, during({}))
      assert.deepEqual(steps, ["parent runs", "parent run", "runs", "run", "tip"])
      treeGit(root, "checkout", "--quiet", "main")
      // An ordinary change stops at Git, before any request.
      revert(() => write(root, "kept.txt", "ordinary change\n"))
      const ordinary = push()
      assert.throws(
        () =>
          certifiedRevert(resolveBaseRef(root, ordinary), {
            root,
            env: ordinary,
            api: api({ artifacts: unavailable }),
          }),
        /path\(s\) differ/
      )
      assert.throws(
        () => certify({}, { baseSha: BOOTSTRAP_BASE_SHA, baseTree: tree, repository: REPO }),
        /adoption base cannot be reverted/
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("compares the certified cases in both directions", () => {
    const base = [
      nodeOutcome("a.test.mts", ["group"], "case"),
      nodeOutcome("a.test.mts", [], "skip", "skipped"),
    ]
    const [first, skipped] = base
    assert.ok(first && skipped)
    const compare = (outcomes: InventoryOutcome[]) =>
      exactInventoryProblems(inventoryOf(base), inventoryOf(outcomes))
    assert.deepEqual(compare([skipped, first]), [])
    const cases: [InventoryOutcome[], RegExp[]][] = [
      [[first], [/skip.* is missing/]],
      [[...base, nodeOutcome("b.test.mts", [], "new")], [/new.* is not in the certified/]],
      [[{ ...first, count: 2 }, skipped], [/ran 2 time\(s\) instead of the certified 1/]],
      [
        [first, { ...skipped, status: "passed" }],
        [/passed.* is not in/, /skipped.* is missing/],
      ],
      [
        [first, { ...skipped, status: "todo" }],
        [/skipped.* is missing/, /todo.* is not in/],
      ],
      [
        [{ ...first, context: makeContext("node", [], { variant: "1.29" }) }, skipped],
        [/1\.29.* is not in/, /is missing/],
      ],
      [
        [{ ...first, groups: [] }, skipped],
        [/is not in/, /group > case.* is missing/],
      ],
    ]
    for (const [outcomes, patterns] of cases) {
      const problems = compare(outcomes)
      assert.equal(problems.length, patterns.length, problems.join("\n"))
      for (const pattern of patterns) assert.match(problems.join("\n"), pattern)
    }
  })
})
