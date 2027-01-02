import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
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
  RUNBOOK_PARTS,
  type Unit,
} from "./suite-projects.mts"
import {
  compileInventory,
  contextEnvironment,
  contextKey,
  contextMatches,
  displayIdentity,
  exactInventoryProblems,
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
import { LEFT_OUT } from "./suite-output.mts"
import suiteReporter from "./suite-reporter.mts"
import * as suiteRun from "./suite-run.mts"
import {
  openDiagnosticRun,
  OUTPUT_ENV,
  REPORTS_ENV,
  RUN_ENV,
  safeEnvironment,
} from "./suite-playwright-privacy.mts"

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

  it("captures skipped/todo suites with a green sibling and rejects them unless declared", async () => {
    const { directory, file, rel } = fixture(
      "skip.test.mjs",
      `import { describe, it } from "node:test"
      describe("outer", () => {
        it("green sibling", () => {})
        it.skip("skipped test", () => {})
        it.todo("todo test")
      })
      describe.skip("skipped suite", () => { it("hidden", () => {}) })
      it("dynamic skip empty", (t) => { t.skip("") })
      it("dynamic todo empty", (t) => { t.todo("") })
      describe("suite skip empty", { skip: "" }, () => {})
      describe("suite todo empty", { todo: "" }, () => {})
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
      for (const [title, status] of [
        ["dynamic skip empty", "skipped"],
        ["dynamic todo empty", "todo"],
        ["suite skip empty", "skipped"],
        ["suite todo empty", "todo"],
      ] as const) {
        const outcome = report.outcomes.find((entry) => entry.title === title)
        assert.ok(outcome, title)
        assert.equal(outcome.status, status, title)
        assert.deepEqual(outcome.groups, [], title)
      }
      assert.ok(
        report.outcomes.some(
          ({ groups, title }) => groups.includes("__proto__") && title === "toString"
        )
      )
      // Node 26 sends empty strings for empty skip/todo messages; false is not a skip/todo.
      const emitted: { name: string; kind: string; status: string }[] = []
      const events = [
        { name: "test skip false", kind: "test", skip: false, todo: false },
        { name: "test todo false", kind: "test", skip: false, todo: false },
        { name: "suite skip false", kind: "suite", skip: false, todo: false },
        { name: "test skip empty", kind: "test", skip: "", todo: undefined },
        { name: "test todo empty", kind: "test", skip: undefined, todo: "" },
        { name: "suite skip empty", kind: "suite", skip: "", todo: undefined },
        { name: "suite todo empty", kind: "suite", skip: undefined, todo: "" },
      ]
      for await (const line of suiteReporter(
        (async function* () {
          for (const event of events) {
            yield {
              type: "test:pass",
              data: {
                name: event.name,
                file: "flags.test.mjs",
                entryFile: "flags.test.mjs",
                nesting: 0,
                skip: event.skip,
                todo: event.todo,
                details: { type: event.kind, duration_ms: 1 },
              },
            }
          }
          yield {
            type: "test:pass",
            data: {
              name: "empty.test.mjs",
              file: "empty.test.mjs",
              nesting: 0,
              details: { type: "test", duration_ms: 1 },
            },
          }
        })()
      )) {
        const parsed = JSON.parse(line) as { name: string; kind: string; status: string }
        if (parsed.kind === "file") continue
        emitted.push({ name: parsed.name, kind: parsed.kind, status: parsed.status })
      }
      assert.deepEqual(
        emitted.map(({ name, kind, status }) => [name, kind, status]),
        [
          ["test skip false", "test", "passed"],
          ["test todo false", "test", "passed"],
          ["suite skip false", "suite", "passed"],
          ["test skip empty", "test", "skipped"],
          ["test todo empty", "test", "todo"],
          ["suite skip empty", "suite", "skipped"],
          ["suite todo empty", "suite", "todo"],
        ]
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
      for (const title of [
        "skipped suite",
        "todo test",
        "dynamic skip empty",
        "dynamic todo empty",
        "suite skip empty",
        "suite todo empty",
      ]) {
        assert.match(undeclared.join("\n"), new RegExp(title))
      }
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
        declared("dynamic skip empty"),
        declared("dynamic todo empty"),
        declared("suite skip empty"),
        declared("suite todo empty"),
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
      for (const [title, status] of [
        ["dynamic skip empty", "skipped"],
        ["dynamic todo empty", "todo"],
        ["suite skip empty", "skipped"],
        ["suite todo empty", "todo"],
      ] as const) {
        assert.equal(
          inventory.outcomes.find((outcome) => outcome.title === title)?.status,
          status,
          title
        )
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("ignores the synthetic empty-file pass marker and preserves real path-like titles and import failures", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-empty-node-"))
    const rel = (file: string) => file.slice(ROOT.length + 1)
    const empty = join(directory, "empty.test.mjs")
    const real = join(directory, "real.test.mjs")
    const helper = join(directory, "title-helper.mjs")
    const helperTest = join(directory, "helper.test.mjs")
    const fail = join(directory, "fail.test.mjs")
    const other = join(directory, "other.test.mjs")
    try {
      writeFileSync(
        empty,
        `import { it } from "node:test"
        if (false) it("never", () => {})`
      )
      writeFileSync(
        real,
        `import { it } from "node:test"
        it(import.meta.filename, () => {})`
      )
      writeFileSync(
        helper,
        `import { it } from "node:test"
        export const define = (title) => { it(title, () => {}) }`
      )
      writeFileSync(
        helperTest,
        `import { define } from "./title-helper.mjs"
        define(import.meta.filename)`
      )
      writeFileSync(fail, `throw new Error("import boom")`)
      writeFileSync(
        other,
        `import { it } from "node:test"
        it("other file", () => {})`
      )
      const context = makeContext("node")
      assert.deepEqual(parseNode(runNode(directory, [empty]).lines, context), [])
      for (const order of [
        [empty, real],
        [real, empty],
      ]) {
        const reports = parseNode(runNode(directory, order).lines, context)
        assert.equal(reports.length, 1)
        assert.equal(reports[0]?.file, rel(real))
        assert.deepEqual(
          reports[0]?.outcomes.map(({ title, status }) => [title, status]),
          [[real, "passed"]]
        )
        assert.equal(reports[0]?.failures.length, 0)
      }
      const helperReport = parseNode(runNode(directory, [helperTest]).lines, context)[0]
      assert.ok(helperReport)
      assert.deepEqual(
        helperReport.outcomes.map(({ title, status }) => [title, status]),
        [[helperTest, "passed"]]
      )
      const project = {
        name: "rules",
        runner: "node",
        summary: "",
        include: [`${rel(directory)}/*.test.mjs`],
        division: { kind: "shards", total: 1 },
        needs: {},
        timeout: 5,
      } as Project
      const files = [rel(empty), rel(real)]
      const unit: Unit = { project: "rules", part: "1/1", files, env: {} }
      const reports = parseNode(runNode(directory, [empty, real]).lines, context)
      const unitReport: UnitReport = {
        project: "rules",
        part: "1/1",
        exitCode: 0,
        durationMs: 1,
        context,
        files: reports,
      }
      assert.match(
        unitProblems(unit, unitReport, [], project, context).join("\n"),
        new RegExp(`${rel(empty).replaceAll(".", "\\.")} did not run`)
      )
      const baseFiles = parseNode(runNode(directory, [real]).lines, context)
      const base = compileInventory(
        [
          {
            job: "rules",
            units: [
              {
                ...unitReport,
                files: baseFiles,
              },
            ],
          },
        ],
        META,
        [project]
      )
      const currentFiles = parseNode(runNode(directory, [empty, other]).lines, context)
      assert.deepEqual(
        currentFiles.map(({ file }) => file),
        [rel(other)]
      )
      const current = compileInventory(
        [
          {
            job: "rules",
            units: [
              {
                ...unitReport,
                files: currentFiles,
              },
            ],
          },
        ],
        META,
        [project]
      )
      assert.ok(
        inventoryProblems(base, current, noExceptions()).some(
          ({ kind, title }) => kind === "removed" && title === real
        )
      )
      // An import failure has no entryFile and no per-file summary; it stays a failure of its own
      // file and never becomes an outcome of the following file.
      const failed = parseNode(runNode(directory, [fail, real]).lines, context)
      const failedFile = failed.find(({ file }) => file === rel(fail))
      const realFile = failed.find(({ file }) => file === rel(real))
      assert.ok(failedFile)
      assert.equal(failedFile.outcomes[0]?.status, "failed")
      assert.ok(failedFile.failures.length > 0)
      assert.ok(realFile)
      assert.deepEqual(
        realFile.outcomes.map(({ title, status }) => [title, status]),
        [[real, "passed"]]
      )
      assert.equal(realFile.failures.length, 0)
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
    const cases = [
      {
        groups: ["A"],
        title: "B",
        fails: false,
        attempts: 1,
        retry: 0,
        repeats: 0,
        repeatCount: 0,
      },
      { groups: [], title: "A B", fails: false, attempts: 1, retry: 0, repeats: 0, repeatCount: 0 },
      {
        groups: ["A"],
        title: "skipped",
        fails: false,
        attempts: 0,
        retry: 0,
        repeats: 0,
        repeatCount: 0,
      },
      {
        groups: ["A"],
        title: "todo",
        fails: false,
        attempts: 0,
        retry: 0,
        repeats: 0,
        repeatCount: 0,
      },
    ].map((entry) => ({
      moduleId: join(ROOT, "a.test.ts"),
      project: "evidence",
      ...entry,
    }))
    const report = parseVitest(json, ctx(), {
      setup: [],
      reporter: [],
      cases,
    })[0]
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
    const marker = "portfolio.e2e.effective-browser"
    const suite = (title: string, tests: { project: string; browser?: string }[]) => ({
      title,
      file: "rum.spec.ts",
      specs: [
        {
          title,
          tests: tests.map(({ project, browser = "chromium" }) => ({
            projectName: project,
            status: "expected",
            expectedStatus: "passed",
            annotations: [{ type: marker, description: browser }],
            results: [{ status: "passed", retry: 0, duration: 1 }],
          })),
        },
      ],
    })
    const doc = (mode: string, suites: unknown[]) => ({ mode, json: JSON.stringify({ suites }) })
    const documents = PLAYWRIGHT_MODES.map((mode) =>
      doc(
        mode,
        mode === "production"
          ? [
              suite("same title", [
                { project: "desktop", browser: "chromium" },
                { project: "tablet", browser: "firefox" },
              ]),
            ]
          : [suite("same title", [{ project: "desktop", browser: "chromium" }])]
      )
    )
    const evidence: PlaywrightEvidenceDocument[] = PLAYWRIGHT_MODES.map((mode) => {
      const tests =
        mode === "production"
          ? [
              { project: "desktop", browser: "chromium" },
              { project: "tablet", browser: "firefox" },
            ]
          : [{ project: "desktop", browser: "chromium" }]
      return {
        mode,
        evidence: {
          mode,
          occurrences: tests.map(({ project, browser }) => ({
            file: "apps/web/e2e/rum.spec.ts",
            groups: [],
            title: "same title",
            project,
            browser,
          })),
        },
      }
    })
    const reports = parsePlaywright(documents, "apps/web/e2e", makeContext("playwright"), evidence)
    const outcomes = reports[0]?.outcomes ?? []
    assert.equal(outcomes.length, 5)
    assert.deepEqual(
      outcomes.map(({ context }) => [context.mode, context.project, context.browser]),
      [
        ["production", "desktop", "chromium"],
        ["production", "tablet", "firefox"],
        ["preview", "desktop", "chromium"],
        ["isolated", "desktop", "chromium"],
        ["development", "desktop", "chromium"],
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
      groups: [],
      title: "same title",
      reason: "viewport",
      context: { mode: "production", project: "tablet", browser: "firefox" as const },
    }
    assert.equal(contextMatches(skipTablet.context, outcomes[1]?.context ?? ctx()), true)
    assert.equal(contextMatches(skipTablet.context, outcomes[0]?.context ?? ctx()), false)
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
    // Each project of the images names its own command and the state that it reads.
    for (const [project, spec, command] of [
      ["e2e", "apps/web/e2e/x.spec.ts", "pnpm test:e2e"],
      ["test-image", "apps/web/e2e-content/x.spec.ts", "pnpm test:test-image"],
      [
        "test-image-runtime",
        "infra/docker/test/test-image/x.test.mts",
        "pnpm test infra/docker/test/test-image/x.test.mts",
      ],
    ] as const) {
      const failed = reportsOf(
        [outcome(spec, "fails", "failed", ["group"], ctx("node"))],
        project,
        "1/1",
        ctx("node")
      )
      const needed = `PORTFOLIO_RELEASE_IMAGE_STATE=<file> ${command}`
      assert.ok(renderReport(failed).includes(needed), project)
    }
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
    timeout: runbookProject.timeout,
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
                  cases: records.map((record) => ({
                    moduleId: join(ROOT, RUNBOOK_FILE),
                    project: "runbook",
                    groups: [...record.groups],
                    title: record.title,
                    fails: false,
                    attempts: record.status === "passed" || record.status === "failed" ? 1 : 0,
                    retry: 0,
                    repeats: 0,
                    repeatCount: 0,
                  })),
                },
              },
            },
          ],
        },
      ]
    })
  const standard = (part: string): Outcome[] => [
    makeOutcome(part, exclusiveTitle, part === "1/12" ? "passed" : "skipped"),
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
      Array.from({ length: RUNBOOK_PARTS }, (_, at) => [
        `${at + 1}/${RUNBOOK_PARTS}`,
        "all",
        String(at + 1),
        String(RUNBOOK_PARTS),
      ])
    )
    const reports = reportsWith(standard)
    assert.deepEqual(planProblems(jobs, reports, noSkips, [runbookProject]), [])
    const inventory = compileInventory(reports, META, [runbookProject])
    assert.equal(inventory.counts.skipped, 0)
    assert.equal(inventory.counts.todo, 0)
    const exclusiveOutcomes = inventory.outcomes.filter(({ title }) => title === exclusiveTitle)
    assert.equal(exclusiveOutcomes.length, 1)
    assert.equal(exclusiveOutcomes[0]?.status, "passed")
    assert.equal(exclusiveOutcomes[0]?.context.slice, "1/12")
    const distributedOutcomes = inventory.outcomes.filter(({ title }) => title !== exclusiveTitle)
    assert.equal(distributedOutcomes.length, distributed.length * RUNBOOK_PARTS)
    assert.ok(exclusiveSkip(runbookProject, makeOutcome("2/12", exclusiveTitle, "skipped")))
    assert.equal(
      exclusiveSkip(runbookProject, makeOutcome("1/12", exclusiveTitle, "skipped")),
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
    const missingSlice = reportsWith((part) => (part === "2/12" ? null : standard(part)))
    assert.match(
      planProblems(jobs, missingSlice, noSkips, [runbookProject]).join("\n"),
      /runbook 2\/12 did not run/
    )

    const [again] = reportsWith((part) => (part === "12/12" ? standard(part) : null))
    assert.ok(again)
    assert.match(
      planProblems(jobs, [...reportsWith(standard), again], noSkips, [runbookProject]).join("\n"),
      /runbook 12\/12 ran more than once/
    )

    const missingOutcome = reportsWith((part) =>
      part === "2/12"
        ? standard(part).filter(({ title }) => title !== exclusiveTitle)
        : standard(part)
    )
    assert.match(
      planProblems(jobs, missingOutcome, noSkips, [runbookProject]).join("\n"),
      /missing exclusive test/
    )

    const skippedDistributed = reportsWith((part) =>
      part === "2/12"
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
      part === "1/12"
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
      part === "2/12"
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
      part === "2/12"
        ? standard(part).filter(({ title }) => title !== distributed[2][0])
        : standard(part)
    )
    assert.match(
      planProblems(jobs, missingDistributedOutcome, noSkips, [runbookProject]).join("\n"),
      /missing in this slice/
    )

    const missingDistributedPart2 = reportsWith((part) =>
      part === "2/12"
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
          skips: units.map(({ part: slice }) => ({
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
      part === "2/12"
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
      part === "2/12"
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

  it("takes no part with two digits for the first one or for another", () => {
    const problemsWith = (reports: JobReport[]): string[] =>
      planProblems(jobs, reports, noSkips, [runbookProject])
    const only = (part: string, change: (records: Outcome[]) => Outcome[]): JobReport[] =>
      reportsWith((one) => (one === part ? change(standard(one)) : standard(one)))
    const nameOf = (title: string): string => displayIdentity(makeOutcome("1/12", title, "passed"))
    // What each damage says of its part, and what it says of the file, which names no part.
    const damages: [(records: Outcome[]) => Outcome[], string, string[]][] = [
      [
        (records) => records.map((record) => ({ ...record, status: "passed" })),
        "ran outside its declared parts",
        [],
      ],
      [(records) => records.slice(1), "missing exclusive test", []],
      [(records) => records.slice(0, -1), "is missing in this slice", []],
      [
        (records) =>
          records.map((record, at) => (at === 1 ? { ...record, status: "skipped" } : record)),
        "is not executed in this part",
        [`${RUNBOOK_FILE} skipped "${nameOf(distributed[0][0])}" without a declared reason`],
      ],
    ]
    for (const part of ["10/12", "11/12", "12/12"]) {
      // Only the slice tells its context from the one of the first part.
      assert.deepEqual(sliceContexts[part], { ...sliceContexts["1/12"], slice: part })
      assert.ok(exclusiveSkip(runbookProject, makeOutcome(part, exclusiveTitle, "skipped")), part)
      // The parts that did their work are not blamed for the one that did not.
      const notOfPart = (problems: string[]): string[] =>
        problems.filter(
          (text) => !text.startsWith(`runbook ${part}: `) && !text.startsWith(`runbook ${part} `)
        )
      const absent = problemsWith(reportsWith((one) => (one === part ? null : standard(one))))
      assert.equal(absent.filter((text) => text === `runbook ${part} did not run`).length, 1)
      assert.deepEqual(notOfPart(absent), [])
      // Every test that did not run there is told by its name.
      assert.ok(
        absent.includes(`runbook ${part}: missing exclusive test "${nameOf(exclusiveTitle)}"`)
      )
      for (const [title] of distributed) {
        assert.ok(
          absent.includes(`runbook ${part}: test "${nameOf(title)}" is missing in this slice`),
          `${part} ${title}`
        )
      }
      const [again] = reportsWith((one) => (one === part ? standard(one) : null))
      assert.ok(again)
      assert.deepEqual(problemsWith([...reportsWith(standard), again]), [
        `runbook ${part} ran more than once`,
      ])
      for (const [change, reason, ofFile] of damages) {
        const found = problemsWith(only(part, change))
        assert.ok(
          found.some((text) => text.includes(reason)),
          `${part} ${reason}: ${found.join("; ")}`
        )
        assert.deepEqual(notOfPart(found), ofFile)
      }
    }
    // The trace belongs to the first part, and not to the ones whose number begins like it.
    const moved = reportsWith((part) =>
      standard(part).map((record) =>
        record.title === exclusiveTitle
          ? { ...record, status: part === "11/12" ? "passed" : "skipped" }
          : record
      )
    )
    const found = problemsWith(moved).join("\n")
    assert.match(found, /^runbook 1\/12: exclusive test .* did not run$/m)
    assert.match(found, /^runbook 11\/12: exclusive test .* ran outside its declared parts$/m)
  })
})

// The real sources in a repository of their own, with the installed packages of this checkout.
const copyCheckout = (root: string): void => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
  )
  const git = (cwd: string, ...args: string[]): string => {
    const result = spawnSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  mkdirSync(root, { recursive: true })
  const listed = git(ROOT, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
  for (const file of listed.split("\0").filter(Boolean)) {
    const source = join(ROOT, file)
    if (!existsSync(source)) continue
    const target = join(root, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target)
  }
  git(root, "init", "--quiet", "--initial-branch=main")
  for (const modules of [
    "node_modules",
    "apps/web/node_modules",
    "apps/api/node_modules",
    "packages/access/node_modules",
  ]) {
    const source = join(ROOT, modules)
    if (existsSync(source)) symlinkSync(source, join(root, modules), "dir")
  }
}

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
    const caseFile = join(directory, "cases.jsonl")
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
        PORTFOLIO_SUITE_VITEST_CASE_EVIDENCE: caseFile,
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
      const evidence: VitestEvidence = {
        setup: ev(setupFile),
        reporter: ev(reporterFile),
        cases: ev(caseFile),
      }
      assert.equal(evidence.cases.length, 3)
      assert.ok(
        evidence.cases.every((entry) => {
          const item = entry as Record<string, unknown>
          return (
            item.fails === false &&
            item.retry === 0 &&
            item.repeats === 0 &&
            item.repeatCount === 0 &&
            item.attempts === (item.title === "passes" ? 1 : 0)
          )
        })
      )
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
            evidence: {
              vitest: {
                setup: evidence.setup.slice(1),
                reporter: evidence.reporter,
                cases: evidence.cases,
              },
            },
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
                cases: evidence.cases,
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
            evidence: {
              vitest: {
                setup: evidence.setup,
                reporter: wrongProject,
                cases: evidence.cases,
              },
            },
          },
          skips,
          project,
          baseContext
        ).join("\n"),
        /project divergence/
      )
      // Reopened report gate: retry evidence and absent/invalid attempt evidence are refused even
      // after the run artifact is read back from disk.
      const retryCase = {
        ...(evidence.cases.find(
          (entry) => (entry as Record<string, unknown>).title === "passes"
        ) as Record<string, unknown>),
        attempts: 2,
        retry: 1,
      }
      assert.match(
        unitProblems(
          unit,
          {
            ...unitReport,
            evidence: {
              vitest: {
                setup: evidence.setup,
                reporter: evidence.reporter,
                cases: evidence.cases.map((entry) =>
                  (entry as Record<string, unknown>).title === "passes" ? retryCase : entry
                ),
              },
            },
          },
          skips,
          project,
          baseContext
        ).join("\n"),
        /Vitest retry is not authorized/
      )
      const { attempts: _attempts, ...absentAttempts } = retryCase
      void _attempts
      assert.match(
        unitProblems(
          unit,
          {
            ...unitReport,
            evidence: {
              vitest: {
                setup: evidence.setup,
                reporter: evidence.reporter,
                cases: evidence.cases.map((entry) =>
                  (entry as Record<string, unknown>).title === "passes" ? absentAttempts : entry
                ),
              },
            },
          },
          skips,
          project,
          baseContext
        ).join("\n"),
        /Vitest test-case evidence .* is malformed/
      )
      assert.match(
        unitProblems(
          unit,
          {
            ...unitReport,
            evidence: {
              vitest: {
                setup: evidence.setup,
                reporter: evidence.reporter,
                cases: evidence.cases.map((entry) =>
                  (entry as Record<string, unknown>).title === "passes"
                    ? { ...retryCase, attempts: 0, retry: 0 }
                    : entry
                ),
              },
            },
          },
          skips,
          project,
          baseContext
        ).join("\n"),
        /invalid Vitest attempts evidence/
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

  it("requires per-occurrence Playwright browser evidence for every mode and catches duplicates, swaps and missing modes", () => {
    const marker = "portfolio.e2e.effective-browser"
    const specFile = "apps/web/e2e/theme.spec.ts"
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
            file: "theme.spec.ts",
            specs: [
              {
                title: "changes browser",
                tests: [
                  {
                    projectName: "desktop",
                    status: "expected",
                    expectedStatus: "passed",
                    annotations: [{ type: marker, description: "firefox" }],
                    results: [{ status: "passed", retry: 0, duration: 1 }],
                  },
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
        occurrences: [
          {
            file: specFile,
            groups: [],
            title: "changes browser",
            project: "desktop",
            browser: "firefox",
          },
        ],
      },
    }))
    const files = parsePlaywright(documents, "apps/web/e2e", baseContext, evidenceDocuments)
    assert.deepEqual(
      files[0]?.outcomes.map(({ context }) => [context.mode, context.project, context.browser]),
      PLAYWRIGHT_MODES.map((mode) => [mode, "desktop", "firefox"])
    )
    // A project may declare fewer modes, and then the others are not only missing: they are refused.
    const isolated: Project = {
      ...project,
      playwright: {
        entry: "scripts/other.mts",
        directory: "apps/web/e2e",
        modes: ["isolated"],
      },
    }
    const only = <T extends { mode: string }>(items: readonly T[]) =>
      items.filter(({ mode }) => mode === "isolated")
    const parseIsolated = (
      own: typeof documents,
      proof: PlaywrightEvidenceDocument[]
    ): UnitReport["files"] =>
      parsePlaywright(own, "apps/web/e2e", baseContext, proof, isolated.playwright?.modes)
    const isolatedReport: UnitReport = {
      project: "e2e",
      part: "1/1",
      exitCode: 0,
      durationMs: 1,
      context: baseContext,
      files: parseIsolated(only(documents), only(evidenceDocuments)),
      evidence: { playwright: { documents: only(evidenceDocuments) } },
    }
    assert.deepEqual(unitProblems(unit, isolatedReport, [], isolated, baseContext), [])
    assert.throws(
      () => parseIsolated(documents, evidenceDocuments),
      /unexpected Playwright evidence mode/
    )
    assert.throws(
      () => parseIsolated(documents, only(evidenceDocuments)),
      /unexpected or malformed JSON mode/
    )
    assert.throws(() => parseIsolated([], only(evidenceDocuments)), /JSON is missing/)
    // The project of the release keeps its four.
    assert.ok(
      unitProblems(unit, isolatedReport, [], project, baseContext).some((problem) =>
        /mode production produced no results/.test(problem)
      )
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
    assert.throws(
      () => parsePlaywright(documents.slice(1), "apps/web/e2e", baseContext, evidenceDocuments),
      /missing JSON for mode production/
    )
    assert.throws(
      () => parsePlaywright(documents, "apps/web/e2e", baseContext, evidenceDocuments.slice(1)),
      /missing Playwright evidence for mode production/
    )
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
    // Removing all outcomes of one mode is not hidden by the other modes.
    const withoutPreview = {
      ...report,
      files: files.map((file) => ({
        ...file,
        outcomes: file.outcomes.filter((outcome) => outcome.context.mode !== "preview"),
      })),
    }
    const missingMode = unitProblems(unit, withoutPreview, [], project, baseContext).join("\n")
    assert.match(missingMode, /Playwright mode preview produced no results/)
    assert.match(missingMode, /unexpected Playwright evidence/)
    const job: Job = {
      name: "images",
      units: [unit],
      install: true,
      docker: true,
      postgres: false,
      postgresImage: true,
      timeout: 20,
    }
    assert.match(
      planProblems([job], [{ job: "images", units: [withoutPreview] }], noExceptions(), [
        project,
      ]).join("\n"),
      /Playwright mode preview produced no results/
    )
    // A same-name browser swap in the evidence no longer matches the execution proof.
    const swapped = evidenceDocuments.map((document) =>
      document.mode === "preview"
        ? {
            mode: document.mode,
            evidence: {
              mode: "preview",
              occurrences: [
                {
                  file: specFile,
                  groups: [],
                  title: "changes browser",
                  project: "desktop",
                  browser: "chromium",
                },
              ],
            },
          }
        : document
    )
    const swapProblems = unitProblems(
      unit,
      { ...report, evidence: { playwright: { documents: swapped } } },
      [],
      project,
      baseContext
    ).join("\n")
    assert.match(swapProblems, /missing Playwright occurrence evidence.*browser firefox/)
    assert.match(swapProblems, /unexpected Playwright evidence.*browser chromium/)
    // Extra and duplicate evidence occurrences fail closed.
    const extra = evidenceDocuments.map((document) =>
      document.mode === "isolated"
        ? {
            mode: document.mode,
            evidence: {
              mode: "isolated",
              occurrences: [
                ...((document.evidence as { occurrences: unknown[] }).occurrences ?? []),
                {
                  file: specFile,
                  groups: [],
                  title: "extra",
                  project: "desktop",
                  browser: "chromium",
                },
              ],
            },
          }
        : document
    )
    assert.match(
      unitProblems(
        unit,
        { ...report, evidence: { playwright: { documents: extra } } },
        [],
        project,
        baseContext
      ).join("\n"),
      /unexpected Playwright evidence/
    )
    const duplicate = evidenceDocuments.map((document) =>
      document.mode === "development"
        ? {
            mode: document.mode,
            evidence: {
              mode: "development",
              occurrences: [
                ...((document.evidence as { occurrences: unknown[] }).occurrences ?? []),
                ...((document.evidence as { occurrences: unknown[] }).occurrences ?? []),
              ],
            },
          }
        : document
    )
    assert.match(
      unitProblems(
        unit,
        { ...report, evidence: { playwright: { documents: duplicate } } },
        [],
        project,
        baseContext
      ).join("\n"),
      /duplicate Playwright evidence/
    )
  })

  it("rejects Playwright expected failures, missing results, unexpected/interrupted statuses, retries and bad proof", () => {
    const marker = "portfolio.e2e.effective-browser"
    const specFile = "apps/web/e2e/theme.spec.ts"
    const make = (test: Record<string, unknown>) => {
      const json = JSON.stringify({
        suites: [
          {
            title: "browser spec",
            file: "theme.spec.ts",
            specs: [{ title: "case", tests: [test] }],
          },
        ],
      })
      const documents = PLAYWRIGHT_MODES.map((mode) => ({ mode, json }))
      const evidence: PlaywrightEvidenceDocument[] = PLAYWRIGHT_MODES.map((mode) => ({
        mode,
        evidence: {
          mode,
          occurrences: [
            {
              file: specFile,
              groups: [],
              title: "case",
              project: "desktop",
              browser: "chromium",
            },
          ],
        },
      }))
      return { documents, evidence }
    }
    const baseTest = {
      projectName: "desktop",
      status: "expected",
      expectedStatus: "passed",
      annotations: [{ type: marker, description: "chromium" }],
      results: [{ status: "passed", retry: 0, duration: 1 }],
    }
    const expectFailure = make({
      ...baseTest,
      expectedStatus: "failed",
      results: [{ status: "failed", retry: 0, duration: 1 }],
    })
    assert.throws(
      () =>
        parsePlaywright(
          expectFailure.documents,
          "apps/web/e2e",
          makeContext("playwright"),
          expectFailure.evidence
        ),
      /expected failure is not a raw pass/
    )
    for (const [change, pattern] of [
      [{ results: [] }, /missing test result/],
      [
        { status: "unexpected", results: [{ status: "failed", retry: 0, duration: 1 }] },
        /unexpected result is not a raw pass/,
      ],
      [
        { status: "unexpected", results: [{ status: "interrupted", retry: 0, duration: 1 }] },
        /interrupted result is not a raw pass/,
      ],
      [
        {
          results: [
            { status: "failed", retry: 0, duration: 1 },
            { status: "passed", retry: 1, duration: 1 },
          ],
        },
        /retries are not authorized/,
      ],
      [{ results: [{ status: "passed", retry: 1, duration: 1 }] }, /retries are not authorized/],
      [{ annotations: [] }, /missing effective browser proof/],
      [
        {
          annotations: [
            { type: marker, description: "chromium" },
            { type: marker, description: "chromium" },
          ],
        },
        /duplicate effective browser proof/,
      ],
      [{ annotations: [{ type: marker, description: "edge" }] }, /invalid effective browser proof/],
    ] as const) {
      const invalid = make({ ...baseTest, ...change })
      assert.throws(
        () =>
          parsePlaywright(
            invalid.documents,
            "apps/web/e2e",
            makeContext("playwright"),
            invalid.evidence
          ),
        pattern
      )
    }
  })

  it("records the effective browser per occurrence with real Playwright, including test.use and dynamic skip, without launching browsers", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-pw-real-"))
    const relDirectory = directory.slice(ROOT.length + 1)
    const playwrightBin = join(ROOT, "apps/web/node_modules/.bin/playwright")
    const reporterPath = join(ROOT, "scripts/suite-playwright-reporter.mts")
    const marker = "portfolio.e2e.effective-browser"
    const run = (specs: string[], extra: Record<string, string> = {}) => {
      const config = join(directory, "playwright.config.mjs")
      const output = join(directory, "production.json")
      writeFileSync(
        config,
        `export default ${JSON.stringify({
          testDir: ".",
          retries: 0,
          reporter: [
            ["json", { outputFile: output }],
            [reporterPath, { outputFile: join(directory, "production.evidence") }],
          ],
          projects: [{ name: "desktop", use: { browserName: "chromium" } }],
        })}\n`
      )
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PORTFOLIO_E2E_MODE: "production",
        ASTRO_TELEMETRY_DISABLED: "1",
        ...extra,
      }
      Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
      const result = spawnSync(playwrightBin, ["test", "--config", config, ...specs], {
        cwd: directory,
        env,
        encoding: "utf8",
      })
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
      return {
        json: JSON.parse(readFileSync(output, "utf8")) as {
          suites: { specs?: { title?: string; tests?: Record<string, unknown>[] }[] }[]
        },
        evidence: JSON.parse(readFileSync(join(directory, "production.evidence"), "utf8")) as {
          mode: string
          occurrences: {
            file: string
            groups: string[]
            title: string
            project: string
            browser: string | null
          }[]
        },
      }
    }
    const allMode = (json: string, rawEvidence: { mode: string; occurrences: unknown[] }) => ({
      documents: PLAYWRIGHT_MODES.map((mode) => ({ mode, json })),
      evidence: PLAYWRIGHT_MODES.map((mode) => ({
        mode,
        evidence: { ...rawEvidence, mode },
      })) as PlaywrightEvidenceDocument[],
    })
    const flattenTests = (parsed: ReturnType<typeof run>["json"]): Record<string, unknown>[] => {
      const tests: Record<string, unknown>[] = []
      const visit = (suite: {
        specs?: { title?: string; tests?: Record<string, unknown>[] }[]
        suites?: unknown[]
      }) => {
        for (const spec of suite.specs ?? [])
          tests.push(...(spec.tests ?? []).map((test) => ({ ...test, title: spec.title })))
        for (const child of (suite.suites ?? []) as (typeof suite)[]) visit(child)
      }
      for (const suite of parsed.suites) visit(suite)
      return tests
    }
    try {
      writeFileSync(join(directory, "package.json"), '{"type":"module"}\n')
      const passes = join(directory, "passes.spec.ts")
      writeFileSync(
        passes,
        `import { expect, test } from "../../apps/web/e2e/playwright-test.ts"
        test("passes", () => { expect(1).toBe(1) })
        test("dynamically skips", () => { test.skip(true, "dynamic") })`
      )
      const override = join(directory, "override.spec.ts")
      writeFileSync(
        override,
        `import { expect, test } from "../../apps/web/e2e/playwright-test.ts"
        test.use({ browserName: "firefox" })
        test.describe("overridden browser", () => {
          test("runs firefox", () => { expect(1).toBe(1) })
        })`
      )
      const real = run(["passes.spec.ts", "override.spec.ts"])
      assert.equal(real.evidence.occurrences.length, 3)
      assert.deepEqual(
        real.evidence.occurrences
          .map((entry) => [entry.groups, entry.title, entry.project, entry.browser])
          .sort((left, right) => String(left[1]).localeCompare(String(right[1]))),
        [
          [[], "dynamically skips", "desktop", "chromium"],
          [[], "passes", "desktop", "chromium"],
          [["overridden browser"], "runs firefox", "desktop", "firefox"],
        ]
      )
      const realJson = JSON.stringify(real.json)
      const duplicated = allMode(realJson, real.evidence)
      const parsed = parsePlaywright(
        duplicated.documents,
        relDirectory,
        makeContext("playwright"),
        duplicated.evidence
      )
      const outcomes = parsed.flatMap(({ outcomes: own }) => own)
      assert.deepEqual(
        outcomes
          .map(({ groups, title, context }) => [
            groups,
            title,
            context.mode,
            context.browser,
            context.project,
          ])
          .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
        PLAYWRIGHT_MODES.flatMap((mode) => [
          [[], "passes", mode, "chromium", "desktop"],
          [[], "dynamically skips", mode, "chromium", "desktop"],
          [["overridden browser"], "runs firefox", mode, "firefox", "desktop"],
        ]).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
      )
      assert.equal(outcomes.find(({ title }) => title === "dynamically skips")?.status, "skipped")
      // Tests defined in a shared helper are attributed to the entry spec that invoked it, even
      // though Playwright JSON carries the helper file on the nested suite.
      const shared = join(directory, "shared.ts")
      writeFileSync(
        shared,
        `import { expect, test } from "../../apps/web/e2e/playwright-test.ts"
        export const register = () => {
          test("shared plain", () => { expect(1).toBe(1) })
          test.describe("shared group", () => {
            test("shared nested", () => { expect(1).toBe(1) })
          })
        }`
      )
      for (const spec of ["first", "second"]) {
        writeFileSync(
          join(directory, `${spec}.spec.ts`),
          `import { register } from "./shared.ts"
          register()`
        )
      }
      const helperRun = run(["first.spec.ts", "second.spec.ts"])
      const helperFiles = helperRun.evidence.occurrences.map((entry) => entry.file)
      assert.deepEqual(helperFiles.sort(), [
        `${relDirectory}/first.spec.ts`,
        `${relDirectory}/first.spec.ts`,
        `${relDirectory}/second.spec.ts`,
        `${relDirectory}/second.spec.ts`,
      ])
      assert.equal(
        helperFiles.some((file) => file.endsWith("shared.ts")),
        false
      )
      const helperParsed = parsePlaywright(
        allMode(JSON.stringify(helperRun.json), helperRun.evidence).documents,
        relDirectory,
        makeContext("playwright"),
        allMode(JSON.stringify(helperRun.json), helperRun.evidence).evidence
      )
      assert.deepEqual(
        helperParsed.map(({ file }) => file),
        [`${relDirectory}/first.spec.ts`, `${relDirectory}/second.spec.ts`]
      )
      for (const parsedFile of helperParsed) {
        assert.deepEqual(
          parsedFile.outcomes
            .filter(({ context }) => context.mode === "production")
            .map(({ groups, title, context }) => [groups, title, context.project, context.browser])
            .sort((left, right) => String(left[1]).localeCompare(String(right[1]))),
          [
            [["shared group"], "shared nested", "desktop", "chromium"],
            [[], "shared plain", "desktop", "chromium"],
          ]
        )
      }
      // A statically skipped test never starts the fixture and cannot receive a fake proof, even
      // if the spec declares a matching annotation in its static metadata.
      const staticSkip = join(directory, "static.spec.ts")
      writeFileSync(
        staticSkip,
        `import { test } from "../../apps/web/e2e/playwright-test.ts"
        test.skip("statically skipped", () => {})
        test.skip("forged static proof", { annotation: { type: ${JSON.stringify(marker)}, description: "chromium" } }, () => {})`
      )
      const skipped = run(["static.spec.ts"])
      const skippedTests = flattenTests(skipped.json)
      assert.equal(skippedTests.length, 2)
      for (const test of skippedTests) {
        assert.equal(test.status, "skipped")
        assert.equal(
          (test.annotations as { type?: string }[]).some(
            (annotation) => annotation.type === marker
          ),
          test.title === "forged static proof"
        )
      }
      const proofOf = (title: string) =>
        skipped.evidence.occurrences.find((entry) => entry.title === title)
      assert.equal(proofOf("statically skipped")?.browser, null)
      assert.equal(proofOf("forged static proof")?.browser, null)
      assert.throws(() => {
        const bad = allMode(JSON.stringify(skipped.json), skipped.evidence)
        parsePlaywright(bad.documents, relDirectory, makeContext("playwright"), bad.evidence)
      }, /Playwright test evidence rejected/)
      // Even if the evidence claims a browser for the forged static test, its JSON annotation has
      // the static location and is not a runtime fixture proof.
      const forgedOnly = JSON.stringify({
        ...skipped.json,
        suites: skipped.json.suites.map((suite) => ({
          ...suite,
          specs: suite.specs?.filter((spec) => spec.title === "forged static proof"),
        })),
      })
      const forgedEvidence = {
        ...skipped.evidence,
        occurrences: skipped.evidence.occurrences
          .filter((entry) => entry.title === "forged static proof")
          .map((entry) => ({ ...entry, browser: "chromium" })),
      }
      assert.throws(() => {
        const bad = allMode(forgedOnly, forgedEvidence)
        parsePlaywright(bad.documents, relDirectory, makeContext("playwright"), bad.evidence)
      }, /invalid effective browser proof/)
      // test.fail returns CLI 0 with expected/failed raw statuses; the parser refuses it.
      const expectedFail = join(directory, "fails.spec.ts")
      writeFileSync(
        expectedFail,
        `import { expect, test } from "../../apps/web/e2e/playwright-test.ts"
        test("passes", () => { expect(1).toBe(1) })
        test.fail("expected failure", () => { expect(1).toBe(2) })`
      )
      const failed = run(["fails.spec.ts"])
      const failedTests = flattenTests(failed.json)
      const expected = failedTests.find((test) =>
        (test.annotations as { type?: string }[] | undefined)?.some(
          (annotation) => annotation.type === "fail"
        )
      )
      assert.ok(expected)
      assert.equal(expected.status, "expected")
      assert.equal(expected.expectedStatus, "failed")
      assert.equal((expected.results as { status?: string }[])[0]?.status, "failed")
      assert.throws(() => {
        const bad = allMode(JSON.stringify(failed.json), failed.evidence)
        parsePlaywright(bad.documents, relDirectory, makeContext("playwright"), bad.evidence)
      }, /expected failure is not a raw pass/)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("refuses a Playwright report that is not JSON without repeating it", () => {
    const file = "apps/web/e2e/theme.spec.ts"
    const occurrence = { file, groups: [], title: "a", project: "desktop", browser: "chromium" }
    let thrown: unknown
    try {
      parsePlaywright(
        PLAYWRIGHT_MODES.map((mode) => ({ mode, json: `{"suites": [SENTINEL-2a9c4f` })),
        "apps/web/e2e",
        makeContext("playwright"),
        PLAYWRIGHT_MODES.map((mode) => ({
          mode,
          evidence: { mode, occurrences: [occurrence] },
        })) as PlaywrightEvidenceDocument[]
      )
    } catch (error) {
      thrown = error
    }
    assert.ok(thrown instanceof Error)
    assert.equal(thrown.message, "Playwright production: invalid JSON report")
    assert.equal(thrown.cause, undefined)
  })

  it("refuses a Playwright report by fixed reasons, whatever its values are", () => {
    const sentinel = "SENTINEL-51c7ee"
    const marker = "portfolio.e2e.effective-browser"
    const directory = "apps/web/e2e"
    const base = {
      projectName: "desktop",
      status: "expected",
      expectedStatus: "passed",
      annotations: [{ type: marker, description: "chromium" }],
      results: [{ status: "passed", retry: 0, duration: 1 }],
    }
    const occurrence = {
      file: `${directory}/theme.spec.ts`,
      groups: [] as string[],
      title: sentinel,
      project: "desktop",
      browser: "chromium",
    }
    const suiteOf = (test: object, file = "theme.spec.ts", more: object = {}) => ({
      suites: [{ title: sentinel, file, specs: [{ title: sentinel, tests: [test] }], ...more }],
    })
    const parse = (
      report: unknown,
      evidence: unknown = { mode: "production", occurrences: [occurrence] },
      modes: { json?: string; evidence?: string } = {}
    ): UnitReport["files"] =>
      parsePlaywright(
        [{ mode: modes.json ?? "production", json: JSON.stringify(report) }],
        directory,
        makeContext("playwright"),
        [{ mode: modes.evidence ?? "production", evidence }],
        ["production"]
      )
    assert.equal(parse(suiteOf(base))[0]?.outcomes[0]?.title, sentinel, "the inventory keeps it")

    const invalid: Record<string, () => unknown> = {
      "no suites": () => parse({ [sentinel]: sentinel }),
      "a suite without a file": () => parse({ suites: [{ title: sentinel, specs: [] }] }),
      "a malformed spec": () =>
        parse({ suites: [{ file: "theme.spec.ts", specs: [{ title: sentinel }] }] }),
      "a malformed test": () => parse(suiteOf({ projectName: 1, title: sentinel })),
      "a malformed child": () => parse(suiteOf(base, undefined, { suites: [{ [sentinel]: 1 }] })),
      "a file that does not exist": () => parse(suiteOf(base, `${sentinel}.spec.ts`)),
      "a file whose name is too long": () => parse(suiteOf(base, `${sentinel.repeat(40)}.spec.ts`)),
      "a path that is too long": () =>
        parse(suiteOf(base, `${`${sentinel}/`.repeat(400)}a.spec.ts`)),
      "a file of another folder": () => parse(suiteOf(base, "../e2e-content/rf2.spec.ts")),
      "another project": () => parse(suiteOf({ ...base, projectName: sentinel })),
      "no project": () => parse(suiteOf({ ...base, projectName: "" })),
      "a failure": () =>
        parse(
          suiteOf({
            ...base,
            status: "unexpected",
            results: [{ status: "failed", retry: 0, error: { message: sentinel } }],
          })
        ),
      "an unknown status": () => parse(suiteOf({ ...base, status: sentinel })),
      "another browser": () =>
        parse(suiteOf({ ...base, annotations: [{ type: marker, description: sentinel }] })),
      "no proof": () => parse(suiteOf({ ...base, annotations: [{ type: sentinel }] })),
      "a mode of the report": () => parse(suiteOf(base), undefined, { json: sentinel }),
      "a mode of the evidence": () => parse(suiteOf(base), undefined, { evidence: sentinel }),
      "a malformed evidence": () => parse(suiteOf(base), { mode: sentinel }),
      "an evidence that is not JSON": () => parse(suiteOf(base), sentinel),
      "a missing occurrence": () =>
        parse(suiteOf(base), {
          mode: "production",
          occurrences: [{ ...occurrence, title: "another", groups: [sentinel] }],
        }),
      "an occurrence of another file": () =>
        parse(suiteOf(base), {
          mode: "production",
          occurrences: [{ ...occurrence, file: sentinel, project: sentinel }],
        }),
    }
    for (const [name, run] of Object.entries(invalid)) {
      assert.throws(
        run,
        (error) =>
          error instanceof Error &&
          error.message.startsWith("Playwright ") &&
          error.cause === undefined &&
          !`${error.message}${error.stack ?? ""}`.includes(sentinel),
        name
      )
    }

    // A report that is accepted may still fail its part: the titles stay in the inventory only.
    const project: Project = {
      name: "e2e",
      runner: "playwright",
      summary: "",
      include: [],
      playwright: { entry: "scripts/other.mts", directory, modes: ["production"] },
      division: { kind: "shards", total: 1 },
      needs: { install: true },
      timeout: 20,
    }
    const unit: Unit = { project: "e2e", part: "1/1", files: [`${directory}/seo.spec.ts`], env: {} }
    const context = unitContext(project, unit, {})
    const skipped = suiteOf({
      ...base,
      status: "skipped",
      expectedStatus: "skipped",
      results: [{ status: "skipped", retry: 0 }],
    })
    const files = parse(skipped)
    const report = (documents: PlaywrightEvidenceDocument[]): UnitReport => ({
      project: "e2e",
      part: "1/1",
      exitCode: 1,
      durationMs: 1,
      context,
      files,
      evidence: { playwright: { documents } },
    })
    for (const evidence of [
      { mode: "production", occurrences: [occurrence] },
      { mode: "production", occurrences: [] },
      { mode: sentinel, occurrences: [{ ...occurrence, title: "another", file: sentinel }] },
    ]) {
      const own = report([{ mode: "production", evidence }])
      const problems = unitProblems(
        { ...unit, files: [occurrence.file] },
        own,
        [],
        project,
        context
      )
      assert.ok(problems.length > 0)
      const text = renderReport([{ job: "images", units: [own] }], problems)
      assert.doesNotMatch(`${problems.join("\n")}${text}`, new RegExp(sentinel))
    }
  })

  it("says nothing of the texts of a failed run with real Playwright and its own configurations, without launching browsers", () => {
    const holder = mkdtempSync(join(tmpdir(), "suite-pw-privacy-"))
    const root = join(holder, "checkout")
    const web = join(root, "apps/web")
    const sentinel = "SENTINEL-9e0b17"
    const write = (file: string, text: string): void => writeFileSync(join(web, file), text)
    const filesOf = (directory: string): string[] =>
      readdirSync(directory, { recursive: true, encoding: "utf8" }).sort()
    const run = (spec: string, reports: string) => {
      mkdirSync(reports)
      let printed = ""
      const diagnostic = openDiagnosticRun({
        mode: "production",
        suite: "release",
        reports,
        diagnosticsDirectory: join(holder, "diagnostics"),
        temporaryRoot: holder,
        githubActions: true,
        write: (text) => {
          printed += text
        },
      })
      const env: NodeJS.ProcessEnv = {
        ...safeEnvironment(process.env),
        ...diagnostic.env,
        PORTFOLIO_E2E_MODE: "production",
        ASTRO_TELEMETRY_DISABLED: "1",
      }
      Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
      const result = spawnSync(
        process.execPath,
        ["node_modules/@playwright/test/cli.js", "test", "--project=desktop", spec],
        { cwd: web, env, stdio: ["ignore", diagnostic.stdout, "ignore"] }
      )
      const left = readdirSync(diagnostic.env[RUN_ENV], { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && /\/output(?:\/|$)/.test(entry.parentPath))
        .map((entry) => join(entry.parentPath, entry.name))
      for (const file of left) {
        assert.doesNotMatch(file, /trace|error-context|attachments/)
        assert.doesNotMatch(readFileSync(file, "utf8"), new RegExp(sentinel), file)
      }
      diagnostic.close()
      assert.equal(result.status, 1)
      assert.doesNotMatch(printed, new RegExp(sentinel))
      return printed
    }
    try {
      copyCheckout(root)
      write(
        "e2e/privacy-fails.spec.ts",
        `import { writeFileSync } from "node:fs"
        import { expect, test } from "./playwright-test"
        console.log("${sentinel}")
        console.error("${sentinel}")
        test("fails with the text of a page", async ({}, testInfo) => {
          console.log("${sentinel}")
          console.error("${sentinel}")
          console.log("home JS (gzip): 10 bytes in 1 files")
          writeFileSync(testInfo.outputPath("left.txt"), "${sentinel}")
          await testInfo.attach("${sentinel}", { body: "${sentinel}" })
          expect("${sentinel}").toBe("another text")
        })
        test("has no reference", () => {
          expect("${sentinel}").toMatchSnapshot("reference.txt")
        })`
      )
      write("e2e/privacy-broken.spec.ts", `throw new Error("${sentinel}")`)
      // It opens a socket where the real specs do, with the longest of their prefixes.
      const passes = (helpers: string): string =>
        `import { createServer } from "node:net"
        import { test } from "${helpers}/playwright-test"
        import { tempSocket } from "${helpers}/rum-harness"
        console.log("${sentinel}")
        test("passes", async () => {
          const { socket, cleanup } = tempSocket("web-rum-production-")
          const server = createServer()
          await new Promise<void>((done, fail) => {
            server.once("error", fail)
            server.listen(socket, done)
          })
          await new Promise((done) => server.close(done))
          cleanup()
        })`
      write("e2e/privacy-passes.spec.ts", passes("."))
      write("e2e-content/privacy-passes.spec.ts", passes("../e2e"))
      write("other.config.ts", `console.log("${sentinel}")\nexport default { testDir: "e2e" }`)
      const before = filesOf(join(web, "e2e"))

      const reports = join(holder, "reports")
      const failed = run("privacy-fails", reports)
      assert.match(failed, /^playwright production desktop chromium failed \d+ms /m)
      assert.match(failed, / home JS \(gzip\): 10 bytes in 1 files$/m)
      assert.match(failed, / total=2 passed=0 failed=2 .* end=failed /m)
      assert.deepEqual(filesOf(join(web, "e2e")), before, "no reference was written")
      // What the suite checks is still written.
      assert.deepEqual(filesOf(reports), ["production.evidence", "production.json"])
      const broken = run("privacy-broken", join(holder, "reports-of-broken"))
      assert.match(broken, /^playwright production global-error/m)

      // By hand it says the same, also of what is printed while a spec is loaded, takes nothing
      // of the environment and leaves nothing behind. The root is as long as one of a runner.
      const inherited = join(holder, "inherited")
      const short = mkdtempSync(join(tmpdir(), "pw-"))
      const temporaryRoot = join(short, "r".repeat(Math.max(1, 69 - short.length)))
      mkdirSync(inherited)
      mkdirSync(temporaryRoot)
      const kept = ["production.json", "production.evidence"].map((name) => join(inherited, name))
      for (const file of kept) writeFileSync(file, "kept")
      const byHand = (options: string[], status: number): string => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          TMPDIR: temporaryRoot,
          DEBUG: "pw:test*",
          PW_TEST_REPORTER: "list",
          PORTFOLIO_E2E_REPORT_DIR: inherited,
          PORTFOLIO_E2E_MODE: "production",
          [REPORTS_ENV]: "1",
          [RUN_ENV]: inherited,
          [OUTPUT_ENV]: inherited,
        }
        Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
        const result = spawnSync(
          process.execPath,
          ["../../scripts/suite-playwright-direct.mts", ...options],
          { cwd: web, env, encoding: "utf8" }
        )
        const text = `${result.stdout}${result.stderr}`
        assert.equal(result.status, status, text)
        assert.doesNotMatch(text, new RegExp(sentinel))
        for (const file of kept) assert.equal(readFileSync(file, "utf8"), "kept")
        assert.equal(readdirSync(inherited).length, kept.length)
        assert.deepEqual(
          readdirSync(temporaryRoot).filter((name) => name.startsWith("portfolio-playwright-")),
          []
        )
        return text
      }
      try {
        const passed = / total=1 passed=1 .* end=passed /
        const own = ["--project=desktop", "privacy-passes"]
        assert.match(byHand(own, 0), passed)
        // The next mode finds the compiled files of the previous one.
        assert.ok(
          readdirSync(temporaryRoot).some((name) => name.startsWith("playwright-transform-cache-"))
        )
        assert.match(byHand(["-c", "playwright.config.ts", ...own], 0), passed)
        assert.match(byHand(["--config=playwright.content.config.ts", ...own], 0), passed)
        assert.match(
          byHand(["--project=desktop", "privacy-fails"], 1),
          /^playwright production desktop chromium failed \d+ms /m
        )
        assert.match(
          byHand(["--project=desktop", "privacy-broken"], 1),
          /^playwright production global-error/m
        )
        for (const refused of [["--reporter=list"], ["-c", "other.config.ts"]]) {
          assert.match(byHand([...refused, ...own], 1), /Playwright was not started: /)
        }
      } finally {
        rmSync(short, { recursive: true, force: true })
      }
    } finally {
      rmSync(holder, { recursive: true, force: true })
    }
  })

  it("names a Playwright test by its place in every problem of the inventory", () => {
    const sentinel = "SENTINEL-77ab10"
    const file = "apps/web/e2e/theme.spec.ts"
    const context = makeContext("playwright", [], {
      mode: "production",
      project: "desktop",
      browser: "chromium",
    })
    const one = (status: OutcomeStatus, own: ExecutionContext = context, name = file) =>
      outcome(name, sentinel, status, [sentinel], own)
    const place = `${file} (mode production, project desktop, browser chromium)`
    const other = outcome(file, "another", "passed", [], context)
    const texts = (before: Outcome[], after: Outcome[], removals: RemovalDeclaration[] = []) => {
      const problems = inventoryProblems(inv(before), inv(after), noExceptions({ removals }))
      return [
        ...suiteRun.inventoryProblemText(problems),
        suiteRun.removedEntriesText(problems),
      ].join("\n")
    }
    const declared = removal(file, sentinel, [sentinel], {
      runner: "playwright",
      mode: "production",
      project: "desktop",
      browser: "chromium",
    })
    const said = {
      "new-skip": texts([one("passed"), other], [one("skipped"), other]),
      removed: texts([one("passed"), other], [other]),
      "unused-removal": texts([other], [other], [declared]),
      "ambiguous-removal": texts(
        [one("passed"), one("passed"), other],
        [one("passed"), other],
        [declared]
      ),
      reversion: [
        ...exactInventoryProblems(inv([one("passed"), other]), inv([other])),
        ...exactInventoryProblems(inv([other]), inv([one("passed"), other])),
        ...exactInventoryProblems(inv([one("passed")]), inv([one("passed"), one("passed")])),
      ].join("\n"),
    }
    for (const [kind, text] of Object.entries(said)) {
      assert.doesNotMatch(text, new RegExp(sentinel), kind)
      if (kind === "unused-removal") assert.ok(text.includes(file), text)
      else assert.ok(text.includes(place), `${kind}: ${text}`)
    }
    // What is not of the lists of the repository is not repeated either.
    const strange = makeContext("playwright", [], { mode: sentinel, project: sentinel })
    const unknown = texts([one("passed", strange, sentinel), other], [other])
    assert.doesNotMatch(unknown, new RegExp(sentinel))
    assert.match(unknown, /unknown file \(mode unknown, project unknown, browser unknown\)/)
    // The other runners still say the identity, ready to be declared.
    const node = outcome("scripts/a.test.mts", "a title", "passed", ["a group"], ctx("node"))
    const named = texts([node, other], [other])
    assert.match(named, /scripts\/a\.test\.mts no longer runs "a group > a title"/)
    assert.match(named, /"groups":\["a group"\],"title":"a title"/)
    assert.equal(compileInventory(reportsOf([one("skipped")]), META).outcomes[0]?.title, sentinel)
  })

  it("tells nothing that is not validated of the reports that the final job reads", () => {
    const sentinel = "SENTINEL-08d3f2"
    const project = PROJECTS.find(({ name }) => name === "e2e")
    assert.ok(project)
    const file = "apps/web/e2e/theme.spec.ts"
    const unit: Unit = { project: "e2e", part: "1/1", files: [file], env: {} }
    const context = unitContext(project, unit, {})
    const own = makeContext("playwright", context.environment, {
      mode: "production",
      project: "desktop",
      browser: "chromium",
    })
    const job: Job = {
      name: "images",
      units: [unit],
      install: true,
      docker: true,
      postgres: false,
      postgresImage: true,
      timeout: 20,
    }
    const report = (change: object, files: object[]): JobReport =>
      ({
        job: "images",
        units: [
          { project: "e2e", part: "1/1", exitCode: 0, durationMs: 1, context, files, ...change },
        ],
      }) as unknown as JobReport
    const skipped = outcome(file, sentinel, "skipped", [sentinel], own)
    const reports: Record<string, JobReport> = {
      "a skip": report({}, [{ file, durationMs: 1, outcomes: [skipped], failures: [] }]),
      "a failure": report({}, [
        {
          file,
          durationMs: 1,
          outcomes: [{ ...skipped, status: "failed" }],
          failures: [{ name: sentinel, message: sentinel }],
        },
      ]),
      "a file": report({}, [
        { file: sentinel, durationMs: 1, outcomes: [{ ...skipped, file: sentinel }], failures: [] },
      ]),
      "a context": report({ context: { ...context, mode: sentinel } }, []),
      "an exit code": report({ exitCode: sentinel }, []),
      "a part": report({ part: sentinel }, []),
      "a project": report({ project: sentinel }, []),
      "a job": { ...report({}, []), job: sentinel },
    }
    for (const [name, document] of Object.entries(reports)) {
      const problems = planProblems([job], [document], noExceptions(), [project])
      assert.ok(problems.length > 0, name)
      const text = `${problems.join("\n")}\n${renderReport([document], problems)}`
      assert.doesNotMatch(text, new RegExp(sentinel), name)
      if (name === "a skip") {
        assert.match(text, /theme\.spec\.ts \(mode production, project desktop, browser chromium\)/)
      }
    }
    const stale = [{ file, groups: [sentinel], title: sentinel, reason: "a reason" }]
    assert.doesNotMatch(
      planProblems([job], [report({}, [])], stale, [project]).join("\n"),
      new RegExp(sentinel)
    )
    // The parser quotes what it reads, and the keys of a context come from the report.
    const directory = mkdtempSync(join(tmpdir(), "suite-reports-"))
    try {
      writeFileSync(join(directory, "images.json"), sentinel)
      for (const run of [
        () => suiteRun.readReports(directory),
        () =>
          compileInventory(
            reportsOf([{ ...skipped, context: Object.assign({ [sentinel]: "1" }, own) }]),
            META
          ),
        () =>
          compileInventory(
            reportsOf([{ ...skipped, context: { ...own, environment: [[sentinel, "1"]] } }]),
            META
          ),
      ]) {
        assert.throws(run, (error) => {
          assert.ok(error instanceof Error)
          assert.doesNotMatch(error.message, /SENTINEL/)
          return true
        })
      }
      assert.throws(
        () => JSON.parse(sentinel) as unknown,
        (error) => !suiteRun.errorText(error).includes("SENTINEL")
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("tells nothing of a Playwright report that the suite runner refuses", () => {
    const holder = mkdtempSync(join(tmpdir(), "suite-refused-report-"))
    const root = join(holder, "checkout")
    const inherited = join(holder, "inherited")
    const temporaryRoot = join(holder, "tmp")
    const summary = join(holder, "summary")
    const sentinel = "SENTINEL-c40d8a"
    try {
      copyCheckout(root)
      mkdirSync(inherited)
      mkdirSync(temporaryRoot)
      writeFileSync(join(inherited, "production.json"), "kept")
      // The entry of the release suite, with what Playwright would leave and without starting it.
      writeFileSync(
        join(root, "scripts/release-e2e.mts"),
        `import { mkdtempSync, readdirSync, writeFileSync } from "node:fs"
        import { join } from "node:path"
        import { pathToFileURL } from "node:url"
        import { openDiagnosticRun, REPORTS_ENV, RUN_ENV } from "./suite-playwright-privacy.mts"
        if (import.meta.url !== pathToFileURL(process.argv[1] ?? "").href) throw new Error("not the program")
        if (process.argv.length !== 2) throw new Error("unexpected argument")
        const probe = JSON.parse(process.env.PROBE ?? "{}")
        const files = readdirSync(join(import.meta.dirname, "../apps/web/e2e")).filter((name) => name.endsWith(".spec.ts"))
        for (const mode of ["production", "preview", "isolated", "development"]) {
          // Only one mode is changed: the order in which they are read decides nothing.
          const change = mode === "production" ? probe : {}
          const run = openDiagnosticRun({ mode, suite: "release" })
          if (run.env[REPORTS_ENV] !== "1") throw new Error("no report was asked for")
          const own = mkdtempSync(join(run.env[RUN_ENV], "portfolio-playwright-"))
          const test = {
            projectName: "desktop", status: "expected", expectedStatus: "passed",
            annotations: [{ type: "portfolio.e2e.effective-browser", description: "chromium" }],
            results: [{ status: "passed", retry: 0, duration: 1 }],
            ...change.test,
          }
          const specs = [{ title: change.title ?? "a title", line: 1, tests: [test] }]
          const groups = change.group === undefined ? [] : [change.group]
          const suites = files.map((file) => ({
            title: file, file,
            ...(groups.length === 0 ? { specs } : { specs: [], suites: groups.map((title) => ({ title, specs })) }),
          }))
          if (change.file) suites[0].file = change.file
          writeFileSync(join(own, "report.json"), JSON.stringify({ suites, ...change.report }))
          const occurrences = files.map((file) => ({ file: "apps/web/e2e/" + file, groups, title: change.title ?? "a title", project: "desktop", browser: "chromium" }))
          writeFileSync(join(own, "report.evidence"), JSON.stringify({ mode, occurrences }))
          run.close()
        }`
      )
      const run = (probe: object, isAfterAnother = false) => {
        if (!isAfterAnother) rmSync(join(root, "test-reports"), { recursive: true, force: true })
        writeFileSync(summary, "")
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          GITHUB_ACTIONS: "true",
          GITHUB_STEP_SUMMARY: summary,
          PORTFOLIO_DOCKER_CONTEXT: "none",
          PORTFOLIO_E2E_REPORT_DIR: inherited,
          PROBE: JSON.stringify(probe),
          TMPDIR: temporaryRoot,
        }
        Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
        const result = spawnSync(
          process.execPath,
          ["scripts/suite-run.mts", "run", "--report", "e2e"],
          { cwd: root, env, encoding: "utf8" }
        )
        assert.deepEqual(readdirSync(inherited), ["production.json"])
        assert.equal(readFileSync(join(inherited, "production.json"), "utf8"), "kept")
        return { status: result.status, text: `${result.stdout}${result.stderr}` }
      }
      const accepted = run({})
      assert.equal(accepted.status, 0, accepted.text)
      const document = JSON.parse(
        readFileSync(join(root, "test-reports/e2e.json"), "utf8")
      ) as JobReport
      const outcomes = document.units.flatMap(({ files }) => files.flatMap((file) => file.outcomes))
      assert.ok(outcomes.length > 0)
      assert.ok(outcomes.every(({ title }) => title === "a title"))

      for (const probe of [
        { report: { suites: [{ title: sentinel, [sentinel]: sentinel }] } },
        { test: { projectName: sentinel } },
        { file: `${sentinel}.spec.ts` },
        { file: `${sentinel.repeat(40)}.spec.ts` },
        {
          title: sentinel,
          test: {
            status: "unexpected",
            results: [{ status: "failed", retry: 0, error: { message: sentinel } }],
          },
        },
        { title: sentinel, test: { annotations: [{ type: sentinel, description: sentinel }] } },
      ]) {
        const refused = run(probe)
        assert.notEqual(refused.status, 0)
        assert.match(refused.text, /^Playwright production/m)
        assert.doesNotMatch(refused.text, new RegExp(sentinel))
        assert.equal(readFileSync(summary, "utf8"), "")
        assert.equal(existsSync(join(root, "test-reports")), false)
      }

      const skip = {
        status: "skipped",
        expectedStatus: "skipped",
        results: [{ status: "skipped", retry: 0 }],
      }
      const reportFile = join(root, "test-reports/e2e.json")
      // The invented texts of this checkout, and one that only this copy has in the place of the site's.
      const textsOf = (folder: string) =>
        JSON.parse(readFileSync(join(root, folder, "en.json"), "utf8")) as {
          home: { heading: string; title: string; description: string }
        }
      const invented = textsOf("apps/web/test/seo").home.title
      const ofSite = "Invented title of a page that nobody has"
      const site = textsOf("apps/web/seo")
      writeFileSync(
        join(root, "apps/web/seo/en.json"),
        JSON.stringify({ ...site, home: { ...site.home, title: ofSite } })
      )
      for (const text of [invented, ofSite]) {
        for (const probe of [
          { title: text },
          { title: `shows ${text} in dark` },
          { group: text },
          { group: `pages of ${text}`, title: "a title" },
          { title: text, test: skip },
          { group: text, test: skip },
        ]) {
          // The report of an earlier run is there, and may not be published in the place of this one.
          mkdirSync(dirname(reportFile), { recursive: true })
          writeFileSync(reportFile, "{}")
          const refused = run(probe, true)
          const kind = Object.keys(probe).join(" and ")
          assert.equal(refused.status, 1, kind)
          assert.equal(existsSync(reportFile), false, kind)
          assert.deepEqual(readdirSync(join(root, "test-reports")), [], kind)
          assert.equal(readFileSync(summary, "utf8"), "", kind)
          assert.ok(!refused.text.includes(text), kind)
          assert.match(
            refused.text,
            /^::error::the name of a test in apps\/web\/e2e\/theme\.spec\.ts has a text of the pages$/m
          )
        }
      }
      // Nor when the run ends before its report.
      assert.equal(run({}).status, 0)
      assert.notEqual(run({ test: { projectName: sentinel } }, true).status, 0)
      assert.equal(existsSync(reportFile), false)

      // The words of the interface are names as any other, and the report has them as they are.
      const { nav } = JSON.parse(
        readFileSync(join(root, "apps/web/src/i18n/messages/en.json"), "utf8")
      ) as { nav: Record<string, string> }
      const word = Object.values(nav)[0]
      assert.ok(word)
      const named = run({ group: `shows ${word}`, title: word })
      assert.equal(named.status, 0, named.text)
      const kept = JSON.parse(readFileSync(reportFile, "utf8")) as JobReport
      // Only the mode that the probe changes.
      const names = kept.units
        .flatMap(({ files }) => files.flatMap((file) => file.outcomes))
        .filter(({ context }) => context.mode === "production")
      assert.ok(names.length > 0)
      assert.ok(
        names.every(({ groups, title }) => title === word && groups.join() === `shows ${word}`)
      )

      // A skip that nobody declared, with a name that is of no page: the title is only in the report.
      const skipped = run({ title: sentinel, test: skip })
      assert.equal(skipped.status, 1, skipped.text)
      const said = `${skipped.text}${readFileSync(summary, "utf8")}`
      assert.doesNotMatch(said, new RegExp(sentinel))
      assert.match(
        said,
        /^::error::e2e 1\/1: apps\/web\/e2e\/theme\.spec\.ts \(mode production, project desktop, browser chromium\) skipped$/m
      )
      assert.ok(readFileSync(reportFile, "utf8").includes(sentinel))
    } finally {
      rmSync(holder, { recursive: true, force: true })
    }
  })

  it("says no text of the pages for real failures and names of Vitest and Node, by run and by job", () => {
    const holder = mkdtempSync(join(tmpdir(), "suite-page-texts-"))
    const root = join(holder, "checkout")
    const summary = join(holder, "summary")
    const vitestProbe = "apps/web/src/site/page-text-probe.test.ts"
    const nodeProbe = "scripts/page-text-probe.test.mts"
    try {
      copyCheckout(root)
      // Only two projects, each with a file of this test, in a job that both share here.
      const projects = join(root, "scripts/suite-projects.mts")
      let source = readFileSync(projects, "utf8")
      for (const [before, after] of [
        [
          "= projectsFor(new Repository(ROOT).files)",
          '= projectsFor(new Repository(ROOT).files).filter(({ name }) => ["functional", "tooling"].includes(name))',
        ],
        [
          ".filter((file) => TEST_FILE.test(file))",
          '.filter((file) => file.includes("page-text-probe"))',
        ],
        [
          '    include: ["scripts/*.test.mts"],\n    division: { kind: "shards", total: 2 },\n',
          '    job: "fast",\n    include: ["scripts/*.test.mts"],\n    division: { kind: "shards", total: 1 },\n',
        ],
      ] as const) {
        assert.equal(source.split(before).length, 2, before)
        source = source.replace(before, after)
      }
      writeFileSync(projects, source)
      const seoFile = (folder: string) => join(root, folder, "en.json")
      const site = JSON.parse(readFileSync(seoFile("apps/web/seo"), "utf8")) as { home: object }
      const ofSite = "Invented title of a page that nobody has"
      // A single word, which is only known as the whole name of a test, and that an address writes in another way.
      const word = "Cajuí"
      writeFileSync(
        seoFile("apps/web/seo"),
        JSON.stringify({ ...site, home: { ...site.home, heading: word, title: ofSite } })
      )
      writeFileSync(
        join(root, "apps/web/src/site/page-text-heading.ts"),
        `import { readFileSync } from "node:fs"
        export const heading = (): string =>
          JSON.parse(readFileSync("apps/web/seo/en.json", "utf8")).home.heading`
      )
      const { home } = JSON.parse(readFileSync(seoFile("apps/web/test/seo"), "utf8")) as {
        home: { heading: string; title: string; description: string }
      }
      const texts = [ofSite, home.heading, home.title, home.description]

      const body = `
        const read = (folder) => JSON.parse(readFileSync(folder + "/en.json", "utf8")).home
        const [home, site] = [read("apps/web/test/seo"), read("apps/web/seo")]
        const mode = process.env.PROBE
        it("has a legitimate title", () => {
          console.log(home.description)
          console.error(site.title)
          same(mode === "retry" ? "another text" : home.title, "another text")
        })
        it("fails for another reason", () => {
          if (mode !== "retry") throw new Error("a safe reason")
        })
        if (mode === "names") {
          describe(home.heading, () => { it("shows " + site.title, () => {}) })
          it.skip(home.title, () => {})
        }
        if (mode === "heading") {
          describe("a group", () => {
            it(heading(), () => {
              throw new Error("a safe reason")
            })
          })
        }
        if (mode === "encoded") {
          describe("a group", () => {
            it(encodeURIComponent(heading()), () => {
              throw new Error("a safe reason")
            })
          })
        }
        if (mode === "message") {
          it("has a neutral title", () => {
            throw new Error(heading())
          })
          it("has a cause", () => {
            throw new Error("an outer reason", { cause: new Error(heading()) })
          })
        }`
      writeFileSync(
        join(root, vitestProbe),
        `import { readFileSync } from "node:fs"
        import { describe, expect, it } from "vitest"
        import { heading } from "./page-text-heading.ts"
        const same = (one, other) => expect(one).toBe(other)
        ${body}
        if (mode === "retry") {
          it(home.title, { retry: 1 }, (ctx) => {
            if (ctx.task.result?.retryCount === 0) throw new Error("a safe reason")
          })
          describe("a group", () => {
            it(heading(), { retry: 1 }, (ctx) => {
              if (ctx.task.result?.retryCount === 0) throw new Error("a safe reason")
            })
          })
        }`
      )
      writeFileSync(
        join(root, nodeProbe),
        `import assert from "node:assert/strict"
        import { readFileSync } from "node:fs"
        import { describe, it } from "node:test"
        import { heading } from "../apps/web/src/site/page-text-heading.ts"
        const same = (one, other) => assert.equal(one, other)
        ${body}
        if (mode === "group") {
          describe("a group", () => {
            describe(heading(), () => {
              throw new Error("a safe reason")
            })
          })
        }`
      )

      for (const [args, name] of [
        [["run", "--report", "functional", "tooling"], "functional-tooling"],
        [["job", "fast"], "fast"],
      ] as const) {
        const reportFile = join(root, `test-reports/${name}.json`)
        const run = (mode: string) => {
          // The one of an earlier run may not stay.
          mkdirSync(dirname(reportFile), { recursive: true })
          writeFileSync(reportFile, "{}")
          writeFileSync(summary, "")
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            GITHUB_ACTIONS: "true",
            GITHUB_STEP_SUMMARY: summary,
            PROBE: mode,
          }
          Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
          const { status, stdout, stderr } = spawnSync(
            process.execPath,
            ["scripts/suite-run.mts", ...args],
            { cwd: root, env, encoding: "utf8" }
          )
          const report = existsSync(reportFile) ? readFileSync(reportFile, "utf8") : ""
          const outputs = { stdout, stderr, summary: readFileSync(summary, "utf8"), report }
          // Only whether each output has it, so that a failure here does not write it either.
          const has = (part: string | RegExp) =>
            Object.entries(outputs).flatMap(([output, said]) =>
              (typeof part === "string" ? said.includes(part) : part.test(said)) ? [output] : []
            )
          for (const [index, text] of texts.entries()) {
            assert.deepEqual(has(text), [], `${name} ${mode}: says the text ${index + 1}`)
          }
          assert.deepEqual(has(/fixture-|Fictional|Invented title/), [], `${name} ${mode}`)
          assert.deepEqual(has("Caju"), [], `${name} ${mode}: says the word`)
          // The annotations of Vitest without their text, which still lead to the line.
          const closed = stdout.match(
            /^::error file=[^,:]*page-text-probe\.test\.ts,line=\d+,column=\d+::\(a line/gm
          )
          return { status, has, report, closed: closed?.length ?? 0 }
        }

        // A failure with a legitimate name: the report is there, without the line that quotes the text.
        const messages = run("messages")
        // Vitest chooses by itself which of the two streams has an error.
        const isIn = (part: string, outputs: readonly string[]) => {
          const own = messages.has(part)
          for (const output of outputs) assert.ok(own.includes(output), `${part}: not in ${output}`)
        }
        assert.equal(messages.status, 1)
        const document = JSON.parse(messages.report) as JobReport
        const files = document.units.flatMap((unit) => unit.files)
        assert.deepEqual(files.map(({ file }) => file).sort(), [vitestProbe, nodeProbe].sort())
        for (const { file, outcomes, failures } of files) {
          assert.deepEqual(
            outcomes.map(({ title, status }) => [title, status]),
            [
              ["has a legitimate title", "failed"],
              ["fails for another reason", "failed"],
            ],
            file
          )
          const [quoting, safe] = failures.map(({ message }) => message)
          assert.equal(quoting?.includes(LEFT_OUT), true, file)
          assert.equal(quoting?.includes("page-text-probe"), true, `${file}: the place`)
          assert.equal(safe?.includes("a safe reason"), true, file)
          isIn(`${file} failed`, ["stderr", "summary"])
        }
        isIn("a safe reason", ["stdout", "summary", "report"])
        isIn(LEFT_OUT, ["stdout", "stderr", "summary", "report"])
        assert.equal(messages.closed, 1)
        // A legitimate one is whole, with its name and its reason.
        const legitimate =
          /^::error file=[^,:]*page-text-probe\.test\.ts,title=[^,]* > fails for another reason,line=\d+,column=\d+::[^\n]*a safe reason/m
        assert.deepEqual(messages.has(legitimate), ["stdout"])

        // Names that a test makes of a text: there is no report, not even the one of before.
        const names = run("names")
        assert.equal(names.status, 1)
        assert.equal(existsSync(reportFile), false)
        for (const file of [vitestProbe, nodeProbe]) {
          const said = `::error::the name of a test in ${file} has a text of the pages`
          assert.deepEqual(names.has(said), ["stderr"], file)
          assert.deepEqual(names.has(`::error::${file} failed`), ["stderr"], file)
        }
        assert.ok(names.has("a safe reason").includes("stdout"))

        // A name that is a single word, from another file, in a failure whose message does not say it.
        // As it is, and as an address writes it.
        for (const mode of ["heading", "encoded"]) {
          const heading = run(mode)
          assert.equal(heading.status, 1, mode)
          assert.equal(existsSync(reportFile), false, mode)
          for (const file of [vitestProbe, nodeProbe]) {
            const said = `::error::the name of a test in ${file} has a text of the pages`
            assert.deepEqual(heading.has(said), ["stderr"], `${mode} ${file}`)
            assert.deepEqual(heading.has(`::error::${file} failed`), ["stderr"], `${mode} ${file}`)
          }
          assert.equal(heading.closed, 2, mode)
          assert.deepEqual(heading.has(legitimate), ["stdout"], mode)
        }

        // A group of Node that fails before it has any test is only in the name of its failure.
        const group = run("group")
        assert.equal(group.status, 1)
        assert.equal(existsSync(reportFile), false)
        assert.deepEqual(
          group.has(`::error::the name of a test in ${nodeProbe} has a text of the pages`),
          ["stderr"]
        )
        assert.deepEqual(group.has(`::error::${nodeProbe} failed`), ["stderr"])

        // The single word is all that an error says, and the name is a legitimate one: the failure is kept.
        const message = run("message")
        assert.equal(message.status, 1)
        const kept = (JSON.parse(message.report) as JobReport).units.flatMap((unit) => unit.files)
        assert.deepEqual(kept.map(({ file }) => file).sort(), [vitestProbe, nodeProbe].sort())
        for (const { file, outcomes, failures } of kept) {
          assert.deepEqual(
            outcomes.slice(2).map(({ title, status }) => [title, status]),
            [
              ["has a neutral title", "failed"],
              ["has a cause", "failed"],
            ],
            file
          )
          const [neutral, cause] = failures.slice(2).map((failure) => failure.message)
          assert.equal(neutral?.startsWith(`${LEFT_OUT}\n`), true, file)
          assert.equal(neutral?.includes("page-text-probe"), true, `${file}: the place`)
          assert.equal(cause?.includes("an outer reason"), true, file)
        }
        for (const part of ["has a neutral title", "an outer reason"]) {
          const own = message.has(part)
          for (const output of ["stdout", "summary", "report"]) {
            assert.ok(own.includes(output), `${part}: not in ${output}`)
          }
        }
        // The one of the value, the one of the cause and the one that quotes a title.
        assert.equal(message.closed, 3)
        assert.deepEqual(message.has(legitimate), ["stdout"])

        // The reporter for GitHub names what passed after a retry in the summary, and our parser in its error.
        const retry = run("retry")
        assert.equal(retry.status, 2)
        assert.equal(existsSync(reportFile), false)
        assert.deepEqual(retry.has("## Vitest Test Report"), ["summary"])
        const refused =
          "the results of the tests were refused, and the reason has a text of the pages"
        assert.deepEqual(retry.has(refused), ["stderr"])
      }

      // The final job, with a report that an older runner could have kept. This copy has no commit and nobody
      // confirms the event, so it stops before it asks GitHub for anything.
      const received = join(holder, "received")
      mkdirSync(received)
      const verify = (title: string) => {
        const context = { runner: "vitest", environment: [] }
        const outcome = { file: vitestProbe, groups: ["a group"], title, status: "passed", context }
        const files = [{ file: vitestProbe, durationMs: 1, outcomes: [outcome], failures: [] }]
        const unit = { project: "functional", part: "1/1", exitCode: 0, durationMs: 1 }
        const report = { job: "fast", units: [{ ...unit, context, files }] }
        writeFileSync(join(received, "fast.json"), JSON.stringify(report))
        writeFileSync(summary, "")
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REPOSITORY: "invented/portfolio",
          GITHUB_STEP_SUMMARY: summary,
          NEEDS: JSON.stringify({ plan: { result: "success" } }),
          RECOVERY_SHA: "",
        }
        for (const name of ["NODE_TEST_CONTEXT", "GH_TOKEN", "GITHUB_TOKEN"]) {
          Reflect.deleteProperty(env, name)
        }
        const { status, stdout, stderr } = spawnSync(
          process.execPath,
          ["scripts/suite-run.mts", "verify", received, join(holder, "no-measurements")],
          { cwd: root, env, encoding: "utf8" }
        )
        const said = `${stdout}${stderr}${readFileSync(summary, "utf8")}`
        assert.equal(status, 1)
        assert.equal(said.includes("Caju"), false)
        assert.equal(existsSync(join(root, "test-inventory")), false)
        return said.includes(`the name of a test in ${vitestProbe} has a text of the pages`)
      }
      assert.equal(verify(encodeURIComponent(word)), true)
      assert.equal(verify("a legitimate title"), false)
    } finally {
      rmSync(holder, { recursive: true, force: true })
    }
  })

  it("rejects real Vitest expected failures, including suite options, while preserving skip and todo", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-vitest-fails-"))
    const relDirectory = directory.slice(ROOT.length + 1)
    const config = join(directory, "vitest.config.mjs")
    const output = join(directory, "result.json")
    const caseFile = join(directory, "cases.jsonl")
    const failsFile = join(directory, "fails.test.ts")
    const plainFile = join(directory, "plain.test.ts")
    try {
      writeFileSync(
        config,
        `export default { test: { projects: [{ test: {
          name: "fails-evidence",
          root: ${JSON.stringify(ROOT)},
          include: [${JSON.stringify(`${relDirectory}/*.test.ts`)}],
          environment: "node",
        } }] } }\n`
      )
      writeFileSync(
        failsFile,
        `import { describe, expect, it } from "vitest"
        it("passes", () => { expect(1).toBe(1) })
        it.skip("skipped", () => {})
        it.todo("todo")
        it.fails("expected failure", () => { expect(1).toBe(2) })
        describe("suite expected failure", { fails: true }, () => {
          it("nested expected failure", () => { expect(1).toBe(2) })
        })
        it("direct retry", { retry: 1 }, (ctx) => {
          if (ctx.task.result?.retryCount === 0) expect(1).toBe(2)
        })
        describe("suite retry", { retry: 1 }, () => {
          it("inherited retry", (ctx) => {
            if (ctx.task.result?.retryCount === 0) expect(1).toBe(2)
          })
        })`
      )
      writeFileSync(
        plainFile,
        `import { describe, expect, it } from "vitest"
        it("plain pass", () => { expect(1).toBe(1) })
        it.skip("plain skipped", () => {})
        it.todo("plain todo")
        describe.skip("plain skipped suite", () => { it("hidden", () => {}) })`
      )
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=development`.trim(),
        PORTFOLIO_SUITE_VITEST_CASE_EVIDENCE: caseFile,
      }
      const result = spawnSync(
        process.execPath,
        [
          join(ROOT, "apps/api/node_modules/vitest/vitest.mjs"),
          "run",
          "--config",
          config,
          "--project",
          "fails-evidence",
          `--outputFile.json=${output}`,
          "--reporter=json",
          "--reporter=./scripts/suite-vitest-reporter.mts",
          `${relDirectory}/fails.test.ts`,
          `${relDirectory}/plain.test.ts`,
        ],
        { cwd: ROOT, env, encoding: "utf8" }
      )
      assert.equal(result.status, 0, result.stderr)
      const rawJson = readFileSync(output, "utf8")
      const parsed = JSON.parse(rawJson) as {
        testResults: {
          name: string
          assertionResults: { title?: string; status?: string }[]
        }[]
      }
      const assertion = (file: string, title: string) =>
        parsed.testResults
          .find((entry) => entry.name.endsWith(file))
          ?.assertionResults.find((entry) => entry.title === title)?.status
      assert.equal(assertion("fails.test.ts", "expected failure"), "passed")
      assert.equal(assertion("fails.test.ts", "nested expected failure"), "passed")
      assert.equal(assertion("fails.test.ts", "skipped"), "skipped")
      assert.equal(assertion("fails.test.ts", "todo"), "todo")
      assert.equal(assertion("fails.test.ts", "direct retry"), "passed")
      assert.equal(assertion("fails.test.ts", "inherited retry"), "passed")
      const cases = readFileSync(caseFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      const expectedCases = cases.filter(
        (entry) =>
          typeof entry.moduleId === "string" &&
          entry.moduleId.endsWith("fails.test.ts") &&
          (entry.title === "expected failure" || entry.title === "nested expected failure")
      )
      assert.equal(expectedCases.length, 2)
      assert.ok(expectedCases.every((entry) => entry.fails === true))
      const retryCases = cases.filter(
        (entry) =>
          typeof entry.moduleId === "string" &&
          entry.moduleId.endsWith("fails.test.ts") &&
          (entry.title === "direct retry" || entry.title === "inherited retry")
      )
      assert.equal(retryCases.length, 2)
      assert.ok(
        retryCases.every(
          (entry) =>
            entry.attempts === 2 &&
            entry.retry === 1 &&
            entry.repeats === 0 &&
            entry.repeatCount === 0
        )
      )
      const context = makeContext("vitest", [], { vitestProject: "fails-evidence" })
      assert.throws(
        () =>
          parseVitest(rawJson, context, {
            setup: [],
            reporter: [],
            cases,
          }),
        /Vitest expected failure \(fails\) is not a raw pass/
      )
      // Filtering to the retried assertions proves both direct and inherited retry are refused
      // from the real worker evidence even though the JSON reporter reports passed.
      const retryJson = JSON.stringify({
        ...parsed,
        testResults: parsed.testResults
          .map((entry) => ({
            ...entry,
            assertionResults: entry.assertionResults.filter(
              (result) => result.title === "direct retry" || result.title === "inherited retry"
            ),
          }))
          .filter((entry) => entry.assertionResults.length > 0),
      })
      assert.throws(
        () =>
          parseVitest(retryJson, context, {
            setup: [],
            reporter: [],
            cases: retryCases,
          }),
        /Vitest retry is not authorized/
      )
      // Filtering to the ordinary file keeps skip and todo as non-executed outcomes.
      const plainJson = JSON.stringify({
        ...parsed,
        testResults: parsed.testResults.filter((entry) => entry.name.endsWith("plain.test.ts")),
      })
      const plainCases = cases.filter(
        (entry) => typeof entry.moduleId === "string" && entry.moduleId.endsWith("plain.test.ts")
      )
      const files = parseVitest(plainJson, context, { setup: [], reporter: [], cases: plainCases })
      assert.deepEqual(
        files[0]?.outcomes.map(({ groups, title, status }) => [groups, title, status]),
        [
          [[], "plain pass", "passed"],
          [[], "plain skipped", "skipped"],
          [[], "plain todo", "todo"],
          [["plain skipped suite"], "hidden", "skipped"],
        ]
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("rejects a Node test expectFailure that the runner reports as passed", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-node-expect-failure-"))
    const file = join(directory, "expected.test.mjs")
    try {
      writeFileSync(
        file,
        `import { expectFailure, test } from "node:test"
        import assert from "node:assert/strict"
        test("normal", () => { assert.equal(1, 1) })
        expectFailure("expected failure", () => { assert.equal(1, 2) })`
      )
      const report = parseNode(nodeRun(directory, [file]), ctx("node"))[0]
      assert.ok(report)
      const outcome = report.outcomes.find(({ title }) => title === "expected failure")
      assert.equal(outcome?.status, "failed")
      assert.match(
        report.failures.find(({ name }) => name === "expected failure")?.message ?? "",
        /expectFailure is not a raw pass/
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("links the real root Vitest config for process, records its worker evidence and drives unitProblems", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-process-evidence-"))
    const output = join(directory, "report.json")
    const setupFile = join(directory, "setup.jsonl")
    const reporterFile = join(directory, "reporter.jsonl")
    const caseFile = join(directory, "cases.jsonl")
    const target = "packages/db/src/testing/server-log.test.ts"
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=development`.trim(),
      PORTFOLIO_SUITE_VITEST_SETUP_EVIDENCE: setupFile,
      PORTFOLIO_SUITE_VITEST_REPORTER_EVIDENCE: reporterFile,
      PORTFOLIO_SUITE_VITEST_CASE_EVIDENCE: caseFile,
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
      const readEvidence = (path: string): unknown[] =>
        readFileSync(path, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as unknown)
      const evidence: VitestEvidence = {
        setup: readEvidence(setupFile),
        reporter: readEvidence(reporterFile),
        cases: readEvidence(caseFile),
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
      assert.equal(evidence.cases.length, reportJson.numPassedTests)
      assert.ok(
        evidence.cases.every((entry) => {
          const item = entry as Record<string, unknown>
          return (
            item.fails === false &&
            item.retry === 0 &&
            item.repeats === 0 &&
            item.repeatCount === 0 &&
            item.attempts === 1
          )
        })
      )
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
        {
          ...report,
          evidence: {
            vitest: {
              setup: [],
              reporter: evidence.reporter,
              cases: evidence.cases,
            },
          },
        },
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

  it("links the real root Vitest dom project in an external copy for classified files outside src while keeping web setup and alias", () => {
    const cleanEnv = (): NodeJS.ProcessEnv =>
      Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
    const holder = mkdtempSync(join(tmpdir(), "suite-dom-copy-"))
    const root = join(holder, "checkout")
    const output = join(holder, "report.json")
    const listFile = join(holder, "list.json")
    const stem = `suite-dom-probe-${process.pid}-${Date.now()}`
    const webSrcProbe = `apps/web/src/test/${stem}.test.tsx`
    const webProbe = `apps/web/test/${stem}.test.tsx`
    const packageProbe = `packages/access/src/${stem}.test.ts`
    const probes = [webSrcProbe, webProbe, packageProbe]
    const env: NodeJS.ProcessEnv = {
      ...cleanEnv(),
      ASTRO_TELEMETRY_DISABLED: "1",
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=development`.trim(),
    }
    Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
    try {
      copyCheckout(root)
      for (const probe of probes) {
        assert.equal(
          existsSync(join(ROOT, probe)),
          false,
          `probe already exists in original: ${probe}`
        )
      }
      writeFileSync(
        join(root, webSrcProbe),
        `// @vitest-environment happy-dom
        import { expect, it } from "vitest"
        it("runs the apps/web/src/test probe under dom", () => {
          expect(document).toBeDefined()
        })`
      )
      writeFileSync(
        join(root, webProbe),
        `// @vitest-environment happy-dom
        import { expect, it } from "vitest"
        import { THEME_STORAGE_KEY } from "@/theme/theme"
        it("runs the apps/web/test probe with setup and alias", () => {
          document.body.innerHTML = '<div id="probe"></div>'
          expect(document.getElementById("probe")).toBeInTheDocument()
          expect(THEME_STORAGE_KEY).toBe("theme")
        })`
      )
      writeFileSync(
        join(root, packageProbe),
        `// @vitest-environment happy-dom
        import { expect, it } from "vitest"
        it("runs the packages probe under dom", () => {
          expect(document).toBeDefined()
          expect(typeof window).toBe("object")
        })`
      )
      const pages = "apps/web/src/pages/_pages.test.ts"
      const result = spawnSync(
        process.execPath,
        [
          join(root, "apps/api/node_modules/vitest/vitest.mjs"),
          "run",
          "--config",
          "vitest.config.mts",
          "--project",
          "dom",
          `--outputFile.json=${output}`,
          "--reporter=default",
          "--reporter=json",
          pages,
          webSrcProbe,
          webProbe,
          packageProbe,
        ],
        { cwd: root, env, encoding: "utf8" }
      )
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
      const report = JSON.parse(readFileSync(output, "utf8")) as {
        numFailedTests?: unknown
        testResults?: {
          name?: unknown
          assertionResults?: { title?: unknown; status?: unknown }[]
        }[]
      }
      assert.equal(report.numFailedTests, 0)
      assert.ok(Array.isArray(report.testResults))
      assert.equal(report.testResults.length, 4)
      const bySuffix = (suffix: string) =>
        report.testResults?.find(
          (entry) => typeof entry.name === "string" && entry.name.endsWith(suffix)
        )
      for (const suffix of [pages, webSrcProbe, webProbe, packageProbe]) {
        const entry = bySuffix(suffix)
        assert.ok(entry, `missing real Vitest result for ${suffix}`)
        const assertions = entry.assertionResults ?? []
        assert.ok(assertions.length > 0, `no assertions for ${suffix}`)
        assert.ok(
          assertions.every(({ status }) => status === "passed"),
          `non-passing assertion for ${suffix}`
        )
      }
      assert.equal(
        bySuffix(webSrcProbe)?.assertionResults?.[0]?.title,
        "runs the apps/web/src/test probe under dom"
      )
      assert.equal(
        bySuffix(webProbe)?.assertionResults?.[0]?.title,
        "runs the apps/web/test probe with setup and alias"
      )
      assert.equal(
        bySuffix(packageProbe)?.assertionResults?.[0]?.title,
        "runs the packages probe under dom"
      )

      // Listing must resolve the same exact multiset as classification: the inherited web glob
      // cannot add non-DOM files, and every classified DOM path appears once.
      const listedDom = spawnSync(
        process.execPath,
        [
          join(root, "apps/api/node_modules/vitest/vitest.mjs"),
          "list",
          "--filesOnly",
          "--config=vitest.config.mts",
          "--project=dom",
          `--json=${listFile}`,
        ],
        { cwd: root, env, encoding: "utf8" }
      )
      assert.equal(listedDom.status, 0, `${listedDom.stdout}\n${listedDom.stderr}`)
      const listedFiles = (
        JSON.parse(readFileSync(listFile, "utf8")) as {
          file?: unknown
          projectName?: unknown
        }[]
      ).map((entry) => {
        assert.equal(entry.projectName, "dom")
        assert.equal(typeof entry.file, "string")
        return relative(root, entry.file as string).replaceAll("\\", "/")
      })
      const classified = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          'import { classify, readSources } from "./scripts/suite-projects.mts"; process.stdout.write(JSON.stringify(classify(readSources()).get("dom") ?? []))',
        ],
        { cwd: root, env: { ...cleanEnv(), ASTRO_TELEMETRY_DISABLED: "1" }, encoding: "utf8" }
      )
      assert.equal(classified.status, 0, classified.stderr)
      const plannedDom = JSON.parse(classified.stdout) as string[]
      assert.deepEqual(
        [...listedFiles].sort(),
        [...plannedDom].sort(),
        "dom project listing differs from classification"
      )
      for (const probe of probes) {
        assert.ok(plannedDom.includes(probe), `classification missed ${probe}`)
        assert.equal(
          listedFiles.filter((file) => file === probe).length,
          1,
          `listing missed or duplicated ${probe}`
        )
      }
      assert.equal(
        listedFiles.includes("apps/web/src/deploy/smoke-args.test.ts"),
        false,
        "non-DOM web file leaked into the dom project"
      )
      for (const probe of probes) {
        assert.equal(
          existsSync(join(ROOT, probe)),
          false,
          `test wrote probe into the original checkout: ${probe}`
        )
      }
    } finally {
      rmSync(holder, { recursive: true, force: true })
    }
  })

  it("loads the real setups, alias and reporters from a checkout whose path has spaces and accents", () => {
    const holder = mkdtempSync(join(tmpdir(), "suite-path-copy-"))
    const root = join(holder, "código do portfólio")
    const env: NodeJS.ProcessEnv = {
      // The runner of GitHub has variables that the start of Playwright refuses, as the suite knows.
      ...safeEnvironment(process.env),
      ASTRO_TELEMETRY_DISABLED: "1",
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=development`.trim(),
      PORTFOLIO_SUITE_VITEST_SETUP_EVIDENCE: join(holder, "setup.jsonl"),
      PORTFOLIO_E2E_MODE: "production",
    }
    Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
    const run = (cwd: string, args: string[], own: NodeJS.ProcessEnv = {}): string => {
      const result = spawnSync(process.execPath, args, {
        cwd,
        env: { ...env, ...own },
        encoding: "utf8",
      })
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
      return result.stdout
    }
    try {
      copyCheckout(root)
      // Vitest also accepts a URL-encoded setup, so the run below would not notice one.
      const setups = run(root, [
        ...["--input-type=module", "--eval"],
        `import config from "./vitest.config.mts"
        const own = config.test.projects.filter(({ extends: base }) => base === undefined)
        process.stdout.write(JSON.stringify(own.map(({ test }) => test.setupFiles.at(-1))))`,
      ])
      const setup = join(root, "scripts/suite-vitest-evidence-setup.mts")
      assert.deepEqual([...new Set(JSON.parse(setups) as string[])], [setup])
      const probe = "packages/access/src/suite-path-probe.test.ts"
      writeFileSync(
        join(root, probe),
        `import { expect, it } from "vitest"
        import { THEME_STORAGE_KEY } from "@/theme/theme"
        it("resolves the alias", () => { expect(THEME_STORAGE_KEY).toBe("theme") })`
      )
      run(root, [
        "apps/api/node_modules/vitest/vitest.mjs",
        ...["run", "--config", "vitest.config.mts", "--project", "functional", probe],
      ])
      assert.deepEqual(JSON.parse(readFileSync(join(holder, "setup.jsonl"), "utf8")), {
        testPath: join(root, probe),
        environment: "node",
      })

      const spec = "apps/web/e2e/suite-path-probe.spec.ts"
      writeFileSync(
        join(root, spec),
        `import { expect, test } from "./playwright-test"
        test("needs no page", () => { expect(1).toBe(1) })`
      )
      const diagnostic = openDiagnosticRun({
        mode: "production",
        suite: "release",
        reports: holder,
        diagnosticsDirectory: join(holder, "diagnostics"),
        temporaryRoot: holder,
        write: () => {},
      })
      run(
        join(root, "apps/web"),
        [
          "node_modules/@playwright/test/cli.js",
          ...["test", "--project=desktop", "suite-path-probe"],
        ],
        diagnostic.env
      )
      diagnostic.close()
      assert.deepEqual(JSON.parse(readFileSync(join(holder, "production.evidence"), "utf8")), {
        mode: "production",
        occurrences: [
          {
            file: spec,
            groups: [],
            title: "needs no page",
            project: "desktop",
            browser: "chromium",
          },
        ],
      })
    } finally {
      rmSync(holder, { recursive: true, force: true })
    }
  })

  it("accepts one skipped and one passed Vitest homonym in either order and rejects wrong attempt multisets", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-vitest-homonyms-"))
    const relDirectory = directory.slice(ROOT.length + 1)
    const config = join(directory, "vitest.config.mjs")
    const output = join(directory, "result.json")
    const caseFile = join(directory, "cases.jsonl")
    const target = `${relDirectory}/homonyms.test.ts`
    try {
      writeFileSync(
        config,
        `export default { test: { projects: [{ test: {
          name: "homonyms",
          root: ${JSON.stringify(ROOT)},
          include: [${JSON.stringify(`${relDirectory}/*.test.ts`)}],
          environment: "node",
        } }] } }\n`
      )
      writeFileSync(
        join(ROOT, target),
        `import { describe, expect, it } from "vitest"
        it.skip("same", () => {})
        it("same", () => { expect(1).toBe(1) })
        describe("reverse", () => {
          it("same2", () => { expect(1).toBe(1) })
          it.skip("same2", () => {})
        })
        it("both pass", () => { expect(1).toBe(1) })
        it("both pass", () => { expect(1).toBe(1) })
        it.skip("both skip", () => {})
        it.skip("both skip", () => {})`
      )
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=development`.trim(),
        PORTFOLIO_SUITE_VITEST_CASE_EVIDENCE: caseFile,
      }
      Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
      const result = spawnSync(
        process.execPath,
        [
          join(ROOT, "apps/api/node_modules/vitest/vitest.mjs"),
          "run",
          "--config",
          config,
          "--project",
          "homonyms",
          `--outputFile.json=${output}`,
          "--reporter=json",
          "--reporter=./scripts/suite-vitest-reporter.mts",
          target,
        ],
        { cwd: ROOT, env, encoding: "utf8" }
      )
      assert.equal(result.status, 0, result.stderr)
      const raw = readFileSync(output, "utf8")
      const parsed = JSON.parse(raw) as {
        testResults: { assertionResults: unknown[]; [key: string]: unknown }[]
      }
      const cases = readFileSync(caseFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      const project = {
        name: "homonyms",
        runner: "vitest",
        summary: "",
        include: [`${relDirectory}/*.test.ts`],
        division: { kind: "shards", total: 1 },
        needs: {},
        timeout: 5,
      } as Project
      const unit: Unit = { project: "homonyms", part: "local", files: [target], env: {} }
      const baseContext = unitContext(project, unit, {})
      const evidence: VitestEvidence = {
        setup: [{ testPath: join(ROOT, target), environment: "node" }],
        reporter: [{ moduleId: join(ROOT, target), project: "homonyms" }],
        cases,
      }
      const files = parseVitest(raw, baseContext, evidence)
      const statuses = files[0]?.outcomes.map(({ status }) => status) ?? []
      assert.equal(statuses.filter((status) => status === "passed").length, 4)
      assert.equal(statuses.filter((status) => status === "skipped").length, 4)
      const reversedRaw = JSON.stringify({
        ...parsed,
        testResults: parsed.testResults.map((entry) => ({
          ...entry,
          assertionResults: [...entry.assertionResults].reverse(),
        })),
      })
      assert.doesNotThrow(() =>
        parseVitest(reversedRaw, baseContext, { ...evidence, cases: [...cases].reverse() })
      )
      assert.deepEqual(
        cases
          .filter((entry) => entry.title === "same")
          .map((entry) => entry.attempts)
          .sort(),
        [0, 1]
      )
      const withAttempts = (title: string, attempts: readonly number[]) => {
        let index = 0
        return cases.map((entry) =>
          entry.title === title ? { ...entry, attempts: attempts[index++] } : entry
        )
      }
      for (const attempts of [
        [0, 0],
        [1, 1],
      ] as const) {
        assert.throws(
          () =>
            parseVitest(raw, baseContext, {
              ...evidence,
              cases: withAttempts("same", attempts),
            }),
          /invalid Vitest attempts evidence/
        )
      }
      const report: UnitReport = {
        project: "homonyms",
        part: "local",
        exitCode: 0,
        durationMs: 1,
        context: baseContext,
        files,
        evidence: { vitest: evidence },
      }
      const job: Job = {
        name: "homonyms",
        units: [unit],
        install: false,
        docker: false,
        postgres: false,
        postgresImage: false,
        timeout: 5,
      }
      const plan = planProblems([job], [{ job: "homonyms", units: [report] }], [], [project])
      assert.match(plan.join("\n"), /skipped "same" without a declared reason/)
      const skipContext = {
        runner: "vitest" as const,
        environment: baseContext.environment,
        vitestProject: "homonyms",
        workerEnvironment: "node",
      }
      const declarations = [
        { file: target, groups: [], title: "same", reason: "probe", context: skipContext },
        {
          file: target,
          groups: ["reverse"],
          title: "same2",
          reason: "probe",
          context: skipContext,
        },
        { file: target, groups: [], title: "both skip", reason: "probe", context: skipContext },
        { file: target, groups: [], title: "both skip", reason: "probe", context: skipContext },
      ]
      assert.deepEqual(
        planProblems([job], [{ job: "homonyms", units: [report] }], declarations, [project]),
        []
      )
      for (const attempts of [
        [0, 0],
        [1, 1],
      ] as const) {
        assert.match(
          unitProblems(
            unit,
            {
              ...report,
              evidence: {
                vitest: { ...evidence, cases: withAttempts("same", attempts) },
              },
            },
            declarations,
            project,
            baseContext
          ).join("\n"),
          /invalid Vitest attempts evidence/
        )
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("rejects real Vitest explicit and inherited repeats while accepting the plain and skipped controls and reopening the gate", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-vitest-repeats-"))
    const relDirectory = directory.slice(ROOT.length + 1)
    const config = join(directory, "vitest.config.mjs")
    const output = join(directory, "result.json")
    const caseFile = join(directory, "cases.jsonl")
    const repeatLog = join(directory, "repeat.log")
    const target = `${relDirectory}/repeats.test.ts`
    try {
      writeFileSync(
        config,
        `export default { test: { projects: [{ test: {
          name: "repeats-evidence",
          root: ${JSON.stringify(ROOT)},
          include: [${JSON.stringify(`${relDirectory}/*.test.ts`)}],
          environment: "node",
        } }] } }\n`
      )
      writeFileSync(
        join(ROOT, target),
        `import { appendFileSync } from "node:fs"
        import { describe, expect, it } from "vitest"
        const log = ${JSON.stringify(repeatLog)}
        it("plain control", () => { expect(1).toBe(1) })
        it.skip("skipped control", () => {})
        it("repeat direct", { repeats: 1 }, () => {
          appendFileSync(log, "direct\\n")
          expect(1).toBe(1)
        })
        describe("repeat suite", { repeats: 1 }, () => {
          it("repeat inherited", () => {
            appendFileSync(log, "inherited\\n")
            expect(1).toBe(1)
          })
        })`
      )
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=development`.trim(),
        PORTFOLIO_SUITE_VITEST_CASE_EVIDENCE: caseFile,
      }
      Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
      const result = spawnSync(
        process.execPath,
        [
          join(ROOT, "apps/api/node_modules/vitest/vitest.mjs"),
          "run",
          "--config",
          config,
          "--project",
          "repeats-evidence",
          `--outputFile.json=${output}`,
          "--reporter=json",
          "--reporter=./scripts/suite-vitest-reporter.mts",
          target,
        ],
        { cwd: ROOT, env, encoding: "utf8" }
      )
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
      const runs = readFileSync(repeatLog, "utf8").split("\n").filter(Boolean)
      assert.equal(runs.filter((line) => line === "direct").length, 2)
      assert.equal(runs.filter((line) => line === "inherited").length, 2)
      const raw = readFileSync(output, "utf8")
      const parsed = JSON.parse(raw) as {
        testResults: { assertionResults: { title?: string; [key: string]: unknown }[] }[]
      }
      const cases = readFileSync(caseFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      const fields = (title: string) => {
        const entry = cases.find((item) => item.title === title)
        assert.ok(entry, `missing real case evidence for ${title}`)
        return {
          attempts: entry.attempts,
          retry: entry.retry,
          repeats: entry.repeats,
          repeatCount: entry.repeatCount,
        }
      }
      assert.deepEqual(fields("plain control"), {
        attempts: 1,
        retry: 0,
        repeats: 0,
        repeatCount: 0,
      })
      assert.deepEqual(fields("skipped control"), {
        attempts: 0,
        retry: 0,
        repeats: 0,
        repeatCount: 0,
      })
      for (const title of ["repeat direct", "repeat inherited"]) {
        assert.deepEqual(fields(title), {
          attempts: 1,
          retry: 0,
          repeats: 1,
          repeatCount: 1,
        })
      }
      const project = {
        name: "repeats-evidence",
        runner: "vitest",
        summary: "",
        include: [`${relDirectory}/*.test.ts`],
        division: { kind: "shards", total: 1 },
        needs: {},
        timeout: 5,
      } as Project
      const unit: Unit = { project: "repeats-evidence", part: "local", files: [target], env: {} }
      const baseContext = unitContext(project, unit, {})
      const evidence: VitestEvidence = {
        setup: [{ testPath: join(ROOT, target), environment: "node" }],
        reporter: [{ moduleId: join(ROOT, target), project: "repeats-evidence" }],
        cases,
      }
      const filterAssertions = (keep: (title: string | undefined) => boolean) =>
        JSON.stringify({
          ...parsed,
          testResults: parsed.testResults.map((entry) => ({
            ...entry,
            assertionResults: entry.assertionResults.filter((assertion) => keep(assertion.title)),
          })),
        })
      assert.throws(
        () =>
          parseVitest(
            filterAssertions((title) => title?.startsWith("repeat") === true),
            baseContext,
            {
              ...evidence,
              cases: cases.filter((entry) => String(entry.title).startsWith("repeat")),
            }
          ),
        /Vitest repeats is not authorized/
      )
      const controlRaw = filterAssertions((title) => title?.startsWith("repeat") !== true)
      const controlCases = cases.filter((entry) => !String(entry.title).startsWith("repeat"))
      const controlEvidence: VitestEvidence = { ...evidence, cases: controlCases }
      const controlFiles = parseVitest(controlRaw, baseContext, controlEvidence)
      assert.deepEqual(
        controlFiles[0]?.outcomes.map(({ title, status }) => [title, status]),
        [
          ["plain control", "passed"],
          ["skipped control", "skipped"],
        ]
      )
      const declaration = {
        file: target,
        groups: [],
        title: "skipped control",
        reason: "probe",
        context: {
          runner: "vitest" as const,
          environment: baseContext.environment,
          vitestProject: "repeats-evidence",
          workerEnvironment: "node",
        },
      }
      const controlReport: UnitReport = {
        project: "repeats-evidence",
        part: "local",
        exitCode: 0,
        durationMs: 1,
        context: baseContext,
        files: controlFiles,
        evidence: { vitest: controlEvidence },
      }
      assert.deepEqual(unitProblems(unit, controlReport, [declaration], project, baseContext), [])
      const plain = controlCases.find((entry) => entry.title === "plain control")
      assert.ok(plain)
      for (const [changes, pattern] of [
        [{ repeats: 1 }, /Vitest repeats is not authorized/],
        [{ repeatCount: 1 }, /Vitest repeats is not authorized/],
        [{ repeats: -1 }, /malformed/],
        [{ repeatCount: "1" }, /malformed/],
      ] as const) {
        assert.match(
          unitProblems(
            unit,
            {
              ...controlReport,
              evidence: {
                vitest: {
                  ...controlEvidence,
                  cases: controlCases.map((entry) =>
                    entry === plain ? { ...entry, ...changes } : entry
                  ),
                },
              },
            },
            [declaration],
            project,
            baseContext
          ).join("\n"),
          pattern
        )
      }
      const { repeats: _repeats, ...withoutRepeats } = plain
      void _repeats
      assert.match(
        unitProblems(
          unit,
          {
            ...controlReport,
            evidence: {
              vitest: {
                ...controlEvidence,
                cases: controlCases.map((entry) => (entry === plain ? withoutRepeats : entry)),
              },
            },
          },
          [declaration],
          project,
          baseContext
        ).join("\n"),
        /malformed/
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
