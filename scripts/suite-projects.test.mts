import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"
import * as ts from "typescript"

import { type Artifact, closestRun } from "./suite-baseline.mts"
import { affectedTests, changedFiles } from "./suite-changes.mts"
import { Repository } from "./suite-files.mts"
import {
  classify,
  divide,
  type Exceptions,
  fileKeys,
  filterFor,
  planJobs,
  type Project,
  PROJECTS,
  projectsFor,
  readDurations,
  readSources,
  ROOT,
  RUNBOOK_FILE,
  RUNBOOK_PARTS,
  runbookProject,
  shard,
} from "./suite-projects.mts"
import {
  declaredSkips,
  type JobReport,
  parseNode,
  parsePlaywright,
  parseVitest,
  newSkipped,
  planProblems,
  removedTests,
  renderReport,
  takeInventory,
} from "./suite-report.mts"
import { childEnv, jobProblems } from "./suite-run.mts"

const project = (changes: Partial<Project>): Project => ({
  name: "rules",
  runner: "node",
  summary: "",
  include: ["rules/*.test.mts"],
  division: { kind: "shards", total: 1 },
  needs: {},
  timeout: 5,
  ...changes,
})

// A disposable repository with these files, outside the variables that a Git hook sets.
const inRepository = (files: Record<string, string>, work: (root: string) => void): void => {
  const root = mkdtempSync(join(tmpdir(), "suite-repository-"))
  const saved = { ...process.env }
  for (const name of Object.keys(saved)) {
    if (name.startsWith("GIT_")) Reflect.deleteProperty(process.env, name)
  }
  try {
    for (const [file, content] of Object.entries(files)) write(root, file, content)
    git(root, "init", "--quiet", "--initial-branch=main")
    work(root)
  } finally {
    Object.assign(process.env, saved)
    rmSync(root, { recursive: true, force: true })
  }
}

const write = (root: string, file: string, content: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), content)
}

const git = (root: string, ...args: string[]): void => {
  const { status, stderr } = spawnSync("git", args, { cwd: root, encoding: "utf8" })
  assert.equal(status, 0, stderr)
}

const exceptions = (changes: Partial<Exceptions> = {}): Exceptions => ({
  ...{ skips: [], removals: [], support: [] },
  ...changes,
})

const SWEEP_FILE = "sweep/all.test.mts"
const SWEEP = "process.env.PART_INDEX process.env.PART_TOTAL"
const sliced = project({
  name: "sweep",
  include: ["sweep/*.test.mts"],
  division: { kind: "slices", total: 3, indexVariable: "PART_INDEX", totalVariable: "PART_TOTAL" },
})

