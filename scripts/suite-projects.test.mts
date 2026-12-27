import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"
import * as ts from "typescript"

import { childEnv, jobProblems } from "./suite-run.mts"
import { Repository } from "./suite-files.mts"
import {
  classify,
  divide,
  fileKeys,
  filterFor,
  planJobs,
  type Project,
  PROJECTS,
  projectsFor,
  readDurations,
  readExceptions,
  readSources,
  ROOT,
  RUNBOOK_FILE,
  RUNBOOK_PARTS,
  runbookProject,
  shard,
} from "./suite-projects.mts"

const cleanGitEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key)
}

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

const write = (root: string, file: string, content: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), content)
}

const git = (root: string, ...args: string[]): string => {
  const { status, stdout, stderr } = spawnSync("git", args, {
    cwd: root,
    env: cleanGitEnvironment(),
    encoding: "utf8",
  })
  assert.equal(status, 0, stderr)
  return stdout
}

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

describe("test projects of the repository", () => {
  const jobs = planJobs(readSources(), readDurations())
  const units = jobs.flatMap((job) => job.units)

  it("runs every file in one project, and once per declared part", () => {
    const byFile = classify(readSources())
    for (const configured of PROJECTS) {
      const own = units.filter((unit) => unit.project === configured.name)
      const files = byFile.get(configured.name) ?? []
      if (configured.division.kind !== "shards") {
        for (const unit of own) assert.deepEqual(unit.files, files, configured.name)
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
        fileKeys(configured, files)
          .filter((key) => !key.includes("#"))
          .sort(),
        configured.name
      )
      for (const key of fileKeys(configured, files).filter((item) => item.includes("#"))) {
        assert.equal(seen.filter((item) => item === key).length, 1, key)
      }
      for (const file of files) {
        const split = configured.split?.find((item) => item.file === file)
        const count = own.filter((unit) => unit.files.includes(file)).length
        assert.equal(count, split ? split.parts.length : 1, `${configured.name} ${file}`)
      }
      for (const unit of own) {
        assert.deepEqual(
          unit.files.filter((file) => unit.filters?.[file]),
          Object.keys(unit.filters ?? {}),
          `${configured.name} ${unit.part}`
        )
      }
    }
  })

  it("keeps compose in five parts and infra in two", () => {
    const total = (name: string): number | undefined => {
      const division = PROJECTS.find((item) => item.name === name)?.division
      return division && division.kind !== "variants" ? division.total : undefined
    }
    assert.equal(total("compose"), 5)
    assert.equal(total("infra"), 2)
  })

  it("measures only files or declared parts that exist", () => {
    const files = classify(readSources())
    const keys = new Set(
      PROJECTS.flatMap((configured) => fileKeys(configured, files.get(configured.name) ?? []))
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
    for (const configured of PROJECTS) {
      for (const split of configured.split ?? []) {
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
    assert.throws(
      () =>
        classify(new Map([[RUNBOOK_FILE, source]]), [
          { ...runbookProject, exclusive: [] },
          project({ name: "other", include: ["nothing/*.test.mts"] }),
        ]),
      /the project other has no file/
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
    const sweepFile = "sweep/all.test.mts"
    const sweep = "process.env.PART_INDEX process.env.PART_TOTAL"
    const sliced = project({
      name: "sweep",
      include: ["sweep/*.test.mts"],
      division: {
        kind: "slices",
        total: 3,
        indexVariable: "PART_INDEX",
        totalVariable: "PART_TOTAL",
      },
    })
    const [job, ...others] = planJobs(new Map([[sweepFile, sweep]]), {}, [sliced])
    assert.equal(others.length, 2)
    assert.equal(job?.name, "sweep 1/3")
    assert.deepEqual(job?.units, [
      {
        project: "sweep",
        part: "1/3",
        files: [sweepFile],
        env: { PART_INDEX: "1", PART_TOTAL: "3" },
      },
    ])
    assert.throws(
      () => classify(new Map([[sweepFile, "process.env.PART_INDEX"]]), [sliced]),
      /does not read PART_TOTAL/
    )
    const two = new Map([
      [sweepFile, sweep],
      ["sweep/other.test.mts", sweep],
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

  it("requires the exact support path instead of exempting a fixture pattern", () => {
    const fixture = "packages/example/src/testing/fixtures/example.fixture.ts"
    const test = `import { it } from "vitest"`
    const source = `import { it } from "vitest"\nit("fixture", () => {})`
    const files = {
      "scripts/real.test.mts": test,
      [fixture]: source,
    }
    inRepository(files, (root) => {
      assert.throws(
        () => readSources(new Repository(root), []),
        new RegExp(fixture.replaceAll(".", "\\."))
      )
      assert.deepEqual(
        [...readSources(new Repository(root), [{ file: fixture, reason: "run by config" }]).keys()],
        ["scripts/real.test.mts"]
      )
    })
  })

  it("pins exceptions to exact groups, titles and contexts and rejects malformed shape", () => {
    const valid = {
      skips: [
        {
          file: "a.spec.ts",
          groups: ["group"],
          title: "test",
          reason: "viewport",
          context: {
            mode: "production",
            project: "tablet",
            browser: "chromium",
            environment: [["ASTRO_TELEMETRY_DISABLED", "1"]],
          },
        },
      ],
      removals: [{ file: "a.spec.ts", groups: ["group"], title: "gone", reason: "covered" }],
      support: [],
    }
    const parsed = readExceptions(ROOT)
    assert.ok(Array.isArray(parsed.skips))
    // The real file parses and keeps the structured shape without pinning a skip count or one
    // browser for every product declaration; the literal context/browser format is covered below.
    assert.ok(
      parsed.skips.every(
        (entry) =>
          Array.isArray(entry.groups) &&
          typeof entry.title === "string" &&
          !("variants" in entry) &&
          !("tests" in entry)
      )
    )
    const root = mkdtempSync(join(tmpdir(), "suite-exceptions-"))
    try {
      mkdirSync(join(root, "scripts"), { recursive: true })
      writeFileSync(join(root, "scripts/suite-exceptions.json"), JSON.stringify(valid))
      assert.deepEqual(readExceptions(root), valid)
      const bad = [
        { ...valid, skips: [{ file: "a", reason: "", groups: [], title: "t" }] },
        { ...valid, skips: [{ file: "a", reason: "r", groups: "not-array", title: "t" }] },
        { ...valid, skips: [{ file: "a", reason: "r", groups: [], title: "t", extra: 1 }] },
        {
          ...valid,
          skips: [{ file: "a", reason: "r", groups: [], title: "t", context: { bogus: 1 } }],
        },
        {
          ...valid,
          skips: [
            {
              file: "a",
              reason: "r",
              groups: [],
              title: "t",
              context: { environment: [["SECRET_TOKEN", "value"]] },
            },
          ],
        },
        {
          ...valid,
          skips: [{ file: "a", reason: "r", groups: [], title: "t", context: { browser: "edge" } }],
        },
      ]
      for (const value of bad) {
        writeFileSync(join(root, "scripts/suite-exceptions.json"), JSON.stringify(value))
        assert.throws(() => readExceptions(root), /suite-exceptions\.json/)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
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
    const ci = jobs.find(({ name }) => name === "ci")?.body ?? ""
    const permissions = /^ {4}permissions:\n((?: {6}.*\n)+)/m.exec(ci)?.[1] ?? ""
    assert.match(permissions, /actions: read/)
    assert.doesNotMatch(permissions, /: write/)
  })

  it("supports manual inventory recovery only from the confirmed main dispatch and fails upload if absent", () => {
    assert.match(workflow, /^ {2}workflow_dispatch:\n {4}inputs:\n {6}confirm_sha:/m)
    const plan = jobs.find(({ name }) => name === "plan")?.body ?? ""
    assert.match(plan, /GITHUB_EVENT_NAME" = "workflow_dispatch"/)
    assert.match(plan, /GITHUB_REF" != "refs\/heads\/main"/)
    assert.match(plan, /RECOVERY_SHA" != "\$GITHUB_SHA"/)
    assert.match(workflow, /RECOVERY_SHA: \$\{\{ github\.event\.inputs\.confirm_sha \}\}/)
    assert.match(workflow, /GITHUB_EVENT_BEFORE: \$\{\{ github\.event\.before \}\}/)
    const ci = jobs.find(({ name }) => name === "ci")?.body ?? ""
    assert.doesNotMatch(ci, /if-no-files-found: ignore/)
    assert.match(ci, /name: test-inventory[\s\S]*if-no-files-found: error/)
  })

  it("pre-push delegates refs to the runner instead of testing HEAD and worktree", () => {
    const hook = readFileSync(join(ROOT, ".husky/pre-push"), "utf8")
    assert.match(hook, /suite-run\.mts push/)
    assert.doesNotMatch(hook, /test:changed/)
    assert.doesNotMatch(hook, /pnpm test\b/)
  })

  it("keeps errors visible and lines as a direct command", () => {
    const fast = jobs.find(({ name }) => name === "test")
    assert.ok(fast)
    assert.deepEqual(jobProblems({ a: { result: "success" }, b: { result: "skipped" } }), [
      "the job b ended as skipped",
    ])
  })
})
