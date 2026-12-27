import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import {
  divide,
  type Exceptions,
  type ExecutionContext,
  type Job,
  type OutcomeStatus,
  type Project,
  PROJECTS,
  type RemovalDeclaration,
  runbookProject,
  ROOT,
  RUNBOOK_FILE,
  type Unit,
} from "./suite-projects.mts"
import {
  compileInventory,
  contextEnvironment,
  contextKey,
  contextMatches,
  displayIdentity,
  exclusiveSkip,
  type Inventory,
  inventoryProblems,
  makeContext,
  newSkipped,
  parseInventory,
  parseNode,
  parsePlaywright,
  parseVitest,
  planProblems,
  removedTests,
  renderReport,
  unitContext,
  unitProblems,
  PLAYWRIGHT_MODES,
  type FileReport,
  type JobReport,
  type Outcome,
  type PlaywrightEvidenceDocument,
  type UnitReport,
  type VitestEvidence,
} from "./suite-report.mts"
import PlaywrightEvidenceReporter from "./suite-playwright-reporter.mts"

for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key)
}
const META = {
  repository: "alfredo-petri/portfolio",
  commit: "a".repeat(40),
  tree: "b".repeat(40),
}

const ctx = (
  runner: ExecutionContext["runner"] = "vitest",
  extras: Partial<ExecutionContext> = {}
): ExecutionContext => makeContext(runner, extras.environment ?? [], extras)

const outcome = (
  file: string,
  title: string,
  status: OutcomeStatus = "passed",
  groups: string[] = [],
  context: ExecutionContext = ctx()
): Outcome => ({ file, groups, title, context, status })

const reportsOf = (
  records: readonly Outcome[],
  project = "synthetic",
  part = "1/1",
  context: ExecutionContext = ctx()
): JobReport[] => {
  const byFile = new Map<string, Outcome[]>()
  for (const record of records)
    byFile.set(record.file, [...(byFile.get(record.file) ?? []), record])
  const files: FileReport[] = [...byFile].map(([file, outcomes]) => ({
    file,
    durationMs: 1,
    outcomes,
    failures: outcomes
      .filter(({ status }) => status === "failed")
      .map((record) => ({ name: displayIdentity(record), message: "failed" })),
  }))
  return [
    {
      job: part,
      units: [{ project, part, exitCode: 0, durationMs: 1, context, files }],
    },
  ]
}

const inv = (records: readonly Outcome[], project = "synthetic"): Inventory =>
  compileInventory(reportsOf(records, project), META, [])

const plain = (file: string, title: string, status: OutcomeStatus = "passed") =>
  outcome(file, title, status)

const noExceptions = (changes: Partial<Exceptions> = {}): Exceptions => ({
  ...{ skips: [], removals: [], support: [] },
  ...changes,
})

const removal = (
  file: string,
  title: string,
  groups: string[] = [],
  context?: RemovalDeclaration["context"]
): RemovalDeclaration => ({
  file,
  groups,
  title,
  reason: "covered by the replacement",
  ...(context ? { context } : {}),
})

const kinds = (problems: readonly { kind: string }[]) => problems.map(({ kind }) => kind).sort()