describe("test projects of the repository", () => {
  const jobs = planJobs(readSources(), readDurations())
  const units = jobs.flatMap((job) => job.units)

  it("runs every file in one project, and once per declared part", () => {
    const byFile = classify(readSources())
    for (const project of PROJECTS) {
      const own = units.filter((unit) => unit.project === project.name)
      const files = byFile.get(project.name) ?? []
      if (project.division.kind !== "shards") {
        for (const unit of own) assert.deepEqual(unit.files, files, project.name)
        continue
      }
      const seen = own.flatMap((unit) =>
        unit.files.map((file) => {
          const filter = unit.filters?.[file]
          return filter ? `${file}#${filter.part}` : file
        })
      )
      assert.deepEqual(
        seen.filter((key) => !key.includes("#")).sort(),
        fileKeys(project, files)
          .filter((key) => !key.includes("#"))
          .sort(),
        project.name
      )
      for (const key of fileKeys(project, files).filter((item) => item.includes("#"))) {
        assert.equal(seen.filter((item) => item === key).length, 1, key)
      }
      for (const file of files) {
        const split = project.split?.find((item) => item.file === file)
        const count = own.filter((unit) => unit.files.includes(file)).length
        assert.equal(count, split ? split.parts.length : 1, `${project.name} ${file}`)
      }
      for (const unit of own) {
        assert.deepEqual(
          unit.files.filter((file) => unit.filters?.[file]),
          Object.keys(unit.filters ?? {}),
          `${project.name} ${unit.part}`
        )
      }
    }
  })

  it("measures only files or declared parts that exist", () => {
    const files = classify(readSources())
    const keys = new Set(
      PROJECTS.flatMap((project) => fileKeys(project, files.get(project.name) ?? []))
    )
    assert.deepEqual(
      Object.keys(readDurations()).filter((key) => !keys.has(key)),
      []
    )
  })

  it("proves that declared split titles cover every top-level test once", () => {
    const topLevel = (file: string): string[] => {
      const source = ts.createSourceFile(
        file,
        readFileSync(join(ROOT, file), "utf8"),
        ts.ScriptTarget.Latest,
        true
      )
      const titles: string[] = []
      for (const statement of source.statements) {
        if (!ts.isExpressionStatement(statement)) continue
        const call = statement.expression
        if (!ts.isCallExpression(call)) continue
        const name = ts.isIdentifier(call.expression) ? call.expression.text : ""
        const [first] = call.arguments
        if (!first || !["describe", "it", "test"].includes(name)) continue
        if (!ts.isStringLiteralLike(first)) {
          throw new Error(`${file}: a top-level test has no literal title`)
        }
        titles.push(first.text)
      }
      return titles
    }
    for (const project of PROJECTS) {
      for (const split of project.split ?? []) {
        const declared = split.parts.flatMap(({ titles: own }) => own)
        assert.deepEqual([...declared].sort(), topLevel(split.file).sort(), split.file)
      }
    }
  })

  it("reserves the runbook sweep as declared slices only while its file exists", () => {
    assert.equal(
      projectsFor([]).some(({ name }) => name === "runbook"),
      false
    )
    assert.equal(
      projectsFor([RUNBOOK_FILE]).some(({ name }) => name === "runbook"),
      true
    )
    assert.equal(
      PROJECTS.some(({ name }) => name === "runbook"),
      existsSync(join(ROOT, RUNBOOK_FILE))
    )
    assert.equal(RUNBOOK_PARTS, 3)
    const slices = divide(runbookProject, [RUNBOOK_FILE], {})
    assert.deepEqual(
      slices.map(({ part, env }) => [part, env]),
      [1, 2, 3].map((index) => [
        `${index}/3`,
        {
          PORTFOLIO_RUNBOOK_MUTANTS: "all",
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX: String(index),
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL: "3",
        },
      ])
    )
    for (const [index, slice] of slices.entries()) {
      const environment = childEnv(runbookProject, slice)
      assert.equal(environment.PORTFOLIO_RUNBOOK_MUTANTS, "all")
      assert.equal(environment.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX, String(index + 1))
      assert.equal(environment.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL, "3")
    }
    const fixture =
      "process.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX process.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL"
    const planned = planJobs(new Map([[RUNBOOK_FILE, fixture]]), {}, [runbookProject])
    assert.deepEqual(
      planned.map(({ name, units: [unit] }) => [name, unit?.env]),
      [1, 2, 3].map((index) => [
        `runbook ${index}/3`,
        {
          PORTFOLIO_RUNBOOK_MUTANTS: "all",
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX: String(index),
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL: "3",
        },
      ])
    )
    const source =
      "process.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX process.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL"
    classify(new Map([[RUNBOOK_FILE, source]]), [runbookProject])
    assert.throws(
      () =>
        classify(new Map([[RUNBOOK_FILE, "process.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX"]]), [
          runbookProject,
        ]),
      /does not read PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL/
    )
  })
})

