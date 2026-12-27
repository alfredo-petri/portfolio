import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"

import { affectedTests, changedFiles } from "./suite-changes.mts"
import {
  classify,
  divide,
  planJobs,
  type Project,
  PROJECTS,
  readDurations,
  readSources,
  ROOT,
  shard,
} from "./suite-projects.mts"
import {
  type JobReport,
  parseNode,
  parsePlaywright,
  parseVitest,
  planProblems,
  renderReport,
} from "./suite-report.mts"
import { jobProblems } from "./suite-run.mts"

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
    for (const [name, files] of classify(readSources())) {
      const own = units.filter((unit) => unit.project === name).map((unit) => unit.files)
      const kind = PROJECTS.find((item) => item.name === name)?.division.kind
      if (kind === "shards") assert.deepEqual(own.flat().sort(), files, name)
      else for (const part of own) assert.deepEqual(part, files, name)
    }
  })

  it("measures only files that exist", () => {
    const files = readSources()
    assert.deepEqual(
      Object.keys(readDurations()).filter((file) => !files.has(file)),
      []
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
      /2 shards for 1 files/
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

describe("check of what ran", () => {
  const jobs = planJobs(new Map([[SWEEP_FILE, SWEEP]]), {}, [sliced])
  const passed = { tests: 2, failed: 0, skipped: 0, durationMs: 1000, failures: [] }
  const reports = (): JobReport[] =>
    jobs.map(({ name, units }) => ({
      job: name,
      units: units.map(({ project, part, files }) => ({
        ...{ project, part, exitCode: 0, durationMs: 1000 },
        files: files.map((file) => ({ file, ...passed })),
      })),
    }))
  const change = (edit: (unit: JobReport["units"][number]) => void): string[] => {
    const all = reports()
    const unit = all[0]?.units[0]
    assert.ok(unit)
    edit(unit)
    return planProblems(jobs, all)
  }

  it("accepts the whole plan and refuses a missing, repeated or unknown part", () => {
    assert.deepEqual(planProblems(jobs, reports()), [])
    assert.deepEqual(planProblems(jobs, reports().slice(1)), ["sweep 1/3 did not run"])
    assert.deepEqual(planProblems(jobs, [...reports(), ...reports().slice(2)]), [
      "sweep 3/3 ran more than once",
    ])
    assert.deepEqual(
      change((unit) => (unit.part = "4/3")),
      ["sweep 1/3 did not run", "sweep 4/3 is not in the plan"]
    )
  })

  it("refuses a file that did not run, ran without tests, skipped or failed", () => {
    const withFile = (changes: object) =>
      change((unit) => (unit.files = [{ file: SWEEP_FILE, ...passed, ...changes }])).join()
    assert.match(change((unit) => (unit.files = [])).join(), /all\.test\.mts did not run/)
    assert.match(withFile({ tests: 0 }), /did not run/)
    assert.match(withFile({ skipped: 1 }), /skipped 1 tests/)
    assert.match(withFile({ failed: 1 }), /failed/)
    assert.match(withFile({ file: "x.test.mts" }), /x\.test\.mts is not of this part/)
    assert.match(change((unit) => (unit.exitCode = 7)).join(), /the runner ended with 7/)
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
      assert.deepEqual([first?.tests, first?.failed, first?.skipped], [4, 1, 1])
      assert.ok((first?.durationMs ?? 0) > 0)
      assert.equal(first?.failures[0]?.name, "fails")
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
      tests: 3,
      failed: 1,
      skipped: 1,
      durationMs: 20,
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
      ["e2e/seo.spec.ts", 3, 1, 1, 15]
    )
    assert.equal(file?.failures[0]?.name, "[desktop] › home › has a title")
  })
})

describe("tests affected by a change", () => {
  it("follows imports, workspace packages and files that are read", () => {
    const root = mkdtempSync(join(tmpdir(), "suite-changes-"))
    const saved = { ...process.env }
    // A Git hook gives the variables of the real checkout.
    for (const name of Object.keys(saved)) {
      if (name.startsWith("GIT_")) Reflect.deleteProperty(process.env, name)
    }
    const git = (...args: string[]) => {
      const { status, stderr } = spawnSync("git", args, { cwd: root, encoding: "utf8" })
      assert.equal(status, 0, stderr)
    }
    const write = (file: string, content: string) => {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), content)
    }
    try {
      write(
        "packages/rules/package.json",
        `{"name":"@x/rules","exports":{".":{"development":"./src/index.ts"}}}`
      )
      write("packages/rules/src/index.ts", `export * from "./rule.ts"`)
      write("packages/rules/src/rule.ts", "export const rule = 1")
      write("apps/api/a.test.ts", `import { rule } from "@x/rules"`)
      write("infra/b.test.mts", `read(join(ROOT, "infra/stack.yml"))`)
      write("infra/stack.yml", "a: 1")
      write("infra/c.test.mts", "")
      git("init", "--quiet", "--initial-branch=main")
      git("add", ".")
      git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "--quiet", "-m", "a")
      write("packages/rules/src/rule.ts", "export const rule = 2")
      write("infra/new.test.mts", "")
      const [a, b, c, added] = [
        "apps/api/a.test.ts",
        "infra/b.test.mts",
        "infra/c.test.mts",
        "infra/new.test.mts",
      ]
      const tests = [a, b, c, added]
      const changed = changedFiles("main", root)
      assert.deepEqual(changed, [added, "packages/rules/src/rule.ts"])
      assert.deepEqual(affectedTests(changed, tests, root), [a, added])
      assert.deepEqual(affectedTests(["infra/stack.yml"], tests, root), [b])
    } finally {
      Object.assign(process.env, saved)
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("workflow of the product CI", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")
  const section = workflow.split("\njobs:\n")[1] ?? ""
  const jobs = [...section.matchAll(/^ {2}(\w+):\n((?: {3,}.*\n|\n)+)/gm)].map(
    ([, name = "", body = ""]) => ({ name, body })
  )

  it("ends in one job that needs all the others and always runs", () => {
    const final = jobs.find(({ name }) => name === "ci")?.body ?? ""
    const others = jobs.map(({ name }) => name).filter((name) => name !== "ci")
    assert.deepEqual(others, ["plan", "static", "test", "db", "images"])
    assert.deepEqual(/^ {4}needs: \[(.+)\]$/m.exec(final)?.[1]?.split(", "), others)
    assert.match(final, /^ {4}if: always\(\)$/m)
    assert.match(final, /NEEDS: \$\{\{ toJSON\(needs\) \}\}/)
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