describe("output of the runners with structured identities", () => {
  const fixture = (
    name: string,
    source: string
  ): { directory: string; file: string; rel: string } => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-runner-"))
    const file = join(directory, name)
    writeFileSync(file, source)
    return { directory, file, rel: file.slice(ROOT.length + 1) }
  }

  const runNode = (
    directory: string,
    files: string[],
    extra: string[] = []
  ): { lines: string; exitStatus: number | null } => {
    const output = join(directory, "reporter.jsonl")
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const result = spawnSync(
      process.execPath,
      [
        "--test",
        "--test-concurrency=1",
        ...["--test-reporter=spec", "--test-reporter-destination=stdout"],
        ...["--test-reporter=./scripts/suite-reporter.mts"],
        `--test-reporter-destination=${output}`,
        ...extra,
        ...files,
      ],
      { cwd: ROOT, env, encoding: "utf8" }
    )
    return {
      lines: readFileSync(output, "utf8"),
      exitStatus: result.status,
    }
  }

  it("captures skipped/todo suites with a green sibling and rejects them unless declared", () => {
    const { directory, file, rel } = fixture(
      "skip.test.mjs",
      `import { describe, it } from "node:test"
      describe("outer", () => {
        it("green sibling", () => {})
        it.skip("skipped test", () => {})
        it.todo("todo test")
      })
      describe.skip("skipped suite", () => { it("hidden", () => {}) })
      describe("__proto__", () => { it("toString", () => {}) })`
    )
    try {
      const context = makeContext("node")
      const reports = parseNode(runNode(directory, [file]).lines, context)
      const report = reports[0]
      assert.ok(report)
      assert.ok(
        report.outcomes.some(
          ({ title, status }) => title === "green sibling" && status === "passed"
        )
      )
      assert.ok(
        report.outcomes.some(
          ({ title, status }) => title === "skipped test" && status === "skipped"
        )
      )
      assert.ok(
        report.outcomes.some(({ title, status }) => title === "todo test" && status === "todo")
      )
      const skippedSuite = report.outcomes.find(({ title }) => title === "skipped suite")
      assert.ok(skippedSuite)
      assert.equal(skippedSuite.status, "skipped")
      assert.deepEqual(skippedSuite.groups, [])
      assert.ok(
        report.outcomes.some(
          ({ groups, title }) => groups.includes("__proto__") && title === "toString"
        )
      )
      const project = {
        name: "rules",
        runner: "node",
        summary: "",
        include: [rel],
        division: { kind: "shards", total: 1 },
        needs: {},
        timeout: 5,
      } as Project
      const unit: Unit = { project: "rules", part: "1/1", files: [rel], env: {} }
      const unitReport: UnitReport = {
        project: "rules",
        part: "1/1",
        exitCode: 0,
        durationMs: 1,
        context,
        files: reports,
      }
      const undeclared = unitProblems(unit, unitReport, [], project, context)
      assert.match(undeclared.join("\n"), /skipped suite/)
      assert.match(undeclared.join("\n"), /todo test/)
      const declared = (title: string, groups: string[] = []) => ({
        file: rel,
        groups,
        title,
        reason: "documented exception",
      })
      const declaredSkips = [
        declared("skipped test", ["outer"]),
        declared("todo test", ["outer"]),
        declared("skipped suite"),
      ]
      assert.deepEqual(unitProblems(unit, unitReport, declaredSkips, project, context), [])
      // A skipped suite is still reported as a skip, not counted as executed.
      const inventory = compileInventory([{ job: "rules", units: [unitReport] }], META, [project])
      assert.ok(
        inventory.outcomes.some(
          ({ title, status }) => title === "skipped suite" && status === "skipped"
        )
      )
      assert.ok(
        !inventory.outcomes.some(
          ({ title, status }) => title === "skipped test" && status === "passed"
        )
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("records real hook failures and selects only the requested part", () => {
    const bad = fixture(
      "hook.test.mjs",
      `import { before, describe, it } from "node:test"
      describe("bad hook", () => {
        before(() => { throw new Error("hook boom") })
        it("never runs", () => {})
      })`
    )
    const parts = fixture(
      "parts.test.mjs",
      `import { describe, it } from "node:test"
      describe("alpha", () => { it("a1", () => {}); it("a2", () => {}) })
      describe("beta", () => { it("b1", () => {}) })`
    )
    try {
      const context = makeContext("node")
      const failed = parseNode(runNode(bad.directory, [bad.file]).lines, context)
      assert.equal(
        failed[0]?.failures.some(({ message }) => message.includes("hook boom")),
        true
      )
      const project = {
        name: "rules",
        runner: "node",
        summary: "",
        include: [bad.rel],
        division: { kind: "shards", total: 1 },
        needs: {},
        timeout: 5,
      } as Project
      const unit: Unit = { project: "rules", part: "1/1", files: [bad.rel], env: {} }
      const problems = unitProblems(
        unit,
        { project: "rules", part: "1/1", exitCode: 1, durationMs: 1, context, files: failed },
        [],
        project,
        context
      )
      assert.match(problems.join("\n"), /failed/)
      const selected = parseNode(
        runNode(parts.directory, [parts.file], ["--test-name-pattern=^alpha$"]).lines,
        context
      )
      assert.ok(selected[0])
      assert.deepEqual(
        selected[0].outcomes.map(({ groups, title, status }) => [groups, title, status]),
        [
          [["alpha"], "a1", "passed"],
          [["alpha"], "a2", "passed"],
        ]
      )
      assert.ok(!selected[0].outcomes.some(({ title }) => title === "b1"))
      const selectedUnit: Unit = { project: "rules", part: "1/1", files: [parts.rel], env: {} }
      const selectedProject = { ...project, include: [parts.rel] }
      assert.deepEqual(
        unitProblems(
          selectedUnit,
          { project: "rules", part: "1/1", exitCode: 0, durationMs: 1, context, files: selected },
          [],
          selectedProject,
          context
        ),
        []
      )
    } finally {
      rmSync(bad.directory, { recursive: true, force: true })
      rmSync(parts.directory, { recursive: true, force: true })
    }
  })

  it("uses literal groups and title for Vitest, never fullName, and keeps separators distinct", () => {
    const json = JSON.stringify({
      testResults: [
        {
          name: join(ROOT, "a.test.ts"),
          startTime: 0,
          endTime: 10,
          status: "failed",
          message: "load",
          assertionResults: [
            {
              fullName: "A B",
              ancestorTitles: ["A"],
              title: "B",
              status: "passed",
              failureMessages: [],
            },
            {
              fullName: "A > B",
              ancestorTitles: [],
              title: "A B",
              status: "failed",
              failureMessages: ["boom"],
            },
            {
              fullName: "x",
              ancestorTitles: ["A"],
              title: "skipped",
              status: "skipped",
              failureMessages: null,
            },
            {
              fullName: "x",
              ancestorTitles: ["A"],
              title: "todo",
              status: "todo",
              failureMessages: null,
            },
          ],
        },
      ],
    })
    const report = parseVitest(json, ctx())[0]
    assert.ok(report)
    assert.deepEqual(
      report.outcomes.map(({ groups, title, status }) => [groups, title, status]),
      [
        [["A"], "B", "passed"],
        [[], "A B", "failed"],
        [["A"], "skipped", "skipped"],
        [["A"], "todo", "todo"],
      ]
    )
    assert.equal(report.failures[0]?.name, "A B")
  })

  it("preserves mode, project, variant and effective environment in Playwright and variants", () => {
    const suite = (title: string, tests: { project: string; status: string }[]) => ({
      title,
      file: "rum.spec.ts",
      specs: [
        {
          title,
          tests: tests.map(({ project, status }) => ({
            projectName: project,
            status,
            results: [{ duration: 1 }],
          })),
        },
      ],
    })
    const doc = (mode: string, suites: unknown[]) => ({ mode, json: JSON.stringify({ suites }) })
    const reports = parsePlaywright(
      [
        doc("production", [
          suite("same title", [
            { project: "desktop", status: "expected" },
            { project: "tablet", status: "expected" },
          ]),
        ]),
        doc("preview", [suite("same title", [{ project: "desktop", status: "expected" }])]),
      ],
      "apps/web/e2e",
      makeContext("playwright")
    )
    const outcomes = reports[0]?.outcomes ?? []
    assert.equal(outcomes.length, 3)
    assert.deepEqual(
      outcomes.map(({ context }) => [context.mode, context.project]),
      [
        ["production", "desktop"],
        ["production", "tablet"],
        ["preview", "desktop"],
      ]
    )
    const nginxA = ctx("node", {
      variant: "1.28.3",
      environment: [["PORTFOLIO_NGINX_IMAGE", "nginx-1.28"]],
    })
    const nginxB = ctx("node", {
      variant: "1.29",
      environment: [["PORTFOLIO_NGINX_IMAGE", "nginx-1.29"]],
    })
    assert.notEqual(contextKey(nginxA), contextKey(nginxB))
    assert.equal(contextMatches({ variant: "1.28.3" }, nginxA), false)
    const skipTablet = {
      file: "apps/web/e2e/rum.spec.ts",
      groups: ["browser RUM"],
      title: "same title",
      reason: "viewport",
      context: { mode: "production", project: "tablet" },
    }
    assert.equal(contextMatches(skipTablet.context, outcomes[1]?.context ?? ctx()), true)
    assert.equal(contextMatches(skipTablet.context, outcomes[0]?.context ?? ctx()), false)
    assert.equal(contextMatches(skipTablet.context, outcomes[2]?.context ?? ctx()), false)
  })
})

describe("inventory schema and structured identities", () => {
  it("round-trips safely with __proto__, toString, separators and multiplicity", () => {
    const records = [
      outcome("__proto__", "toString", "passed", ["__proto__", "A > B"]),
      outcome("__proto__", "toString", "passed", ["__proto__", "A > B"]),
      outcome("__proto__", "A > B", "passed", ["__proto__"]),
      outcome("toString", "toString", "passed", []),
      outcome("toString", "toString", "skipped", []),
      outcome("file", "__proto__", "failed", ["toString"]),
    ]
    const inventory = inv(records)
    assert.ok(parseInventory(JSON.parse(JSON.stringify(inventory))))
    assert.equal(inventory.counts.executed, 5)
    assert.equal(inventory.counts.skipped, 1)
    assert.equal(
      inventory.outcomes.find(
        ({ title, groups, status }) =>
          title === "toString" && groups.length === 2 && status === "passed"
      )?.count,
      2
    )
    assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "toString"), true)
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
    assert.deepEqual(
      removedTests(inventory, inv(records.slice(1)), noExceptions()).map(({ file, title }) => [
        file,
        title,
      ]),
      [["__proto__", "toString"]]
    )
    assert.deepEqual(newSkipped(inventory, inv(records.slice(1))), [])
  })

  it("compares structured identities, not concatenated full names or file moves", () => {
    const base = inv([
      outcome("A", "B", "passed", ["G"]),
      outcome("X", "same", "passed", ["one"]),
      outcome("Y", "same", "passed", ["one"]),
    ])
    const current = inv([
      outcome("A", "B", "passed", []), // it("A B") is not describe("A")/it("B")
      outcome("X", "same", "passed", ["one"]),
      outcome("Y", "same", "passed", ["one"]),
    ])
    const problems = inventoryProblems(base, current, noExceptions())
    assert.equal(problems.length, 1)
    assert.equal(problems[0]?.kind, "removed")
    assert.deepEqual(
      [problems[0]?.file, problems[0]?.title, problems[0]?.groups],
      ["A", "B", ["G"]]
    )
    const moved = inventoryProblems(
      inv([outcome("X", "same", "passed", ["one"])]),
      inv([outcome("Y", "same", "passed", ["one"])]),
      noExceptions()
    )
    assert.equal(
      moved.some(({ kind, file }) => kind === "removed" && file === "X"),
      true
    )
  })

  it("rejects null, legacy version, invalid schema, duplicate entries and wrong counts", () => {
    const valid = inv([plain("a.ts", "one")])
    const good = JSON.parse(JSON.stringify(valid)) as Record<string, unknown>
    for (const bad of [
      null,
      [],
      { ...good, version: 2 },
      { ...good, extra: true },
      { ...good, counts: { ...(good.counts as object), executed: 2 } },
      { ...good, outcomes: null },
      { ...good, outcomes: [...(good.outcomes as unknown[]), ...(good.outcomes as unknown[])] },
      { ...good, outcomes: [] },
    ]) {
      assert.throws(() => parseInventory(bad))
    }
    const outcomeBad = {
      ...((good.outcomes as Record<string, unknown>[])[0] ?? {}),
      context: { runner: "vitest", environment: [], bad: true },
    }
    assert.throws(() => parseInventory({ ...good, outcomes: [outcomeBad] }))
  })

  it("separates environments and multiplicity per context", () => {
    const production = (title: string, status: OutcomeStatus, count = 1) =>
      Array.from({ length: count }, () =>
        outcome(
          "e2e.spec.ts",
          title,
          status,
          [],
          ctx("playwright", { mode: "production", project: "desktop" })
        )
      )
    const preview = (title: string, status: OutcomeStatus, count = 1) =>
      Array.from({ length: count }, () =>
        outcome(
          "e2e.spec.ts",
          title,
          status,
          [],
          ctx("playwright", { mode: "preview", project: "desktop" })
        )
      )
    const swapped = inventoryProblems(
      inv(production("case", "passed")),
      inv(preview("case", "passed")),
      noExceptions()
    )
    assert.equal(
      swapped.some(({ kind, context }) => kind === "removed" && context.mode === "production"),
      true
    )
    const unilateral = inventoryProblems(
      inv([...production("case", "passed"), ...preview("case", "passed")]),
      inv(production("case", "passed")),
      noExceptions()
    )
    assert.equal(
      unilateral.some(({ kind, context }) => kind === "removed" && context.mode === "preview"),
      true
    )
    const multiplicity = inventoryProblems(
      inv(production("case", "passed", 2)),
      inv([...production("case", "passed"), ...preview("case", "passed")]),
      noExceptions()
    )
    assert.equal(
      multiplicity.some(({ kind, context }) => kind === "removed" && context.mode === "production"),
      true
    )
    const nginx = (variant: string, image: string) =>
      outcome(
        "nginx.yaml",
        "case",
        "passed",
        [],
        ctx("node", { variant, environment: [["PORTFOLIO_NGINX_IMAGE", image]] })
      )
    const variantSwap = inventoryProblems(
      inv([nginx("1.28.3", "img-old")]),
      inv([nginx("1.29", "img-new")]),
      noExceptions()
    )
    assert.equal(
      variantSwap.some(({ kind, context }) => kind === "removed" && context.variant === "1.28.3"),
      true
    )
    assert.equal(contextMatches({ variant: "1.29" }, ctx("node", { variant: "1.28.3" })), false)
  })
})

describe("removals, skips, todos and transitions", () => {
  const X = ["g", "t"] as const
  const xOutcome = (status: OutcomeStatus = "passed", count = 1) =>
    Array.from({ length: count }, () => outcome("a.test.ts", X[1], status, [X[0]]))
  const declaration = removal("a.test.ts", X[1], [X[0]])

  it("keeps base declarations historical and inert across maintenance, addition and reintroduction", () => {
    const stays = plain("other.test.ts", "stays")
    const present = inv(xOutcome())
    const absent = inv([stays])
    const readded = inv([...xOutcome(), stays])
    const oneMore = inv([...xOutcome(), stays, plain("added.test.ts", "new test")])
    assert.deepEqual(
      inventoryProblems(present, absent, noExceptions({ removals: [declaration] })),
      []
    )
    // A declaration already in the base is historical and does not block maintenance/addition.
    assert.deepEqual(
      inventoryProblems(absent, absent, noExceptions({ removals: [declaration] }), [declaration]),
      []
    )
    assert.deepEqual(
      inventoryProblems(absent, oneMore, noExceptions({ removals: [declaration] }), [declaration]),
      []
    )
    // It also does not block reintroduction, and removing the old declaration is maintenance.
    assert.deepEqual(
      inventoryProblems(absent, readded, noExceptions({ removals: [declaration] }), [declaration]),
      []
    )
    assert.deepEqual(inventoryProblems(readded, readded, noExceptions(), [declaration]), [])
    // A new authorization without a removal still fails.
    assert.deepEqual(
      kinds(inventoryProblems(readded, readded, noExceptions({ removals: [declaration] }), [])),
      ["unused-removal"]
    )
    // A historical declaration cannot authorize a later removal after reintroduction.
    assert.deepEqual(
      kinds(
        inventoryProblems(readded, absent, noExceptions({ removals: [declaration] }), [declaration])
      ),
      ["removed"]
    )
    // Only a fresh declaration (absent from the base) authorizes that later transition.
    assert.deepEqual(
      inventoryProblems(readded, absent, noExceptions({ removals: [declaration] }), []),
      []
    )
    assert.deepEqual(kinds(inventoryProblems(readded, absent, noExceptions(), [declaration])), [
      "removed",
    ])
    assert.deepEqual(
      inventoryProblems(present, absent, noExceptions(), []).map(({ kind }) => kind),
      kinds(inventoryProblems(present, absent, noExceptions(), []))
    )
  })

  it("canonicalizes context order and ignores reason when matching historical removals", () => {
    const environment: [string, string][] = [
      ["ASTRO_TELEMETRY_DISABLED", "1"],
      ["PORTFOLIO_NGINX_IMAGE", "nginx-old"],
    ]
    const context = makeContext("vitest", environment, {
      mode: "production",
      project: "tablet",
      browser: "chromium",
    })
    const present = inv([
      outcome("y.test.ts", "same", "passed", ["g"], context),
      outcome("y.test.ts", "same", "passed", ["g"], context),
    ])
    const absent = inv([plain("other.test.ts", "stays")])
    const historical: RemovalDeclaration = {
      file: "y.test.ts",
      groups: ["g"],
      title: "same",
      reason: "old reason",
      context: {
        mode: "production",
        project: "tablet",
        browser: "chromium",
        environment,
      },
    }
    const reordered: RemovalDeclaration = {
      file: "y.test.ts",
      groups: ["g"],
      title: "same",
      reason: "changed reason",
      context: {
        environment: [...environment].reverse(),
        browser: "chromium",
        project: "tablet",
        mode: "production",
      },
    }
    // Reordering context keys/environment pairs or changing reason never makes it new.
    const oneMissing = inventoryProblems(
      inv([outcome("y.test.ts", "same", "passed", ["g"], context)]),
      absent,
      noExceptions({ removals: [reordered] }),
      [historical]
    )
    assert.deepEqual(kinds(oneMissing), ["removed"])
    // A genuinely new canonical declaration still detects a partial homonym as ambiguous.
    const activePartial = inventoryProblems(
      present,
      inv([outcome("y.test.ts", "same", "passed", ["g"], context)]),
      noExceptions({ removals: [reordered] }),
      []
    )
    assert.deepEqual(kinds(activePartial), ["ambiguous-removal"])
    const firstHistorical = inventoryProblems(
      present,
      absent,
      noExceptions({ removals: [reordered] }),
      [historical]
    )
    assert.deepEqual(kinds(firstHistorical), ["removed"])
    assert.equal(firstHistorical.find(({ kind }) => kind === "removed")?.count, 2)
    // One extra multiset occurrence authorizes only one of the two missing occurrences.
    const oneNew = inventoryProblems(
      present,
      absent,
      noExceptions({ removals: [reordered, reordered] }),
      [historical]
    )
    assert.deepEqual(kinds(oneNew), ["removed"])
    assert.equal(oneNew.find(({ kind }) => kind === "removed")?.count, 1)
  })

  it("counts occurrences one by one and refuses partial homonyms left running", () => {
    const stays = plain("other.test.ts", "stays")
    const two = inv([...xOutcome("passed", 2), stays])
    const one = inv([...xOutcome("passed", 1), stays])
    const zero = inv([stays])
    assert.deepEqual(
      kinds(inventoryProblems(two, zero, noExceptions({ removals: [declaration] }))),
      ["removed"]
    )
    assert.deepEqual(
      kinds(inventoryProblems(two, zero, noExceptions({ removals: [declaration, declaration] }))),
      []
    )
    assert.deepEqual(kinds(inventoryProblems(two, one, noExceptions())), ["removed"])
    assert.deepEqual(
      kinds(inventoryProblems(two, one, noExceptions({ removals: [declaration] }))),
      ["ambiguous-removal"]
    )
    assert.deepEqual(
      kinds(inventoryProblems(two, one, noExceptions({ removals: [declaration, declaration] }))),
      ["ambiguous-removal", "unused-removal"]
    )
    assert.deepEqual(
      kinds(inventoryProblems(one, zero, noExceptions({ removals: [declaration, declaration] }))),
      ["unused-removal"]
    )
  })

  it("distinguishes executed, skipped and todo and allows reactivation", () => {
    const stays = plain("other.test.ts", "stays")
    const executed = inv([...xOutcome("passed"), stays])
    const skipped = inv([...xOutcome("skipped"), stays])
    const todo = inv([...xOutcome("todo"), stays])
    const absent = inv([stays])
    assert.deepEqual(kinds(inventoryProblems(executed, skipped, noExceptions())), [
      "new-skip",
      "removed",
    ])
    assert.deepEqual(kinds(inventoryProblems(executed, todo, noExceptions())), [
      "new-skip",
      "removed",
    ])
    assert.deepEqual(kinds(inventoryProblems(skipped, executed, noExceptions())), [])
    assert.deepEqual(kinds(inventoryProblems(todo, skipped, noExceptions())), [])
    assert.deepEqual(kinds(inventoryProblems(skipped, todo, noExceptions())), [])
    assert.deepEqual(
      kinds(
        inventoryProblems(
          skipped,
          absent,
          noExceptions({ skips: [{ file: "a.test.ts", groups: ["g"], title: "t", reason: "r" }] })
        )
      ),
      ["removed"]
    )
    assert.deepEqual(
      kinds(inventoryProblems(skipped, absent, noExceptions({ removals: [declaration] }))),
      []
    )
    assert.deepEqual(
      kinds(inventoryProblems(skipped, executed, noExceptions({ removals: [declaration] }))),
      ["unused-removal"]
    )
  })

  it("does not reuse one current occurrence for two base obligations", () => {
    const twoExecuted = inv(xOutcome("passed", 2))
    const oneExecuted = inv(xOutcome("passed", 1))
    const oneSkipped = inv(xOutcome("skipped", 1))
    const mixedBase = inv([...xOutcome("passed", 1), ...xOutcome("skipped", 1)])
    assert.deepEqual(kinds(inventoryProblems(mixedBase, oneExecuted, noExceptions())), ["removed"])
    assert.deepEqual(kinds(inventoryProblems(mixedBase, oneSkipped, noExceptions())), ["removed"])
    assert.deepEqual(kinds(inventoryProblems(twoExecuted, oneSkipped, noExceptions())), [
      "new-skip",
      "removed",
    ])
  })

  it("preserves context in skips and removals", () => {
    const tablet = ctx("playwright", { mode: "production", project: "tablet" })
    const desktop = ctx("playwright", { mode: "production", project: "desktop" })
    const preview = ctx("playwright", { mode: "preview", project: "desktop" })
    const base = inv([
      outcome("a.spec.ts", "case", "skipped", ["g"], tablet),
      outcome("a.spec.ts", "case", "passed", ["g"], desktop),
    ])
    const current = inv([
      outcome("a.spec.ts", "case", "skipped", ["g"], tablet),
      outcome("a.spec.ts", "case", "passed", ["g"], preview),
    ])
    const problems = inventoryProblems(base, current, noExceptions())
    assert.equal(
      problems.some(
        ({ kind, context }) =>
          kind === "removed" && context.mode === "production" && context.project === "desktop"
      ),
      true
    )
    const declaration = {
      file: "a.spec.ts",
      groups: ["g"],
      title: "case",
      reason: "viewport",
      context: { mode: "production", project: "tablet" },
    }
    assert.equal(contextMatches(declaration.context, tablet), true)
    assert.equal(contextMatches(declaration.context, desktop), false)
    assert.equal(contextMatches(declaration.context, preview), false)
    const removedByContext = inventoryProblems(
      base,
      inv([outcome("a.spec.ts", "case", "skipped", ["g"], tablet)]),
      noExceptions({
        removals: [removal("a.spec.ts", "case", ["g"], { mode: "production", project: "tablet" })],
      })
    )
    assert.equal(
      removedByContext.some(
        ({ kind, context }) => kind === "removed" && context.project === "desktop"
      ),
      true
    )
  })

  it("reports renderable summaries with structured failures and local commands", () => {
    const file = "infra/compose/test/integration/x.test.mts"
    const report = reportsOf(
      [outcome(file, "keeps | the volume", "failed", ["group"], ctx("node"))],
      "compose",
      "1/5",
      ctx("node")
    )
    const text = renderReport(report)
    assert.match(text, /\| ❌ compose \| 1\/5 \| 1\/5 \| 1 \| 1 \| 0 \| 1 \|/)
    assert.match(text, /\*\*group > keeps \\\| the volume\*\*/)
    assert.ok(text.includes(`pnpm test ${file}`))
  })
})

describe("sliced runbook execution", () => {
  const groups = ["mistakes in the restoration runbook (Spec 004, 8.2)"]
  const exclusiveTitle = "knows every function that each scenario runs"
  const distributed = [
    ["accepts the text without a mistake, written as the mutants are", "passed"],
    ["leaves no mutant out when the work is divided", "passed"],
    ["finds no scenario that tells a harmless mutant from the right version", "passed"],
    [
      "gives the same verdict with every scenario as with the ones that reach the function",
      "passed",
    ],
  ] as const
  const units = divide(runbookProject, [RUNBOOK_FILE], {})
  const jobs: Job[] = units.map((unit) => ({
    name: `runbook ${unit.part}`,
    units: [unit],
    install: true,
    docker: false,
    postgres: false,
    postgresImage: false,
    timeout: 12,
  }))
  const sliceContexts: Record<string, ExecutionContext> = Object.fromEntries(
    units.map((unit) => {
      const context = unitContext(runbookProject, unit)
      return [unit.part, context]
    })
  )
  const makeOutcome = (part: string, title: string, status: OutcomeStatus): Outcome => {
    const base = sliceContexts[part] ?? makeContext("vitest")
    return outcome(
      RUNBOOK_FILE,
      title,
      status,
      groups,
      makeContext(base.runner, base.environment, {
        ...base,
        vitestProject: "runbook",
        workerEnvironment: "node",
      })
    )
  }
  const reportsWith = (change: (part: string) => Outcome[] | null): JobReport[] =>
    units.flatMap((unit) => {
      const records = change(unit.part)
      if (records === null) return []
      const file: FileReport = {
        file: RUNBOOK_FILE,
        durationMs: 10,
        outcomes: records,
        failures: records
          .filter(({ status }) => status === "failed")
          .map((record) => ({ name: displayIdentity(record), message: "failed" })),
      }
      return [
        {
          job: `runbook ${unit.part}`,
          units: [
            {
              project: "runbook",
              part: unit.part,
              exitCode: 0,
              durationMs: 10,
              context: sliceContexts[unit.part] ?? makeContext("vitest"),
              files: [file],
              evidence: {
                vitest: {
                  setup: [
                    {
                      testPath: join(ROOT, RUNBOOK_FILE),
                      environment: "node",
                    },
                  ],
                  reporter: [
                    {
                      moduleId: join(ROOT, RUNBOOK_FILE),
                      project: "runbook",
                    },
                  ],
                },
              },
            },
          ],
        },
      ]
    })
  const standard = (part: string): Outcome[] => [
    makeOutcome(part, exclusiveTitle, part === "1/3" ? "passed" : "skipped"),
    ...distributed.map(([title, status]) => makeOutcome(part, title, status)),
  ]
  const noSkips = noExceptions()

  it("accepts the exclusive trace only in part 1 and runs equivalents and sample in every part", () => {
    assert.deepEqual(
      units.map(({ part, env }) => [
        part,
        env.PORTFOLIO_RUNBOOK_MUTANTS,
        env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX,
        env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL,
      ]),
      [
        ["1/3", "all", "1", "3"],
        ["2/3", "all", "2", "3"],
        ["3/3", "all", "3", "3"],
      ]
    )
    const reports = reportsWith(standard)
    assert.deepEqual(planProblems(jobs, reports, noSkips, [runbookProject]), [])
    const inventory = compileInventory(reports, META, [runbookProject])
    assert.equal(inventory.counts.skipped, 0)
    assert.equal(inventory.counts.todo, 0)
    const exclusiveOutcomes = inventory.outcomes.filter(({ title }) => title === exclusiveTitle)
    assert.equal(exclusiveOutcomes.length, 1)
    assert.equal(exclusiveOutcomes[0]?.status, "passed")
    assert.equal(exclusiveOutcomes[0]?.context.slice, "1/3")
    const distributedOutcomes = inventory.outcomes.filter(({ title }) => title !== exclusiveTitle)
    assert.equal(distributedOutcomes.length, distributed.length * 3)
    assert.ok(exclusiveSkip(runbookProject, makeOutcome("2/3", exclusiveTitle, "skipped")))
    assert.equal(
      exclusiveSkip(runbookProject, makeOutcome("1/3", exclusiveTitle, "skipped")),
      false
    )

    const common = outcome("packages/other.test.ts", "existing", "passed", [], ctx())
    const baseBefore = compileInventory(reportsOf([common]), META, [])
    const current = compileInventory([...reports, ...reportsOf([common])], META, [runbookProject])
    assert.deepEqual(inventoryProblems(baseBefore, current, noSkips), [])
    assert.deepEqual(inventoryProblems(current, current, noSkips), [])
    assert.deepEqual(newSkipped(baseBefore, current), [])
  })

  it("does not let a missing, skipped, or unexecuted slice pass through its siblings", () => {
    const missingSlice = reportsWith((part) => (part === "2/3" ? null : standard(part)))
    assert.match(
      planProblems(jobs, missingSlice, noSkips, [runbookProject]).join("\n"),
      /runbook 2\/3 did not run/
    )

    const missingOutcome = reportsWith((part) =>
      part === "2/3"
        ? standard(part).filter(({ title }) => title !== exclusiveTitle)
        : standard(part)
    )
    assert.match(
      planProblems(jobs, missingOutcome, noSkips, [runbookProject]).join("\n"),
      /missing exclusive test/
    )

    const skippedDistributed = reportsWith((part) =>
      part === "2/3"
        ? standard(part).map((record) =>
            record.title === distributed[0][0] ? { ...record, status: "skipped" } : record
          )
        : standard(part)
    )
    assert.match(
      planProblems(jobs, skippedDistributed, noSkips, [runbookProject]).join("\n"),
      /distributed test .* not executed/
    )
    assert.equal(
      inventoryProblems(
        inv(
          reportsWith((part) => standard(part)).flatMap((report) =>
            report.units.flatMap((unit) => unit.files.flatMap((file) => file.outcomes))
          ),
          "runbook"
        ),
        compileInventory(skippedDistributed, META, [runbookProject]),
        noSkips
      ).some(({ kind }) => kind === "new-skip"),
      true
    )

    const skippedExclusivePart1 = reportsWith((part) =>
      part === "1/3"
        ? standard(part).map((record) =>
            record.title === exclusiveTitle ? { ...record, status: "skipped" } : record
          )
        : standard(part)
    )
    assert.match(
      planProblems(jobs, skippedExclusivePart1, noSkips, [runbookProject]).join("\n"),
      /exclusive test .* did not run/
    )

    const ranExclusivePart2 = reportsWith((part) =>
      part === "2/3"
        ? standard(part).map((record) =>
            record.title === exclusiveTitle ? { ...record, status: "passed" } : record
          )
        : standard(part)
    )
    assert.match(
      planProblems(jobs, ranExclusivePart2, noSkips, [runbookProject]).join("\n"),
      /ran outside its declared parts/
    )

    const missingDistributedOutcome = reportsWith((part) =>
      part === "2/3"
        ? standard(part).filter(({ title }) => title !== distributed[2][0])
        : standard(part)
    )
    assert.match(
      planProblems(jobs, missingDistributedOutcome, noSkips, [runbookProject]).join("\n"),
      /missing in this slice/
    )

    const missingDistributedPart2 = reportsWith((part) =>
      part === "2/3"
        ? standard(part).filter(({ title }) => title !== distributed[2][0])
        : standard(part)
    )
    assert.match(
      planProblems(jobs, missingDistributedPart2, noSkips, [runbookProject]).join("\n"),
      /missing in this slice/
    )

    const allSkipped = reportsWith((part) =>
      standard(part).map((record) =>
        record.title === distributed[1][0] ? { ...record, status: "skipped" } : record
      )
    )
    assert.match(
      planProblems(
        jobs,
        allSkipped,
        noExceptions({
          skips: ["1/3", "2/3", "3/3"].map((slice) => ({
            file: RUNBOOK_FILE,
            groups,
            title: distributed[1][0],
            reason: "declared skip cannot hide a distributed test",
            context: { slice },
          })),
        }),
        [runbookProject]
      ).join("\n"),
      /distributed test .* is not executed in this part/
    )
  })

  it("still rejects a new skip or todo of a distributed test per slice", () => {
    const base = compileInventory(reportsWith(standard), META, [runbookProject])
    const skippedNew = reportsWith((part) =>
      part === "2/3"
        ? [...standard(part), makeOutcome(part, "a brand new skipped case", "skipped")]
        : standard(part)
    )
    assert.equal(
      inventoryProblems(base, compileInventory(skippedNew, META, [runbookProject]), noSkips).some(
        ({ kind, title }) => kind === "new-skip" && title === "a brand new skipped case"
      ),
      true
    )
    const todoNew = reportsWith((part) =>
      part === "2/3"
        ? [...standard(part), makeOutcome(part, "a todo case", "todo")]
        : standard(part)
    )
    assert.equal(
      inventoryProblems(base, compileInventory(todoNew, META, [runbookProject]), noSkips).some(
        ({ kind, title }) => kind === "new-skip" && title === "a todo case"
      ),
      true
    )
  })
})

describe("real runner evidence and stable context dimensions", () => {
  const nodeRun = (directory: string, files: string[], extra: string[] = []): string => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const output = join(directory, `node-${Math.random().toString(16).slice(2)}.jsonl`)
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const result = spawnSync(
      process.execPath,
      [
        "--test",
        "--test-concurrency=1",
        "--test-reporter=./scripts/suite-reporter.mts",
        `--test-reporter-destination=${output}`,
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        ...extra,
        ...files,
      ],
      { cwd: ROOT, env, encoding: "utf8" }
    )
    assert.equal(result.status, 0, result.stderr)
    return readFileSync(output, "utf8")
  }

  it("keeps Node parent test chains when a nested test moves between parents", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-node-parents-"))
    const file = join(directory, "parents.test.mjs")
    try {
      writeFileSync(
        file,
        `import { describe, it } from "node:test"
        describe("suite", () => {
          it("parent A", async (t) => { await t.test("inner", () => {}) })
          it("parent B", async (t) => { await t.test("sibling", () => {}) })
        })`
      )
      const beforeFile = parseNode(nodeRun(directory, [file]), ctx("node"))[0]
      assert.ok(beforeFile)
      writeFileSync(
        file,
        `import { describe, it } from "node:test"
        describe("suite", () => {
          it("parent A", async () => {})
          it("parent B", async (t) => {
            await t.test("inner", () => {})
            await t.test("sibling", () => {})
          })
        })`
      )
      const afterFile = parseNode(nodeRun(directory, [file]), ctx("node"))[0]
      assert.ok(afterFile)
      const identity = (outcome: Outcome) => [outcome.groups, outcome.title, outcome.status]
      assert.deepEqual(beforeFile.outcomes.map(identity), [
        [["suite", "parent A"], "inner", "passed"],
        [["suite"], "parent A", "passed"],
        [["suite", "parent B"], "sibling", "passed"],
        [["suite"], "parent B", "passed"],
      ])
      assert.deepEqual(afterFile.outcomes.map(identity), [
        [["suite"], "parent A", "passed"],
        [["suite", "parent B"], "inner", "passed"],
        [["suite", "parent B"], "sibling", "passed"],
        [["suite"], "parent B", "passed"],
      ])
      const base = inv(beforeFile.outcomes)
      const current = inv(afterFile.outcomes)
      const problems = inventoryProblems(base, current, noExceptions())
      assert.equal(
        problems.some(
          ({ kind, groups, title }) =>
            kind === "removed" &&
            title === "inner" &&
            JSON.stringify(groups) === JSON.stringify(["suite", "parent A"])
        ),
        true
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("does not mistake a test titled with its literal file path for the file marker", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-node-title-"))
    const file = join(directory, "same-name.test.mjs")
    try {
      writeFileSync(
        file,
        `import { it } from "node:test"
        it(import.meta.filename, () => {})`
      )
      const report = parseNode(nodeRun(directory, [file]), ctx("node"))[0]
      assert.ok(report)
      assert.equal(report.outcomes.length, 1)
      assert.equal(report.outcomes[0]?.title, file)
      assert.equal(report.outcomes[0]?.status, "passed")
      assert.equal(report.failures.length, 0)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("captures real Vitest worker project and environment per file, including directives and all-skipped files", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-vitest-evidence-"))
    const relDirectory = directory.slice(ROOT.length + 1)
    const config = join(directory, "vitest.config.mjs")
    const output = join(directory, "result.json")
    const setupFile = join(directory, "setup.jsonl")
    const reporterFile = join(directory, "reporter.jsonl")
    const passFile = join(directory, "pass.test.ts")
    const skippedFile = join(directory, "skipped.test.ts")
    try {
      writeFileSync(
        config,
        `export default { test: { projects: [{ test: {
          name: "evidence", root: ${JSON.stringify(ROOT)},
          include: [${JSON.stringify(`${relDirectory}/*.test.ts`)}],
          environment: "node",
          setupFiles: [${JSON.stringify(join(ROOT, "scripts/suite-vitest-evidence-setup.mts"))}],
        } }] } }\n`
      )
      writeFileSync(
        passFile,
        `// @vitest-environment happy-dom
        import { describe, expect, it } from "vitest"
        describe("group", () => {
          it("passes", () => { expect(1).toBe(1) })
          it.skip("declared skip", () => {})
        })`
      )
      writeFileSync(
        skippedFile,
        `// @vitest-environment node
        import { describe, it } from "vitest"
        describe.skip("all skipped", () => { it("hidden", () => {}) })`
      )
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=development`.trim(),
        PORTFOLIO_SUITE_VITEST_SETUP_EVIDENCE: setupFile,
        PORTFOLIO_SUITE_VITEST_REPORTER_EVIDENCE: reporterFile,
      }
      const result = spawnSync(
        process.execPath,
        [
          join(ROOT, "apps/api/node_modules/vitest/vitest.mjs"),
          "run",
          "--config",
          config,
          "--project",
          "evidence",
          `--outputFile.json=${output}`,
          "--reporter=default",
          "--reporter=json",
          "--reporter=./scripts/suite-vitest-reporter.mts",
          `${relDirectory}/pass.test.ts`,
          `${relDirectory}/skipped.test.ts`,
        ],
        { cwd: ROOT, env, encoding: "utf8" }
      )
      assert.equal(result.status, 0, result.stderr)
      const ev = (path: string): unknown[] =>
        readFileSync(path, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as unknown)
      const evidence: VitestEvidence = { setup: ev(setupFile), reporter: ev(reporterFile) }
      const project: Project = {
        name: "evidence",
        runner: "vitest",
        summary: "",
        include: [`${relDirectory}/*.test.ts`],
        division: { kind: "shards", total: 1 },
        needs: {},
        timeout: 5,
      }
      const unit: Unit = {
        project: "evidence",
        part: "1/1",
        files: [`${relDirectory}/pass.test.ts`, `${relDirectory}/skipped.test.ts`],
        env: {},
      }
      const baseContext = unitContext(project, unit, {})
      const files = parseVitest(readFileSync(output, "utf8"), baseContext, evidence)
      assert.deepEqual(files.map(({ file }) => file).sort(), [
        `${relDirectory}/pass.test.ts`,
        `${relDirectory}/skipped.test.ts`,
      ])
      const allOutcomes = files.flatMap(({ outcomes }) => outcomes)
      assert.equal(
        allOutcomes.find(({ title }) => title === "passes")?.context.workerEnvironment,
        "happy-dom"
      )
      assert.equal(
        allOutcomes.find(({ title }) => title === "hidden")?.context.workerEnvironment,
        "node"
      )
      assert.equal(
        allOutcomes.find(({ title }) => title === "passes")?.context.vitestProject,
        "evidence"
      )
      const skips = [
        {
          file: `${relDirectory}/pass.test.ts`,
          groups: ["group"],
          title: "declared skip",
          reason: "declared",
          context: {
            runner: "vitest" as const,
            environment: [["ASTRO_TELEMETRY_DISABLED", "1"]] as [string, string][],
            vitestProject: "evidence",
            workerEnvironment: "happy-dom",
          },
        },
        {
          file: `${relDirectory}/skipped.test.ts`,
          groups: ["all skipped"],
          title: "hidden",
          reason: "declared",
          context: {
            runner: "vitest" as const,
            environment: [["ASTRO_TELEMETRY_DISABLED", "1"]] as [string, string][],
            vitestProject: "evidence",
            workerEnvironment: "node",
          },
        },
      ]
      const unitReport: UnitReport = {
        project: "evidence",
        part: "1/1",
        exitCode: 0,
        durationMs: 1,
        context: baseContext,
        files,
        evidence: { vitest: evidence },
      }
      assert.deepEqual(unitProblems(unit, unitReport, skips, project, baseContext), [])
      // Missing evidence, duplicate evidence, divergent evidence and wrong project all fail.
      assert.match(
        unitProblems(
          unit,
          {
            ...unitReport,
            evidence: { vitest: { setup: evidence.setup.slice(1), reporter: evidence.reporter } },
          },
          skips,
          project,
          baseContext
        ).join("\n"),
        /missing setup worker environment evidence/
      )
      assert.match(
        unitProblems(
          unit,
          {
            ...unitReport,
            evidence: {
              vitest: {
                setup: [...evidence.setup, ...evidence.setup],
                reporter: evidence.reporter,
              },
            },
          },
          skips,
          project,
          baseContext
        ).join("\n"),
        /duplicate setup evidence|divergent setup evidence/
      )
      const wrongProject = evidence.reporter.map((entry) => ({
        ...(entry as Record<string, unknown>),
        project: "other",
      }))
      assert.match(
        unitProblems(
          unit,
          {
            ...unitReport,
            evidence: { vitest: { setup: evidence.setup, reporter: wrongProject } },
          },
          skips,
          project,
          baseContext
        ).join("\n"),
        /project divergence/
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("records only allowlisted effective environment and PG/project context dimensions", () => {
    const project: Project = {
      name: "db",
      runner: "vitest",
      summary: "",
      include: ["db/*.test.ts"],
      division: { kind: "shards", total: 1 },
      needs: { postgres: true, docker: true },
      timeout: 5,
    }
    const unit: Unit = { project: "db", part: "local", files: ["db/a.test.ts"], env: {} }
    const context = unitContext(project, unit, {
      ASTRO_TELEMETRY_DISABLED: "0",
      SECRET_TOKEN: "do-not-record",
      PORTFOLIO_RUNBOOK_MUTANTS: "all",
    })
    assert.deepEqual(
      contextEnvironment(
        {},
        {
          ASTRO_TELEMETRY_DISABLED: "0",
          SECRET_TOKEN: "do-not-record",
          PORTFOLIO_RUNBOOK_MUTANTS: "all",
        }
      ),
      [["ASTRO_TELEMETRY_DISABLED", "0"]]
    )
    assert.deepEqual(context.environment, [["ASTRO_TELEMETRY_DISABLED", "0"]])
    assert.equal(context.database, "postgres")
    assert.equal(context.vitestProject, "db")
    const nginx = unitContext(
      {
        name: "nginx",
        runner: "node",
        summary: "",
        include: [],
        division: {
          kind: "variants",
          variants: {
            "1.28.3": { PORTFOLIO_NGINX_IMAGE: "nginx-old" },
            "1.29": { PORTFOLIO_NGINX_IMAGE: "nginx-new" },
          },
        },
        needs: { docker: true },
        timeout: 5,
      },
      {
        project: "nginx",
        part: "1.28.3",
        files: [],
        env: { PORTFOLIO_NGINX_IMAGE: "nginx-old", SECRET_TOKEN: "hidden" },
      },
      { PORTFOLIO_RUNBOOK_MUTANTS: "all", ASTRO_TELEMETRY_DISABLED: "1" }
    )
    assert.deepEqual(nginx.environment, [
      ["ASTRO_TELEMETRY_DISABLED", "1"],
      ["PORTFOLIO_NGINX_IMAGE", "nginx-old"],
    ])
    assert.equal(nginx.variant, "1.28.3")
  })

  it("requires resolved Playwright browser evidence for every mode and catches same-name browser swaps", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-pw-evidence-"))
    const saved = {
      report: process.env.PORTFOLIO_E2E_REPORT_DIR,
      mode: process.env.PORTFOLIO_E2E_MODE,
    }
    try {
      process.env.PORTFOLIO_E2E_REPORT_DIR = directory
      process.env.PORTFOLIO_E2E_MODE = "production"
      new PlaywrightEvidenceReporter().onBegin({
        projects: [
          { name: "desktop", use: { browserName: "firefox" } },
          { name: "tablet", use: { defaultBrowserType: "chromium" } },
        ],
      })
      const recorded = JSON.parse(readFileSync(join(directory, "production.evidence"), "utf8"))
      assert.deepEqual(recorded, {
        mode: "production",
        projects: [
          { name: "desktop", browser: "firefox" },
          { name: "tablet", browser: "chromium" },
        ],
      })
      const specFile = "apps/web/e2e/browser.spec.ts"
      const project: Project = {
        name: "e2e",
        runner: "playwright",
        summary: "",
        include: ["apps/web/e2e/*.spec.ts"],
        division: { kind: "shards", total: 1 },
        needs: { install: true, docker: true, browsers: true },
        timeout: 20,
      }
      const unit: Unit = { project: "e2e", part: "1/1", files: [specFile], env: {} }
      const baseContext = unitContext(project, unit, {})
      const documents = PLAYWRIGHT_MODES.map((mode) => ({
        mode,
        json: JSON.stringify({
          suites: [
            {
              title: "browser spec",
              file: "browser.spec.ts",
              specs: [
                {
                  title: "changes browser",
                  tests: [
                    { projectName: "desktop", status: "expected", results: [{ duration: 1 }] },
                  ],
                },
              ],
            },
          ],
        }),
      }))
      const evidenceDocuments: PlaywrightEvidenceDocument[] = PLAYWRIGHT_MODES.map((mode) => ({
        mode,
        evidence: {
          mode,
          projects: [
            { name: "desktop", browser: "firefox" },
            { name: "tablet", browser: "chromium" },
          ],
        },
      }))
      const files = parsePlaywright(documents, "apps/web/e2e", baseContext, evidenceDocuments)
      assert.deepEqual(
        files[0]?.outcomes.map(({ context }) => [context.mode, context.project, context.browser]),
        PLAYWRIGHT_MODES.map((mode) => [mode, "desktop", "firefox"])
      )
      const report: UnitReport = {
        project: "e2e",
        part: "1/1",
        exitCode: 0,
        durationMs: 1,
        context: baseContext,
        files,
        evidence: { playwright: { documents: evidenceDocuments } },
      }
      assert.deepEqual(unitProblems(unit, report, [], project, baseContext), [])
      assert.match(
        unitProblems(
          unit,
          { ...report, evidence: { playwright: { documents: evidenceDocuments.slice(1) } } },
          [],
          project,
          baseContext
        ).join("\n"),
        /missing Playwright evidence for mode production/
      )
      const swapped = evidenceDocuments.map((document) =>
        document.mode === "preview"
          ? {
              mode: document.mode,
              evidence: {
                mode: "preview",
                projects: [
                  { name: "desktop", browser: "chromium" },
                  { name: "tablet", browser: "chromium" },
                ],
              },
            }
          : document
      )
      assert.match(
        unitProblems(
          unit,
          { ...report, evidence: { playwright: { documents: swapped } } },
          [],
          project,
          baseContext
        ).join("\n"),
        /unexpected context/
      )
    } finally {
      if (saved.report === undefined) delete process.env.PORTFOLIO_E2E_REPORT_DIR
      else process.env.PORTFOLIO_E2E_REPORT_DIR = saved.report
      if (saved.mode === undefined) delete process.env.PORTFOLIO_E2E_MODE
      else process.env.PORTFOLIO_E2E_MODE = saved.mode
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("links the real root Vitest config for process, records its worker evidence and drives unitProblems", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-process-evidence-"))
    const output = join(directory, "report.json")
    const setupFile = join(directory, "setup.jsonl")
    const reporterFile = join(directory, "reporter.jsonl")
    const target = "packages/db/src/testing/server-log.test.ts"
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=development`.trim(),
      PORTFOLIO_SUITE_VITEST_SETUP_EVIDENCE: setupFile,
      PORTFOLIO_SUITE_VITEST_REPORTER_EVIDENCE: reporterFile,
    }
    Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
    try {
      const result = spawnSync(
        process.execPath,
        [
          join(ROOT, "apps/api/node_modules/vitest/vitest.mjs"),
          "run",
          "--config",
          "vitest.config.mts",
          "--project",
          "process",
          `--outputFile.json=${output}`,
          "--reporter=default",
          "--reporter=json",
          "--reporter=./scripts/suite-vitest-reporter.mts",
          target,
        ],
        { cwd: ROOT, env, encoding: "utf8" }
      )
      assert.equal(result.status, 0, result.stderr)
      const evidence: VitestEvidence = {
        setup: readFileSync(setupFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as unknown),
        reporter: readFileSync(reporterFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as unknown),
      }
      assert.equal(evidence.setup.length, 1)
      assert.deepEqual(evidence.setup[0], {
        testPath: join(ROOT, target),
        environment: "node",
      })
      assert.deepEqual(evidence.reporter[0], {
        moduleId: join(ROOT, target),
        project: "process",
      })
      const project = PROJECTS.find(({ name }) => name === "process")
      assert.ok(project)
      const unit: Unit = { project: "process", part: "local", files: [target], env: {} }
      const baseContext = unitContext(project, unit, {})
      const rawReport = readFileSync(output, "utf8")
      const reportJson = JSON.parse(rawReport) as {
        numPassedTests?: unknown
        numFailedTests?: unknown
      }
      assert.ok(
        typeof reportJson.numPassedTests === "number" &&
          Number.isSafeInteger(reportJson.numPassedTests) &&
          reportJson.numPassedTests > 0
      )
      assert.equal(reportJson.numFailedTests, 0)
      const files = parseVitest(rawReport, baseContext, evidence)
      assert.equal(files.length, 1)
      const outcomes = files[0]?.outcomes ?? []
      assert.ok(outcomes.length > 0)
      assert.equal(outcomes.length, reportJson.numPassedTests)
      assert.ok(outcomes.every(({ status }) => status === "passed"))
      assert.ok(
        outcomes.every(
          ({ context }) =>
            context.vitestProject === "process" && context.workerEnvironment === "node"
        )
      )
      const report: UnitReport = {
        project: "process",
        part: "local",
        exitCode: 0,
        durationMs: 1,
        context: baseContext,
        files,
        evidence: { vitest: evidence },
      }
      assert.deepEqual(unitProblems(unit, report, [], project, baseContext), [])
      // The real report without setup evidence must fail the CI gate, not only runLocal exit code.
      const missingSetup = unitProblems(
        unit,
        { ...report, evidence: { vitest: { setup: [], reporter: evidence.reporter } } },
        [],
        project,
        baseContext
      ).join("\n")
      assert.match(
        missingSetup,
        new RegExp(`missing setup worker environment evidence for ${target}`)
      )
      const missingAll = unitProblems(
        unit,
        { ...report, evidence: undefined },
        [],
        project,
        baseContext
      ).join("\n")
      assert.match(missingAll, /missing Vitest worker evidence for project process/)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