describe("division of the test files", () => {
  it("refuses a file without a project, in two projects, and a project without files", () => {
    const rules = project({})
    const sources = new Map([["rules/a.test.mts", ""]])
    assert.throws(
      () => classify(new Map([...sources, ["new/b.test.mts", ""]]), [rules]),
      /new\/b\.test\.mts belongs to no project/
    )
    assert.throws(
      () => classify(sources, [rules, project({ name: "other" })]),
      /rules\/a\.test\.mts belongs to rules, other/
    )
    assert.throws(() => classify(new Map(), [rules]), /the project rules has no file/)
  })

  it("balances the shards by duration, without losing or repeating a file", () => {
    // `e` has no measurement and counts as the average.
    const shards = shard(["a", "b", "c", "d", "e"], 2, { a: 100, b: 60, c: 50, d: 5 })
    assert.deepEqual(shards, [
      ["a", "c"],
      ["b", "d", "e"],
    ])
    assert.throws(
      () => divide(project({ division: { kind: "shards", total: 2 } }), ["a"], {}),
      /2 shards for 1 pieces/
    )
  })

  it("divides a declared split file by test name without moving it", () => {
    const file = "rules/big.test.mts"
    const split = project({
      name: "split",
      include: ["rules/big.test.mts", "rules/small.test.mts"],
      division: { kind: "shards", total: 3 },
      split: [
        {
          file,
          parts: [
            { name: "one", titles: ["Suite A", "Suite B"] },
            { name: "two", titles: ["Suite (C)"] },
          ],
        },
      ],
    })
    const files = [file, "rules/small.test.mts"]
    const [first, second, third] = divide(split, files, {
      [file + "#one"]: 30,
      [file + "#two"]: 20,
      "rules/small.test.mts": 1,
    })
    assert.deepEqual(first?.files, [file])
    assert.equal(first?.filters?.[file]?.part, "one")
    assert.equal(first?.filters?.[file]?.pattern, "^(?:Suite A|Suite B)$")
    assert.deepEqual(second?.files, [file])
    assert.equal(second?.filters?.[file]?.part, "two")
    assert.equal(second?.filters?.[file]?.pattern, "^(?:Suite \\(C\\))$")
    assert.deepEqual(third?.files, ["rules/small.test.mts"])
    assert.deepEqual(shard(["a", "b", "c", "d", "e"], 2, { a: 100, b: 60, c: 50, d: 5 }), [
      ["a", "c"],
      ["b", "d", "e"],
    ])
    assert.equal(filterFor(["a.b (c)"]), "^(?:a\\.b \\(c\\))$")
    const twice = project({
      name: "twice",
      include: ["rules/*.test.mts"],
      split: [
        {
          file,
          parts: [
            { name: "one", titles: ["Suite A"] },
            { name: "two", titles: ["Suite A"] },
          ],
        },
      ],
    })
    assert.throws(() => divide(twice, [file], {}), /Suite A is in more than one part/)
    const high = project({
      name: "high",
      include: ["rules/*.test.mts"],
      division: { kind: "slices", total: 1, indexVariable: "A", totalVariable: "B" },
    })
    assert.throws(
      () =>
        classify(
          new Map([
            [file, ""],
            ["rules/small.test.mts", ""],
          ]),
          [{ ...high, split: split.split }]
        ),
      /can split files only with shards/
    )
  })

  it("repeats a file only in a project declared as sliced, which must read its part", () => {
    const [job, ...others] = planJobs(new Map([[SWEEP_FILE, SWEEP]]), {}, [sliced])
    assert.equal(others.length, 2)
    assert.equal(job?.name, "sweep 1/3")
    assert.deepEqual(job?.units, [
      {
        project: "sweep",
        part: "1/3",
        files: [SWEEP_FILE],
        env: { PART_INDEX: "1", PART_TOTAL: "3" },
      },
    ])
    assert.throws(
      () => classify(new Map([[SWEEP_FILE, "process.env.PART_INDEX"]]), [sliced]),
      /does not read PART_TOTAL/
    )
    const two = new Map([
      [SWEEP_FILE, SWEEP],
      ["sweep/other.test.mts", SWEEP],
    ])
    assert.throws(() => classify(two, [sliced]), /must have exactly one file/)
  })
})

