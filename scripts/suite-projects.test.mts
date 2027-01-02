import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { describe, it } from "node:test"
import * as ts from "typescript"

import { childEnv, jobProblems, REQUIRED_JOBS } from "./suite-run.mts"
import { Repository } from "./suite-files.mts"
import {
  classify,
  divide,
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
  slug,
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

const PLAYWRIGHT_TEST_HELPER = "apps/web/e2e/playwright-test.ts"
const isPlaywrightPackage = (specifier: string): boolean =>
  specifier === "@playwright/test" || specifier.startsWith("@playwright/test/")

// Mandatory tooling AST guard: only the central helper may load @playwright/test at runtime.
// Type imports stay allowed, but any direct runtime import (including dynamic import and require)
// would bypass the automatic effective-browser proof. Keeping this guard in tooling means the
// CI plan/verify/job runner never loads TypeScript or depends on installed packages.
const playwrightImportProblems = (files: ReadonlyMap<string, string>): string[] => {
  const problems: string[] = []
  for (const [file, source] of files) {
    if (file === PLAYWRIGHT_TEST_HELPER) continue
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    let violation = false
    const visit = (node: ts.Node): void => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteralLike(node.moduleSpecifier) &&
        isPlaywrightPackage(node.moduleSpecifier.text)
      ) {
        const clause = node.importClause
        const typeOnly =
          clause?.isTypeOnly === true ||
          (clause?.name === undefined &&
            clause?.namedBindings !== undefined &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((element) => element.isTypeOnly))
        if (!typeOnly) violation = true
      } else if (ts.isExportDeclaration(node)) {
        const specifier = node.moduleSpecifier
        const namedExport = node.exportClause
        const exportIsTypeOnly =
          node.isTypeOnly ||
          (namedExport !== undefined &&
            ts.isNamedExports(namedExport) &&
            namedExport.elements.length > 0 &&
            namedExport.elements.every((element) => element.isTypeOnly))
        if (
          specifier !== undefined &&
          ts.isStringLiteralLike(specifier) &&
          isPlaywrightPackage(specifier.text) &&
          !exportIsTypeOnly
        ) {
          violation = true
        }
      } else if (ts.isCallExpression(node)) {
        const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
        const requireCall = ts.isIdentifier(node.expression) && node.expression.text === "require"
        const [first] = node.arguments
        if (
          (dynamicImport || requireCall) &&
          first !== undefined &&
          ts.isStringLiteralLike(first) &&
          isPlaywrightPackage(first.text)
        ) {
          violation = true
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
    if (violation) {
      problems.push(
        `${file}: runtime import of @playwright/test bypasses ${PLAYWRIGHT_TEST_HELPER}`
      )
    }
  }
  return problems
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
      const seen = own.flatMap((unit) => unit.files)
      assert.deepEqual([...seen].sort(), [...files].sort(), configured.name)
      for (const file of files) {
        const count = own.filter((unit) => unit.files.includes(file)).length
        assert.equal(count, 1, `${configured.name} ${file}`)
      }
    }

    const projectsOf = (job: (typeof jobs)[number]) => job.units.map((unit) => unit.project)
    assert.deepEqual(
      jobs
        .filter((job) => new Set(projectsOf(job)).size > 1)
        .map((job) => [job.name, projectsOf(job)]),
      [
        ["fast", ["functional", "dom", "process"]],
        ["images", ["images", "e2e"]],
        ["test-image", ["test-image-runtime", "test-image"]],
      ]
    )
    const tooling = jobs.filter((job) => projectsOf(job).includes("tooling"))
    assert.deepEqual(
      tooling.map(({ units, ...job }) => ({ ...job, parts: units.map(({ part }) => part) })),
      ["1/2", "2/2"].map((part) => ({
        ...{ name: `tooling ${part}`, parts: [part], install: true, docker: false },
        ...{ postgres: false, postgresImage: false, timeout: 10 },
      }))
    )
    const files = tooling.flatMap(({ units }) => units.flatMap((unit) => unit.files))
    assert.deepEqual(files.sort(), [...(byFile.get("tooling") ?? [])].sort())
    // The two that start the most processes never share a part.
    const heavy = ["scripts/suite-cli.test.mts", "scripts/suite-report.test.mts"]
    assert.ok(
      tooling.every(
        ({ units }) =>
          heavy.filter((file) => units.some(({ files: own }) => own.includes(file))).length === 1
      )
    )
    assert.equal(PROJECTS.find(({ name }) => name === "tooling")?.concurrency, 1)
    // Each job uploads its report under its slug, so two equal ones would lose one of them.
    assert.equal(new Set(jobs.map(({ name }) => slug(name))).size, jobs.length)
  })

  it("keeps compose and deploy in five parts and infra in three", () => {
    const total = (name: string): number | undefined => {
      const division = PROJECTS.find((item) => item.name === name)?.division
      return division && division.kind !== "variants" ? division.total : undefined
    }
    assert.equal(total("compose"), 5)
    assert.equal(total("deploy"), 5)
    assert.equal(total("infra"), 3)
  })

  it("proves the guarded start apart, and its boots with and without KVM", () => {
    const folder = "infra/compose/test/integration"
    const byFile = classify(readSources())
    const guard = byFile.get("guard") ?? []
    assert.equal(guard.length, 4)
    assert.ok(guard.every((file) => file.startsWith(`${folder}/start-guard`)))
    assert.ok(!(byFile.get("compose") ?? []).some((file) => file.includes("start-guard")))
    assert.deepEqual(
      units
        .filter((unit) => unit.project === "guard")
        .map((unit) => [unit.part, unit.files.length]),
      [1, 2, 3, 4].map((part) => [`${part}/4`, 1])
    )
    // No runner can leave the emulation without a proof, whatever it finds.
    const machine = PROJECTS.find(({ name }) => name === "machine")
    assert.ok(machine)
    assert.deepEqual(
      units
        .filter((unit) => unit.project === "machine")
        .map((unit) => [unit.part, unit.files, childEnv(machine, unit, {}).PORTFOLIO_MACHINE]),
      ["automatic", "emulation"].map((mode) => [
        mode,
        [`${folder}/start-guard-boot.integration.test.mts`],
        mode,
      ])
    )
  })

  it("measures only files that exist", () => {
    const files = classify(readSources())
    const keys = new Set(PROJECTS.flatMap((configured) => files.get(configured.name) ?? []))
    assert.deepEqual(
      Object.keys(readDurations()).filter((key) => !keys.has(key)),
      []
    )
  })

  it("lets the tests of the image with test content go only to the address of its harness", () => {
    const repository = new Repository(ROOT)
    const folder = "apps/web/e2e-content/"
    // No address of its own, nor the one that the other configuration has when nobody gives any.
    const config = repository.source("apps/web/playwright.content.config.ts")
    assert.match(config, /^ {2}use: \{ \.\.\.base\.use, baseURL: undefined \},$/m)
    assert.equal(config.match(/baseURL/g)?.length, 1)
    assert.doesNotMatch(config, /https?:|process\.env/)

    const guard = "test.use({ baseURL: withIsolatedImage() })"
    const specs = [...repository.files].filter(
      (file) => file.startsWith(folder) && file.endsWith(".spec.ts")
    )
    const guarded = specs.filter((file) => {
      const source = repository.source(file)
      // Whoever takes a page, a context or a request from Playwright takes its address too.
      const opens = /async \(\{[^}]*\b(?:page|context|request)\b/.test(source)
      assert.equal(source.includes(guard), opens, file)
      // The others have servers of their own, and ask for nothing.
      if (!opens) assert.doesNotMatch(source, /PORTFOLIO_E2E_|isolated-image/, file)
      assert.doesNotMatch(source, /\b(?:test|describe)\.(?:skip|fixme|only)\b/, file)
      return opens
    })
    assert.deepEqual(guarded, [`${folder}image.spec.ts`])
    const image = repository.source(`${folder}image.spec.ts`)
    assert.ok(image.indexOf(guard) < image.search(/^(?:for|test\()/m), "before the first test")
    assert.match(image, /^import \{ withIsolatedImage \} from "\.\/isolated-image"$/m)

    // The harness gives the three values, and the product knows nothing about them.
    const harness = repository.source("scripts/release-e2e.mts")
    for (const [name, value] of [
      ["PORTFOLIO_E2E_BASE_URL", "`https://127.0.0.1:${stack.httpsPort}`"],
      ["PORTFOLIO_E2E_NGINX_PORT", "String(stack.httpsPort)"],
      ["PORTFOLIO_E2E_MODE", "mode"],
    ]) {
      assert.ok(harness.includes(`${name}: ${value},`), name)
      assert.ok(repository.source(`${folder}isolated-image.ts`).includes(`"${name}"`), name)
    }
    for (const file of repository.files) {
      if (!file.startsWith("apps/web/src/") || !/\.(?:tsx?|astro)$/.test(file)) continue
      assert.doesNotMatch(repository.source(file), /isolated-image/, file)
    }
  })

  it("rejects runtime @playwright/test imports outside the central evidence helper", () => {
    const repository = new Repository(ROOT)
    const actual = new Map(
      [...repository.files]
        .filter((file) => /^apps\/web\/e2e(?:-content)?\//.test(file) && file.endsWith(".ts"))
        .map((file) => [file, repository.source(file)])
    )
    assert.equal(actual.has(PLAYWRIGHT_TEST_HELPER), true)
    assert.equal(
      [...actual.keys()].some((file) => file.endsWith(".spec.ts")),
      true
    )
    assert.deepEqual(playwrightImportProblems(actual), [])
    const files = new Map<string, string>([
      [
        "apps/web/e2e/playwright-test.ts",
        `import { expect, test as base } from "@playwright/test"`,
      ],
      [
        "apps/web/e2e/spec.spec.ts",
        `import type { Page } from "@playwright/test"
        import { expect, test } from "./playwright-test"
        const request: import("@playwright/test").APIRequestContext = null as never`,
      ],
      ["apps/web/e2e/helper.ts", `import type { BrowserContext } from "@playwright/test"`],
    ])
    assert.deepEqual(playwrightImportProblems(files), [])
    for (const [file, source, pattern] of [
      [
        "apps/web/e2e/direct.spec.ts",
        `import { expect, test } from "@playwright/test"`,
        /direct\.spec\.ts/,
      ],
      [
        "apps/web/e2e/mixed.spec.ts",
        `import { expect, type Page } from "@playwright/test"`,
        /mixed\.spec\.ts/,
      ],
      [
        "apps/web/e2e/namespace.spec.ts",
        `import * as pw from "@playwright/test"`,
        /namespace\.spec\.ts/,
      ],
      [
        "apps/web/e2e-content/direct.spec.ts",
        `import { test } from "@playwright/test"`,
        /e2e-content\/direct\.spec\.ts/,
      ],
      ["apps/web/e2e/side-effect.spec.ts", `import "@playwright/test"`, /side-effect\.spec\.ts/],
      ["apps/web/e2e/dynamic.spec.ts", `await import("@playwright/test")`, /dynamic\.spec\.ts/],
      [
        "apps/web/e2e/dynamic-template.spec.ts",
        "await import(`@playwright/test`)",
        /dynamic-template\.spec\.ts/,
      ],
      [
        "apps/web/e2e/required.spec.ts",
        `const { test } = require("@playwright/test")`,
        /required\.spec\.ts/,
      ],
      [
        "apps/web/e2e/required-template.spec.ts",
        "const { test } = require(`@playwright/test`)",
        /required-template\.spec\.ts/,
      ],
      ["apps/web/e2e/reexport.ts", `export { test } from "@playwright/test"`, /reexport\.ts/],
    ] as const) {
      assert.match(playwrightImportProblems(new Map([[file, source]])).join("\n"), pattern)
    }
    assert.deepEqual(
      playwrightImportProblems(
        new Map([
          ["apps/web/e2e/type-only.ts", `export type { Page } from "@playwright/test"`],
          [
            "apps/web/e2e/type-only-inline.ts",
            `export { type BrowserContext } from "@playwright/test"`,
          ],
        ])
      ),
      []
    )
  })

  it("traces the stages only in the database tests and keeps the evidence last in every project", async () => {
    const { default: config } = await import("../vitest.config.mts")
    const setups = config.test.projects.flatMap(({ test: { name, setupFiles } }) =>
      setupFiles === undefined
        ? []
        : [[name, setupFiles.map((file) => relative(ROOT, resolve(ROOT, file)))] as const]
    )
    const evidence = "scripts/suite-vitest-evidence-setup.mts"
    assert.deepEqual(Object.fromEntries(setups), {
      functional: ["scripts/suite-functional-setup.mts", evidence],
      process: [evidence],
      db: ["packages/operations/src/testing/stage-trace.ts", evidence],
      runbook: [evidence],
    })
    for (const file of setups.flatMap(([, files]) => files)) {
      assert.ok(existsSync(join(ROOT, file)), file)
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
    assert.equal(RUNBOOK_PARTS, 12)
    assert.deepEqual(
      runbookProject.exclusive?.map(({ parts }) => parts),
      [["1/12"]]
    )
    // Only the sweep and the boots of a virtual machine by emulation need more than 20 minutes.
    assert.equal(runbookProject.timeout, 75)
    assert.deepEqual(
      PROJECTS.filter(({ timeout }) => timeout > 20).map(({ name }) => name),
      ["machine", "runbook"]
    )
    const indexes = Array.from({ length: RUNBOOK_PARTS }, (_, at) => at + 1)
    const slices = divide(runbookProject, [RUNBOOK_FILE], {})
    assert.deepEqual(
      slices.map(({ part, env }) => [part, env]),
      indexes.map((index) => [
        `${index}/12`,
        {
          PORTFOLIO_RUNBOOK_MUTANTS: "all",
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX: String(index),
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL: "12",
        },
      ])
    )
    for (const [index, slice] of slices.entries()) {
      const environment = childEnv(runbookProject, slice)
      assert.equal(environment.PORTFOLIO_RUNBOOK_MUTANTS, "all")
      assert.equal(environment.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX, String(index + 1))
      assert.equal(environment.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL, "12")
    }
    const fixture =
      "process.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX process.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL"
    const planned = planJobs(new Map([[RUNBOOK_FILE, fixture]]), {}, [runbookProject])
    assert.deepEqual(
      planned.map(({ name, units: [unit] }) => [name, unit?.env]),
      indexes.map((index) => [
        `runbook ${index}/12`,
        {
          PORTFOLIO_RUNBOOK_MUTANTS: "all",
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX: String(index),
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL: "12",
        },
      ])
    )
    // With two digits, no part takes the report of another one.
    assert.deepEqual(
      planned.map(({ name }) => slug(name)),
      indexes.map((index) => `runbook-${index}-12`)
    )
    assert.ok(planned.every(({ timeout, units }) => timeout === 75 && units.length === 1))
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

  it("balances physical files independently and refuses duplicate file assignments", () => {
    const files = ["rules/a.test.mts", "rules/b.test.mts", "rules/c.test.mts"]
    const divided = divide(
      project({
        name: "physical",
        include: ["rules/*.test.mts"],
        division: { kind: "shards", total: 2 },
      }),
      files,
      { "rules/a.test.mts": 4, "rules/b.test.mts": 3, "rules/c.test.mts": 1 }
    )
    assert.equal(divided.length, 2)
    assert.deepEqual(divided.flatMap((unit) => unit.files).sort(), files)
    assert.equal(new Set(divided.flatMap((unit) => unit.files)).size, files.length)
    assert.throws(
      () =>
        divide(
          project({
            name: "duplicate",
            include: ["rules/*.test.mts"],
            division: { kind: "shards", total: 2 },
          }),
          ["rules/a.test.mts", "rules/a.test.mts"],
          {}
        ),
      /duplicate test file/
    )
  })

  it("runs physical fixture files with homonymous children and transitive getter registration only in their own part", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-physical-"))
    const relDirectory = directory.slice(ROOT.length + 1)
    const leaf = join(directory, "leaf.mjs")
    const register = join(directory, "register.mjs")
    const partA = `${relDirectory}/part-a.test.mjs`
    const partB = `${relDirectory}/part-b.test.mjs`
    try {
      writeFileSync(
        leaf,
        `import { it } from "node:test"
        export const define = (title, marker) => {
          it(title, () => { console.log(marker) })
        }`
      )
      writeFileSync(register, `export { define as register } from "./leaf.mjs"`)
      writeFileSync(
        join(ROOT, partA),
        `import { describe, it } from "node:test"
        import { register } from "./register.mjs"
        const holder = {
          get triggered() {
            register("Getter added case", "GETTER_TRANSITIVE_RAN")
            return true
          },
        }
        holder.triggered
        describe("Group A", () => {
          it("Group B", () => { console.log("CHILD_B_IN_A_RAN") })
        })`
      )
      writeFileSync(
        join(ROOT, partB),
        `import { describe, it } from "node:test"
        describe("Group B", () => {
          it("child B", () => { console.log("PART_B_CHILD_RAN") })
          it("Addition case", () => { console.log("PART_B_ADDITION_RAN") })
        })`
      )
      const physical = project({
        name: "physical-node",
        include: [`${relDirectory}/*.test.mjs`],
        division: { kind: "shards", total: 2 },
      })
      const divided = divide(physical, [partA, partB], {
        [partA]: 2,
        [partB]: 1,
      })
      const outputs = new Map<string, string>()
      const env = cleanGitEnvironment()
      Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
      for (const unit of divided) {
        for (const file of unit.files) {
          const result = spawnSync(
            process.execPath,
            ["--test", "--test-concurrency=1", "--test-reporter=spec", join(ROOT, file)],
            { cwd: ROOT, env, encoding: "utf8" }
          )
          assert.equal(result.status, 0, `${file}\n${result.stdout}\n${result.stderr}`)
          outputs.set(file, result.stdout)
        }
      }
      const all = [...outputs.values()].join("\n")
      for (const marker of [
        "CHILD_B_IN_A_RAN",
        "GETTER_TRANSITIVE_RAN",
        "PART_B_CHILD_RAN",
        "PART_B_ADDITION_RAN",
      ]) {
        assert.equal(all.split(marker).length - 1, 1, marker)
      }
      assert.match(outputs.get(partA) ?? "", /CHILD_B_IN_A_RAN/)
      assert.match(outputs.get(partA) ?? "", /GETTER_TRANSITIVE_RAN/)
      assert.doesNotMatch(outputs.get(partA) ?? "", /PART_B_CHILD_RAN|PART_B_ADDITION_RAN/)
      assert.match(outputs.get(partB) ?? "", /PART_B_CHILD_RAN/)
      assert.match(outputs.get(partB) ?? "", /PART_B_ADDITION_RAN/)
      assert.doesNotMatch(outputs.get(partB) ?? "", /CHILD_B_IN_A_RAN|GETTER_TRANSITIVE_RAN/)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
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
    assert.deepEqual(others, [...REQUIRED_JOBS])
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
    // The workflow keeps the report mode for images/e2e and never publishes releases on recovery.
    assert.match(workflow, /pnpm test:images --report/)
    assert.match(workflow, /pnpm test:e2e --report/)
    assert.match(workflow, /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/)
  })

  // Two attempts of a run may leave two artifacts with the same name, so nothing is taken by its name.
  it("hands the images and the measurements over by the ID and the hash that their job published", () => {
    const body = (name: string) => jobs.find((job) => job.name === name)?.body ?? ""
    const output = (job: string, name: string) =>
      new RegExp(`^ {6}${name}: \\$\\{\\{ steps\\.([\\w-]+)\\.outputs\\.([\\w-]+) \\}\\}$`, "m")
        .exec(body(job))
        ?.slice(1)
    for (const job of ["static", "images", "test-image"]) {
      const [step, field] = output(job, "measurement-id") ?? []
      assert.equal(field, "artifact-id", job)
      assert.match(
        body(job),
        new RegExp(`id: ${step}\\n(?: {8}.*\\n)*? {8}uses: actions/upload-artifact@v4`),
        job
      )
      assert.deepEqual(output(job, "measurement-sha256"), ["measure", "measurement-sha256"], job)
      assert.deepEqual(output(job, "attempt"), ["measure", "attempt"], job)
      const surface = { static: "static", images: "real", "test-image": "test" }[job]
      assert.match(
        body(job),
        new RegExp(
          `id: measure\\n(?: {8}.*\\n)*? {8}run: node scripts/release-measure\\.mts ${surface} --out measurements/${surface}\\.json\\n`
        )
      )
    }
    assert.deepEqual(output("images", "transfer-id"), ["upload-transfer", "artifact-id"])
    assert.deepEqual(output("images", "transfer-sha256"), ["transfer", "transfer-sha256"])

    const test = body("test-image")
    assert.match(test, /^ {4}needs: images$/m)
    assert.doesNotMatch(test, /^ {4}if:/m, "it runs in every event")
    assert.match(test, /artifact-ids: \$\{\{ needs\.images\.outputs\.transfer-id \}\}/)
    assert.match(test, /SHA256: \$\{\{ needs\.images\.outputs\.transfer-sha256 \}\}/)
    assert.match(test, /ATTEMPT: \$\{\{ needs\.images\.outputs\.attempt \}\}/)
    const final = body("ci")
    assert.match(
      final,
      /artifact-ids: \$\{\{ needs\.static\.outputs\.measurement-id \}\},\$\{\{ needs\.images\.outputs\.measurement-id \}\},\$\{\{ needs\.test-image\.outputs\.measurement-id \}\}/
    )
    assert.match(final, /suite-run\.mts verify reports measurements$/m)
    // What is taken by a name is only the reports, which replace each other, never a measurement.
    for (const { name, body: text } of jobs) {
      for (const step of text
        .split(/^(?= {6}- )/m)
        .filter((part) => part.includes("download-artifact"))) {
        assert.ok(
          /artifact-ids: /.test(step) || /pattern: test-report-\*/.test(step),
          `${name}: ${step}`
        )
        if (/artifact-ids: /.test(step)) assert.match(step, /merge-multiple: true/, name)
      }
      for (const [, artifact = ""] of text.matchAll(
        /^ {10}name: ((?:measurement|image-transfer).*)$/gm
      )) {
        assert.doesNotMatch(artifact, /^test-report-/)
        assert.match(artifact, /\$\{\{ github\.run_attempt \}\}$/)
      }
    }
  })

  it("keeps the images job in its order, and measures the real image after the tests", () => {
    const body = jobs.find(({ name }) => name === "images")?.body ?? ""
    const order = [
      "pnpm test:images --report",
      "pnpm test:e2e --report",
      "release-measure.mts real",
      "release-transfer.mts pack",
      "name: image-transfer",
      "name: release-oci-layout",
      "release-manifest.mts verify",
      "release-oci.mts verify",
    ].map((text) => body.indexOf(text))
    assert.ok(
      order.every((index) => index > 0),
      order.join()
    )
    assert.deepEqual(
      order,
      order.toSorted((left, right) => left - right)
    )
    // The image with test content never becomes part of a release, nor is anything pushed.
    const test = jobs.find(({ name }) => name === "test-image")?.body ?? ""
    assert.doesNotMatch(test, /release-oci-layout|release-artifacts|docker push|login/)
    assert.match(test, /pnpm test:test-image --report/)
  })

  // Spec 004, 10.2.
  it("builds no release image before the static pages passed with the RUM", () => {
    const body = (name: string) => jobs.find((job) => job.name === name)?.body ?? ""
    const needsOf = (name: string) =>
      /^ {4}needs: \[?([^\]\n]+)\]?$/m.exec(body(name))?.[1]?.split(", ") ?? []
    assert.deepEqual(needsOf("static"), [], "nothing holds it back")
    assert.deepEqual(needsOf("images"), ["static"])
    assert.deepEqual(needsOf("test-image"), ["images"])
    // With a condition of its own, a job could run after a failure.
    for (const name of ["static", "images", "test-image"]) {
      assert.doesNotMatch(body(name), /^ {4}(?:if|continue-on-error):/m, name)
      assert.ok(needsOf("ci").includes(name), `ci needs ${name} itself`)
    }
    // GitHub skips what depends on a job that did not succeed, and the last one refuses that.
    const good = Object.fromEntries(REQUIRED_JOBS.map((name) => [name, { result: "success" }]))
    for (const result of ["failure", "cancelled", "skipped"]) {
      const skipped = { result: "skipped" }
      const needs = { ...good, static: { result }, images: skipped, "test-image": skipped }
      assert.deepEqual(jobProblems(needs), [
        `the job static ended as ${result}`,
        "the job images ended as skipped",
        "the job test-image ended as skipped",
      ])
    }

    // The proof comes before anything else, and its absence stops the job.
    const [first = ""] = (body("images").split("    steps:\n")[1] ?? "")
      .split(/^(?= {6}- )/m)
      .filter((step) => step.startsWith("      - "))
    for (const [variable, output] of [
      ["ID", "measurement-id"],
      ["SHA256", "measurement-sha256"],
      ["ATTEMPT", "attempt"],
    ]) {
      assert.ok(first.includes(`${variable}: \${{ needs.static.outputs.${output} }}`), output)
    }
    const script = first.split("run: |\n")[1]?.replace(/^ {10}/gm, "")
    assert.ok(script)
    const proof = { ID: "123", SHA256: `sha256:${"a".repeat(64)}`, ATTEMPT: "1" }
    const check = (change: Partial<typeof proof>) =>
      spawnSync("bash", ["-e", "-c", script], {
        env: { PATH: process.env.PATH, ...proof, ...change },
        encoding: "utf8",
      })
    // An older attempt of a job that did not run again is still its proof.
    for (const change of [{}, { ATTEMPT: "3" }]) assert.equal(check(change).status, 0)
    for (const change of [{ ID: "" }, { SHA256: "" }, { SHA256: "sha256:a" }, { ATTEMPT: "0" }]) {
      const { status, stderr } = check(change)
      assert.equal(status, 1, JSON.stringify(change))
      assert.match(stderr, /no release image is built/)
    }
  })

  it("builds the image with test content once, only in its own job", () => {
    const body = (name: string) => jobs.find((job) => job.name === name)?.body ?? ""
    const steps = [
      "release-test-image.mts prepare",
      "pnpm test:test-image-runtime --report",
      "pnpm test:test-image --report",
      "release-measure.mts test",
    ]
    const order = steps.map((text) => body("test-image").indexOf(text))
    assert.ok(
      order.every((index, at) => index > (order[at - 1] ?? 0)),
      order.join()
    )
    for (const text of steps) assert.equal(workflow.split(text).length, 2, text)

    // The tests of the other jobs do not build it, and the ones of its job use what was prepared.
    const repository = new Repository(ROOT)
    const assignments = classify(readSources())
    const builds = /TEST_CONTENT_IMAGE\]|testContent:|testSeo:|release-test-image/
    for (const { name, job } of PROJECTS) {
      if (job === "test-image") continue
      for (const file of assignments.get(name) ?? []) {
        if (file.startsWith("scripts/")) continue
        assert.doesNotMatch(repository.source(file), builds, `${name}: ${file}`)
      }
    }
    const runtime = assignments.get("test-image-runtime") ?? []
    assert.deepEqual(runtime, ["infra/docker/test/test-image/web-test-content.test.mts"])
    for (const file of runtime) {
      const source = repository.source(file)
      assert.match(source, /readImageState\(\)/)
      // The build without the files is refused, so it leaves no other image.
      assert.equal(source.split("buildReleaseImages(").length, 2)
      assert.match(source, /assert\.throws\(\s*\(\) =>\s*buildReleaseImages\(/)
    }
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
    const [a, b] = [{ result: "success" }, { result: "skipped" }]
    assert.deepEqual(jobProblems({ a, b }, ["a", "b"]), ["the job b ended as skipped"])
    assert.deepEqual(jobProblems({ a }, ["a"]), [])
    // One that was taken out of the list did not succeed, and neither did an unknown one.
    assert.deepEqual(jobProblems({ a }, ["a", "b"]), [
      "the job b is not among the ones that the final job needs",
    ])
    assert.deepEqual(jobProblems({ a, c: a }, ["a"]), ["the job c is not a known one"])
    assert.equal(jobProblems({}).length, REQUIRED_JOBS.length)
  })
})
