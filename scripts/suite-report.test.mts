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
  type RemovalDeclaration,
  runbookProject,
  RUNBOOK_FILE,
  type Unit,
} from "./suite-projects.mts"
import {
  compileInventory,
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
  type FileReport,
  type JobReport,
  type Outcome,
  type UnitReport,
} from "./suite-report.mts"
import { ROOT } from "./suite-projects.mts"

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

  it("authorizes one transition only and never reuses an old declaration", () => {
    const present = inv(xOutcome())
    const absent = inv([plain("other.test.ts", "stays")])
    const currentPresent = inv([...xOutcome(), plain("other.test.ts", "stays")])
    const first = inventoryProblems(present, absent, noExceptions({ removals: [declaration] }))
    assert.deepEqual(first, [])
    const maintenance = inventoryProblems(
      absent,
      absent,
      noExceptions({ removals: [declaration] }),
      [declaration]
    )
    assert.deepEqual(kinds(maintenance), ["expired-removal"])
    const cleaned = inventoryProblems(absent, absent, noExceptions(), [declaration])
    assert.deepEqual(cleaned, [])
    const returned = inventoryProblems(absent, currentPresent, noExceptions(), [declaration])
    assert.deepEqual(returned, [])
    const maintaining = inventoryProblems(currentPresent, currentPresent, noExceptions(), [
      declaration,
    ])
    assert.deepEqual(kinds(maintaining), [])
    const unused = inventoryProblems(
      currentPresent,
      currentPresent,
      noExceptions({ removals: [declaration] }),
      [declaration]
    )
    assert.deepEqual(kinds(unused), ["expired-removal"])
    const again = inventoryProblems(
      currentPresent,
      absent,
      noExceptions({ removals: [declaration] }),
      [declaration]
    )
    assert.deepEqual(kinds(again), ["expired-removal", "removed"])
    const fresh = inventoryProblems(
      currentPresent,
      absent,
      noExceptions({ removals: [declaration] }),
      []
    )
    assert.deepEqual(fresh, [])
    const withoutNew = inventoryProblems(currentPresent, absent, noExceptions(), [declaration])
    assert.deepEqual(kinds(withoutNew), ["removed"])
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
  const makeOutcome = (part: string, title: string, status: OutcomeStatus): Outcome =>
    outcome(RUNBOOK_FILE, title, status, groups, sliceContexts[part] ?? makeContext("vitest"))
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