describe("place and dependencies of a test", () => {
  it("sees what a helper of the test brings, and not what the code under test imports", () => {
    const files = {
      "apps/a/src/run.ts": `import { spawn } from "node:child_process"`,
      "apps/a/src/plain.test.ts": `import { it } from "vitest"
        import { run } from "./run.ts"
        import type { ChildProcess } from "node:child_process"`,
      "apps/a/src/hidden.test.ts": `import { start } from "./testing/index.ts"`,
      "apps/a/src/testing/index.ts": `export * from "./server.ts"`,
      "apps/a/src/testing/server.ts": `import { spawn } from "child_process"`,
      "apps/a/src/page.test.ts": `import { render } from "./test/render.ts"`,
      "apps/a/src/test/render.ts": `const { Window } = await import("happy-dom")`,
    }
    inRepository(files, (root) => {
      const vitest = PROJECTS.filter(({ name }) => ["functional", "dom", "process"].includes(name))
      const found = classify(readSources(new Repository(root), []), vitest)
      assert.deepEqual(Object.fromEntries(found), {
        functional: ["apps/a/src/plain.test.ts"],
        dom: ["apps/a/src/page.test.ts"],
        process: ["apps/a/src/hidden.test.ts"],
      })
    })
  })

  it("refuses a test that its name, extension or folder would leave out", () => {
    const test = `import { it } from "node:test"`
    const files = {
      "scripts/a.test.mts": `import { check } from "./shared.mts"`,
      "scripts/shared.mts": test,
      "scripts/a.tests.mts": test,
      "tools/check.mjs": `const { it } = require("node:test")`,
      "apps/a/b_spec.ts": `import { it } from "vitest"`,
      "apps/a/declared.ts": `import { it } from "vitest"`,
    }
    inRepository(files, (root) => {
      const support = [{ file: "apps/a/declared.ts", reason: "started by hand" }]
      assert.throws(
        () => readSources(new Repository(root), support),
        ({ message }: Error) => {
          assert.deepEqual(message.split("\n").slice(1).sort(), [
            "apps/a/b_spec.ts",
            "scripts/a.tests.mts",
            "tools/check.mjs",
          ])
          return true
        }
      )
    })
    for (const name of ["tools/a.test.mjs", "infra/alerting/test_rules.py", "scripts/a.bats"]) {
      inRepository({ [name]: "" }, (root) => {
        const sources = readSources(new Repository(root), [])
        assert.throws(() => classify(sources), new RegExp(`${name} belongs to no project`))
      })
    }
  })
})

describe("check of what ran", () => {
  const jobs = planJobs(new Map([[SWEEP_FILE, SWEEP]]), {}, [sliced])
  const passed = {
    ...{ tests: 2, failed: 0, durationMs: 1000 },
    ...{ names: { fixed: 1, swept: 1 }, skipped: [], failures: [] },
  }
  const none = declaredSkips(exceptions())
  const reports = (): JobReport[] =>
    jobs.map(({ name, units }) => ({
      job: name,
      units: units.map(({ project, part, files }) => ({
        ...{ project, part, exitCode: 0, durationMs: 1000 },
        files: files.map((file) => ({ file, ...structuredClone(passed) })),
      })),
    }))
  const change = (edit: (unit: JobReport["units"][number]) => void): string[] => {
    const all = reports()
    const unit = all[0]?.units[0]
    assert.ok(unit)
    edit(unit)
    return planProblems(jobs, all, none)
  }

  it("accepts the whole plan and refuses a missing, repeated or unknown part", () => {
    assert.deepEqual(planProblems(jobs, reports(), none), [])
    assert.deepEqual(planProblems(jobs, reports().slice(1), none), ["sweep 1/3 did not run"])
    assert.deepEqual(planProblems(jobs, [...reports(), ...reports().slice(2)], none), [
      "sweep 3/3 ran more than once",
    ])
    assert.deepEqual(
      change((unit) => (unit.part = "4/3")),
      ["sweep 1/3 did not run", "sweep 4/3 is not in the plan"]
    )
  })

  it("refuses a file that did not run, ran without tests or failed", () => {
    const withFile = (changes: object) =>
      change((unit) => (unit.files = [{ file: SWEEP_FILE, ...passed, ...changes }])).join()
    assert.match(change((unit) => (unit.files = [])).join(), /all\.test\.mts did not run/)
    assert.match(withFile({ tests: 0 }), /did not run/)
    assert.match(withFile({ failed: 1 }), /failed/)
    assert.match(withFile({ file: "x.test.mts" }), /x\.test\.mts is not of this part/)
    assert.match(change((unit) => (unit.exitCode = 7)).join(), /the runner ended with 7/)
  })

  it("refuses a new skip, a declared one that is over, and accepts a sliced test that ran elsewhere", () => {
    const skips = [{ file: SWEEP_FILE, reason: "why", variants: [""], tests: ["swept"] }]
    const allowed = declaredSkips(exceptions({ skips }))
    const projects = [...PROJECTS, sliced]
    const all = reports()
    assert.match(planProblems(jobs, all, allowed, projects).join(), /no longer skips "swept"/)
    all[1]?.units[0]?.files[0]?.skipped.push("swept")
    assert.deepEqual(planProblems(jobs, all, allowed, projects), [])
    // The test runs in the other parts of the sliced file, so skipping it in one part is not new.
    assert.deepEqual(planProblems(jobs, all, none, projects), [])
    for (const report of all) {
      const file = report.units[0]?.files[0]
      if (file) file.names = {}
    }
    assert.deepEqual(planProblems(jobs, all, none, projects), [`${SWEEP_FILE} skipped "swept"`])
    // A plain sharded file has no such allowance.
    const plainFile = "plain/a.test.mts"
    const plainJobs = planJobs(new Map([[plainFile, ""]]), {}, [
      project({ name: "plain", include: ["plain/*.test.mts"] }),
    ])
    const plainReports: JobReport[] = plainJobs.map(({ name, units: own }) => ({
      job: name,
      units: own.map(({ project: p, part, files }) => ({
        ...{ project: p, part, exitCode: 0, durationMs: 1000 },
        files: files.map((file) => ({ file, ...structuredClone(passed) })),
      })),
    }))
    plainReports[0]?.units[0]?.files[0]?.skipped.push("new")
    assert.deepEqual(planProblems(plainJobs, plainReports, none), [`${plainFile} skipped "new"`])
  })

  it("refuses a test that disappeared, unless it moved or was removed on purpose", () => {
    const inventory = (tests: Record<string, Record<string, number>>, skipped = {}) => ({
      version: 2 as const,
      tests,
      skipped,
    })
    const tests = {
      "a.ts": { one: 1, two: 2, three: 1 },
      "b.ts": { four: 1 },
      "c.ts": {},
    }
    const base = inventory(tests, { "c.ts": { skipped: 1 } })
    const after = (
      own: Record<string, Record<string, number>>,
      skipped: Record<string, Record<string, number>> = { "c.ts": { skipped: 1 } }
    ) => inventory({ ...tests, ...own }, skipped)
    const removed = (current: ReturnType<typeof after>, declared = exceptions()) =>
      removedTests(base, current, declared).map(({ file, test }) => `${file} ${test}`)
    assert.deepEqual(
      removed(
        after(
          { "a.ts": { one: 1, two: 2 }, "b.ts": { four: 1, three: 1 } },
          { "c.ts": { skipped: 1 } }
        )
      ),
      []
    )
    assert.deepEqual(removed(after({ "a.ts": { one: 1, two: 1, three: 1 } })), ["a.ts two"])
    assert.deepEqual(
      removed(after({ "a.ts": {}, "b.ts": {} }, { "c.ts": { skipped: 1 } })).length,
      4
    )
    const reason = "covered by another test"
    const removals = [
      { file: "a.ts", test: "one", reason },
      { file: "b.ts", reason },
    ]
    assert.deepEqual(
      removed(
        after({ "a.ts": { two: 2, three: 1 }, "b.ts": {} }, { "c.ts": { skipped: 1 } }),
        exceptions({ removals })
      ),
      []
    )
    // A declared skip does not count as executed and does not allow removing an existing test.
    const skips = [{ file: "a.ts", reason, variants: [""], tests: ["one"] }]
    assert.deepEqual(removed(after({ "a.ts": { two: 2, three: 1 } }), exceptions({ skips })), [
      "a.ts one",
    ])
    // A skipped test that exists in the base cannot disappear silently either.
    assert.deepEqual(
      removed(
        after({}, { "c.ts": {} }),
        exceptions({ skips: [{ file: "c.ts", reason, variants: [""], tests: ["skipped"] }] })
      ),
      ["c.ts skipped"]
    )
    // It may start running, or move while keeping its identity, and that is not a removal.
    assert.deepEqual(removed(after({ "c.ts": { skipped: 1 } }, { "c.ts": {} })), [])
    assert.deepEqual(
      removed(after({ "a.ts": { one: 1, two: 2, three: 1, skipped: 1 } }, { "c.ts": {} })),
      []
    )
  })

  it("refuses a new skip, declared or not", () => {
    const base = { version: 2 as const, tests: { "a.ts": { one: 1 } }, skipped: {} }
    const current = {
      version: 2 as const,
      tests: { "a.ts": { one: 1 } },
      skipped: { "a.ts": { fresh: 1, one: 1 } },
    }
    assert.deepEqual(newSkipped(base, current), [
      { file: "a.ts", test: "fresh" },
      { file: "a.ts", test: "one" },
    ])
    assert.deepEqual(newSkipped({ ...base, version: 1 }, current), [])
  })

  it("counts the tests of every variant, and compares only with a complete run of the base", () => {
    const [first] = reports()
    const unit = first?.units[0]
    assert.ok(first && unit)
    const both = ["1.28.3", "1.29"].map((part) => ({ ...unit, project: "nginx", part }))
    const skipped = structuredClone(first)
    skipped.units[0]?.files[0]?.skipped.push("waiting")
    assert.deepEqual(takeInventory([skipped]), {
      version: 2,
      tests: { [SWEEP_FILE]: { fixed: 1, swept: 1 } },
      skipped: { [SWEEP_FILE]: { waiting: 1 } },
    })
    assert.deepEqual(takeInventory([{ ...first, units: both }]), {
      version: 2,
      tests: { [SWEEP_FILE]: { fixed: 2, swept: 2 } },
      skipped: {},
    })
    const artifact = (id: number, sha: string, changes: object = {}): Artifact => ({
      id,
      expired: false,
      workflow_run: { id: id * 10, head_sha: sha, head_repository_id: 1, repository_id: 1 },
      ...changes,
    })
    const fork = { id: 90, head_sha: "tip", head_repository_id: 2, repository_id: 1 }
    const artifacts = [
      artifact(1, "older"),
      artifact(2, "parent"),
      artifact(3, "parent"),
      artifact(4, "tip", { expired: true }),
      artifact(9, "tip", { workflow_run: fork }),
    ]
    assert.equal(closestRun(["tip", "parent", "older"], artifacts), 30)
    assert.equal(closestRun(["tip"], artifacts), undefined)
  })

  it("refuses every result of a job other than success", () => {
    const results = ["success", "failure", "cancelled", "skipped"]
    const needs = Object.fromEntries(results.map((result) => [`${result}-job`, { result }]))
    assert.equal(jobProblems(needs).length, 3)
  })

  it("shows reviewers the failed test and how to repeat its file", () => {
    const file = "infra/compose/test/integration/x.test.mts"
    const failures = [{ name: "keeps | the volume", message: "expected 1" }]
    const text = renderReport([
      {
        job: "compose 1/3",
        units: [
          {
            ...{ project: "compose", part: "1/3", exitCode: 1, durationMs: 61_000 },
            files: [{ file, ...passed, failed: 1, failures }],
          },
        ],
      },
    ])
    assert.match(text, /\| ❌ compose \| 1\/3 \| compose 1\/3 \| 1 \| 2 \| 1 \| 0 \| 1:01 \|/)
    assert.match(text, /\*\*keeps \\\| the volume\*\*/)
    assert.ok(text.includes(`PORTFOLIO_DOCKER_CONTEXT=<context> pnpm test ${file}`))
  })
})

describe("output of the runners", () => {
  it("reads node --test, with shared tests, a file that does not load and one without tests", () => {
    const directory = mkdtempSync(join(tmpdir(), "suite-reporter-"))
    try {
      const sources = {
        "a.test.mjs": `import { describe, it } from "node:test"
          describe("group", () => {
            it("passes", async (t) => { await t.test("inner", () => {}) })
            it("fails", () => { throw new Error("broken rule") })
            it.skip("waits", () => {})
          })`,
        "crash.test.mjs": `throw new Error("does not load")`,
        "empty.test.mjs": "",
        "shared.mjs": `import { it } from "node:test"
          export const contract = (name) => it(name, () => {})`,
        "x.test.mjs": `import { contract } from "./shared.mjs"
          await new Promise((done) => setTimeout(done, 200))
          contract("slow model")`,
        "y.test.mjs": `import { contract } from "./shared.mjs"
          contract("fast adapter")
          contract("fast fixture")`,
      }
      const files = Object.entries(sources).flatMap(([name, source]) => {
        writeFileSync(join(directory, name), source)
        return name.includes(".test.") ? [join(directory, name)] : []
      })
      const output = join(directory, "output")
      const reporter = join(ROOT, "scripts/suite-reporter.mts")
      const env: NodeJS.ProcessEnv = { ...process.env }
      delete env.NODE_TEST_CONTEXT
      spawnSync(
        process.execPath,
        [
          ...["--test", "--test-concurrency=2"],
          ...[`--test-reporter=${reporter}`, `--test-reporter-destination=${output}`],
          ...files,
        ],
        { env }
      )
      const reports = parseNode(readFileSync(output, "utf8"))
      const [first, crash, empty, slow, fast] = reports
      assert.equal(reports.length, files.length)
      assert.deepEqual([first?.tests, first?.failed], [3, 1])
      assert.deepEqual(first?.skipped, ["group > waits"])
      assert.deepEqual(first?.names, {
        "group > passes > inner": 1,
        "group > passes": 1,
        "group > fails": 1,
      })
      assert.ok((first?.durationMs ?? 0) > 0)
      assert.equal(first?.failures[0]?.name, "group > fails")
      assert.match(first?.failures[0]?.message ?? "", /broken rule/)
      assert.deepEqual([crash?.tests, crash?.failed], [0, 1])
      assert.deepEqual([empty?.tests, empty?.failed], [0, 0])
      // Tests of a shared contract count for the file that runs them.
      assert.deepEqual([slow?.tests, fast?.tests], [1, 2])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("reads Vitest, with a file that does not load", () => {
    const file = { startTime: 10, endTime: 30, status: "failed" }
    const assertionResults = [
      { fullName: "one", status: "passed", failureMessages: [] },
      { fullName: "two", status: "failed", failureMessages: ["why"] },
      { fullName: "three", status: "pending", failureMessages: null },
      { fullName: "four", status: "skipped", failureMessages: null },
      { fullName: "five", status: "todo", failureMessages: null },
    ]
    const [first, second] = parseVitest(
      JSON.stringify({
        testResults: [
          { ...file, name: join(ROOT, "a.test.ts"), message: "", assertionResults },
          { ...file, name: "b.test.ts", message: "import", assertionResults: [] },
        ],
      })
    )
    assert.deepEqual(first, {
      file: "a.test.ts",
      tests: 2,
      failed: 1,
      durationMs: 20,
      names: { one: 1, two: 1 },
      skipped: ["three", "four", "five"],
      failures: [{ name: "two", message: "why" }],
    })
    assert.deepEqual(second?.failures, [{ name: "(the file)", message: "import" }])
  })

  it("adds the Playwright runs of every mode", () => {
    const run = (status: string) => {
      const tests = [{ projectName: "desktop", status, results: [{ duration: 5 }] }]
      const file = "seo.spec.ts"
      const home = { title: "home", file, specs: [{ title: "has a title", tests }] }
      return JSON.stringify({ suites: [{ title: file, file, specs: [], suites: [home] }] })
    }
    const [file] = parsePlaywright([run("expected"), run("unexpected"), run("skipped")], "e2e")
    assert.deepEqual(
      [file?.file, file?.tests, file?.failed, file?.skipped, file?.durationMs],
      ["e2e/seo.spec.ts", 2, 1, ["[desktop] › home › has a title"], 15]
    )
    assert.equal(file?.failures[0]?.name, "[desktop] › home › has a title")
  })
})

describe("tests affected by a change", () => {
  it("follows imports, workspace packages and files that are read", () => {
    const [a, b, c, added] = [
      "apps/api/a.test.ts",
      "infra/b.test.mts",
      "infra/c.test.mts",
      "infra/new.test.mts",
    ]
    const files = {
      "packages/rules/package.json": `{"name":"@x/rules","exports":{".":{"development":"./src/index.ts"}}}`,
      "packages/rules/src/index.ts": `export * from "./rule.ts"`,
      "packages/rules/src/rule.ts": "export const rule = 1",
      "infra/stack.yml": "a: 1",
      [a]: `import { rule } from "@x/rules"`,
      [b]: `read(join(ROOT, "infra/stack.yml"))`,
      [c]: "",
    }
    inRepository(files, (root) => {
      git(root, "add", ".")
      const identity = ["-c", "user.name=t", "-c", "user.email=t@example.test"]
      git(root, ...identity, "commit", "--quiet", "-m", "a")
      write(root, "packages/rules/src/rule.ts", "export const rule = 2")
      write(root, added, "")
      const tests = [a, b, c, added]
      const changed = changedFiles("main", root)
      assert.deepEqual(changed, [added, "packages/rules/src/rule.ts"])
      assert.deepEqual(affectedTests(changed, tests, root), [a, added])
      assert.deepEqual(affectedTests(["infra/stack.yml"], tests, root), [b])
    })
  })
})

describe("workflow of the product CI", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")
  const section = workflow.split("\njobs:\n")[1] ?? ""
  const jobs = section.split(/^(?= {2}[^ #\n])/m).flatMap((body) => {
    const name = /^ {2}([^ :]+):\n/.exec(body)?.[1]
    return name === undefined ? [] : [{ name, body }]
  })

  it("ends in one job that needs all the others and always runs", () => {
    const final = jobs.find(({ name }) => name === "ci")?.body ?? ""
    const others = jobs.map(({ name }) => name).filter((name) => name !== "ci")
    assert.ok(others.length > 0)
    assert.deepEqual(/^ {4}needs: \[(.+)\]$/m.exec(final)?.[1]?.split(", "), others)
    assert.match(final, /^ {4}if: always\(\)$/m)
    assert.match(final, /NEEDS: \$\{\{ toJSON\(needs\) \}\}/)
  })

  it("fails the plan job when the division is invalid, behind tee", () => {
    const plan = jobs.find(({ name }) => name === "plan")?.body ?? ""
    assert.match(plan, /set -o pipefail[\s\S]*suite-run\.mts plan \| tee -a "\$GITHUB_OUTPUT"/)
  })

  it("cancels an old run only in a pull request", () => {
    const concurrency = /^concurrency:\n((?: .*\n)+)/m.exec(workflow)?.[1] ?? ""
    assert.match(
      concurrency,
      /group: ci-\$\{\{ github\.event_name == 'pull_request' && github\.ref \|\| github\.run_id \}\}/
    )
    assert.match(
      concurrency,
      /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/
    )
  })

  it("limits every job, takes whole matrices from the plan and hides no failure", () => {
    for (const { name, body } of jobs) {
      assert.match(body, /^ {4}timeout-minutes: /m, name)
      if (name !== "ci") assert.doesNotMatch(body, /continue-on-error/, name)
      if (!body.includes("matrix:\n")) continue
      assert.match(body, /fail-fast: false/, name)
      assert.match(body, /include: \$\{\{ fromJSON\(needs\.plan\.outputs\.\w+\) \}\}/, name)
    }
    assert.match(workflow, /^permissions:\n {2}contents: read$/m)
    assert.doesNotMatch(workflow, /secrets\.|pull_request_target/)
  })
})
