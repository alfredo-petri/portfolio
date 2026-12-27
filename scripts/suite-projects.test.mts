import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, normalize } from "node:path"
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

const splitTopLevelTitles = (
  file: string,
  source: string,
  modules: ReadonlyMap<string, string> = new Map()
): string[] => {
  const sources = new Map(modules)
  sources.set(file, source)
  const testRoots = new Set([
    "test",
    "it",
    "describe",
    "suite",
    "only",
    "skip",
    "todo",
    "expectFailure",
  ])
  const hookRoots = new Set(["before", "after", "beforeEach", "afterEach"])
  const direct = new Set(["describe", "suite", "it", "test"])
  type Binding =
    | { kind: "root"; exported: string; aliased: boolean }
    | { kind: "hook"; exported: string; aliased: boolean }
    | { kind: "namespace" }
  type Module = {
    file: string
    parsed: ts.SourceFile
    bindings: Map<string, Binding>
    imports: Map<string, { target: string | undefined }>
    edges: string[]
    unresolved: string[]
    directTest: boolean
    loader: boolean
  }
  const resolveLocal = (fromFile: string, specifier: string): string | undefined => {
    if (!specifier.startsWith(".")) return undefined
    const base = normalize(join(dirname(fromFile), specifier))
    const candidates = [
      base,
      ...["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].map(
        (extension) => `${base}.${extension}`
      ),
      ...["ts", "tsx", "mts", "js", "mjs"].map((extension) => `${base}/index.${extension}`),
    ]
    return candidates.find((candidate) => sources.has(candidate))
  }
  // Node erases `import type`/`export type`, but keeps inline type-only import/export specifiers as
  // runtime side-effect module loads. Track both cases conservatively.
  const runtimeImport = (statement: ts.ImportDeclaration): boolean =>
    !statement.importClause?.isTypeOnly
  const runtimeExport = (statement: ts.ExportDeclaration): boolean => !statement.isTypeOnly
  const nodeTestImportBinding = (statement: ts.ImportDeclaration): boolean => {
    const clause = statement.importClause
    if (!clause) return true
    if (clause.isTypeOnly) return false
    if (clause.name) return true
    const named = clause.namedBindings
    if (!named) return true
    if (ts.isNamespaceImport(named)) return true
    return named.elements.some((element) => !element.isTypeOnly)
  }
  const parsedModules = new Map<string, Module>()
  const parseModule = (moduleFile: string): Module => {
    const parsed = ts.createSourceFile(
      moduleFile,
      sources.get(moduleFile) ?? "",
      ts.ScriptTarget.Latest,
      true
    )
    const bindings = new Map<string, Binding>()
    const imports = new Map<string, { target: string | undefined }>()
    const edges: string[] = []
    const unresolved: string[] = []
    let directTest = false
    let loader = false
    const detectLoader = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) loader = true
        if (ts.isIdentifier(node.expression) && node.expression.text === "require") loader = true
      }
      ts.forEachChild(node, detectLoader)
    }
    detectLoader(parsed)
    const addEdge = (specifier: string, nodeTestBinding: boolean): void => {
      if (specifier === "node:test") {
        if (nodeTestBinding) directTest = true
        return
      }
      if (specifier === "node:module") {
        loader = true
        return
      }
      if (!specifier.startsWith(".")) return
      const target = resolveLocal(moduleFile, specifier)
      if (target === undefined) unresolved.push(specifier)
      else edges.push(target)
    }
    for (const statement of parsed.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)) {
        const specifier = statement.moduleSpecifier.text
        const clause = statement.importClause
        if (runtimeImport(statement)) {
          addEdge(specifier, specifier === "node:test" ? nodeTestImportBinding(statement) : false)
          const target = specifier.startsWith(".") ? resolveLocal(moduleFile, specifier) : undefined
          if (clause && !clause.isTypeOnly) {
            if (clause.name) imports.set(clause.name.text, { target })
            const named = clause.namedBindings
            if (named && ts.isNamespaceImport(named)) {
              imports.set(named.name.text, { target })
            } else if (named && ts.isNamedImports(named)) {
              for (const element of named.elements) {
                if (!element.isTypeOnly) imports.set(element.name.text, { target })
              }
            }
          }
        }
        if (specifier === "node:test" && clause && !clause.isTypeOnly) {
          if (clause.name) bindings.set(clause.name.text, { kind: "namespace" })
          const named = clause.namedBindings
          if (named && ts.isNamespaceImport(named)) {
            bindings.set(named.name.text, { kind: "namespace" })
          } else if (named && ts.isNamedImports(named)) {
            for (const element of named.elements) {
              if (element.isTypeOnly) continue
              const imported = (element.propertyName ?? element.name).text
              const local = element.name.text
              if (testRoots.has(imported)) {
                bindings.set(local, {
                  kind: "root",
                  exported: imported,
                  aliased: local !== imported,
                })
              } else if (hookRoots.has(imported)) {
                bindings.set(local, {
                  kind: "hook",
                  exported: imported,
                  aliased: local !== imported,
                })
              }
            }
          }
        }
      } else if (
        ts.isExportDeclaration(statement) &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(statement.moduleSpecifier) &&
        runtimeExport(statement)
      ) {
        const specifier = statement.moduleSpecifier.text
        addEdge(specifier, specifier === "node:test")
      }
    }
    return {
      file: moduleFile,
      parsed,
      bindings,
      imports,
      edges,
      unresolved,
      directTest,
      loader,
    }
  }
  const queue = [file]
  while (queue.length > 0) {
    const moduleFile = queue.shift()
    if (moduleFile === undefined || parsedModules.has(moduleFile)) continue
    if (!sources.has(moduleFile)) continue
    const module = parseModule(moduleFile)
    parsedModules.set(moduleFile, module)
    for (const edge of module.edges) if (!parsedModules.has(edge)) queue.push(edge)
  }
  const testAware = new Map<string, boolean>()
  for (const module of parsedModules.values()) {
    testAware.set(module.file, module.directTest || module.loader)
  }
  let changed = true
  while (changed) {
    changed = false
    for (const module of parsedModules.values()) {
      if (!testAware.get(module.file) && module.edges.some((edge) => testAware.get(edge))) {
        testAware.set(module.file, true)
        changed = true
      }
    }
  }
  const titles: string[] = []
  const problems: string[] = []
  const mark = (message: string): void => {
    if (!problems.includes(message)) problems.push(message)
  }
  const testAwareImport = (module: Module, name: string): boolean => {
    const imported = module.imports.get(name)
    return imported?.target !== undefined && testAware.get(imported.target) === true
  }
  const safeLocalImport = (module: Module, name: string): boolean => {
    const imported = module.imports.get(name)
    return imported?.target !== undefined && testAware.get(imported.target) !== true
  }
  const referenceIdentifier = (node: ts.Identifier): boolean => {
    const parent = node.parent
    const propertyName =
      parent !== undefined && ts.isPropertyAccessExpression(parent) && parent.name === node
    const propertyKey =
      parent !== undefined &&
      ((ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isMethodSignature(parent) && parent.name === node) ||
        (ts.isJsxAttribute(parent) && parent.name === node))
    const declarationName =
      parent !== undefined &&
      ((ts.isVariableDeclaration(parent) && parent.name === node) ||
        (ts.isFunctionDeclaration(parent) && parent.name === node) ||
        (ts.isClassDeclaration(parent) && parent.name === node) ||
        (ts.isParameter(parent) && parent.name === node) ||
        ts.isImportSpecifier(parent) ||
        ts.isImportClause(parent) ||
        ts.isNamespaceImport(parent) ||
        ts.isExportSpecifier(parent))
    return !propertyName && !propertyKey && !declarationName
  }
  for (const module of parsedModules.values()) {
    for (const specifier of module.unresolved) {
      mark(`${module.file}: unresolved local import "${specifier}" cannot be proved safe`)
    }
  }
  const acceptedTop = (
    expression: ts.Expression,
    bindings: ReadonlyMap<string, Binding>
  ):
    | {
        title?: string
        hook?: boolean
        call?: ts.CallExpression
        callback?: ts.Expression
        problem?: string
      }
    | undefined => {
    if (!ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression)) return
    const name = expression.expression.text
    const binding = bindings.get(name)
    if (!binding) return
    if (binding.kind === "namespace") {
      return { problem: `unsupported Node test alias or namespace "${name}"` }
    }
    if (binding.aliased) {
      return {
        problem:
          binding.kind === "hook"
            ? `unsupported Node test hook alias "${name}"`
            : `unsupported Node test registration "${name}"`,
      }
    }
    if (expression.questionDotToken) {
      return { problem: `unsupported Node test modifier "${name}"` }
    }
    const last = expression.arguments[expression.arguments.length - 1]
    if (binding.kind === "hook") {
      if (!last || !(ts.isArrowFunction(last) || ts.isFunctionExpression(last))) {
        return { problem: `top-level Node test hook "${name}" without literal callback` }
      }
      return { hook: true, call: expression, callback: last }
    }
    if (!direct.has(binding.exported)) {
      return { problem: `unsupported Node test registration "${name}"` }
    }
    const [first] = expression.arguments
    if (!first || !ts.isStringLiteralLike(first)) {
      return { problem: `non-literal top-level test registration "${name}"` }
    }
    if (!last || !(ts.isArrowFunction(last) || ts.isFunctionExpression(last))) {
      return { problem: `top-level test registration "${name}" without literal callback` }
    }
    return { title: first.text, call: expression, callback: last }
  }
  const scanEvaluation = (node: ts.Node, module: Module, importedModule: boolean): void => {
    if (ts.isTypeNode(node)) return
    if (ts.isFunctionLike(node)) return
    if (ts.isIdentifier(node) && referenceIdentifier(node)) {
      if (node.text === "require") {
        mark("unproven runtime module loading (require) outside a covered top-level suite")
      } else if (module.bindings.has(node.text)) {
        mark(`unprovable Node test API reference "${node.text}" outside a covered top-level suite`)
      }
    }
    if (ts.isCallExpression(node)) {
      const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const requireCall = ts.isIdentifier(node.expression) && node.expression.text === "require"
      if (dynamicImport || requireCall) {
        mark(
          `unproven runtime module loading (${dynamicImport ? "import" : "require"}) outside a covered top-level suite`
        )
      } else if (importedModule) {
        mark(`imported module ${module.file} has an unsupported top-level call or registration`)
      } else {
        mark("unsupported top-level call expression outside a covered suite")
      }
    }
    if (ts.isNewExpression(node)) {
      mark(
        importedModule
          ? `imported module ${module.file} has an unsupported top-level call or registration`
          : "unsupported top-level construction outside a covered suite"
      )
    }
    if (ts.isTaggedTemplateExpression(node)) {
      mark(
        importedModule
          ? `imported module ${module.file} has an unsupported top-level call or registration`
          : "unsupported top-level tagged template evaluation outside a covered suite"
      )
    }
    ts.forEachChild(node, (child) => scanEvaluation(child, module, importedModule))
  }
  const scanHookCallback = (node: ts.Node, module: Module): void => {
    if (ts.isTypeNode(node)) return
    if (ts.isFunctionLike(node)) return
    if (ts.isIdentifier(node) && referenceIdentifier(node)) {
      if (node.text === "require") {
        mark("unproven runtime module loading (require) in top-level hook callback")
      } else if (module.bindings.has(node.text)) {
        mark(`unprovable Node test API reference "${node.text}" in top-level hook callback`)
      } else if (testAwareImport(module, node.text)) {
        mark(`top-level hook callback references test-aware helper "${node.text}"`)
      }
    }
    if (ts.isCallExpression(node)) {
      const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const requireCall = ts.isIdentifier(node.expression) && node.expression.text === "require"
      if (dynamicImport || requireCall) {
        mark(
          `unproven runtime module loading (${dynamicImport ? "import" : "require"}) in top-level hook callback`
        )
      } else if (ts.isIdentifier(node.expression)) {
        const name = node.expression.text
        if (module.bindings.has(name)) {
          mark(`unprovable Node test API reference "${name}" in top-level hook callback`)
        } else if (testAwareImport(module, name)) {
          mark(`top-level hook callback calls test-aware helper "${name}"`)
        } else if (!safeLocalImport(module, name)) {
          mark(`top-level hook callback calls unproven local function "${name}"`)
        }
      } else if (!ts.isPropertyAccessExpression(node.expression)) {
        mark("unsupported call expression in top-level hook callback")
      }
    }
    if (ts.isTaggedTemplateExpression(node)) {
      mark("unsupported tagged template evaluation in top-level hook callback")
    }
    if (ts.isNewExpression(node)) {
      mark("unsupported construction in top-level hook callback")
    }
    ts.forEachChild(node, (child) => scanHookCallback(child, module))
  }
  const rootModule = parsedModules.get(file)
  if (rootModule === undefined) throw new Error(`${file}: split file module was not parsed`)
  for (const statement of rootModule.parsed.statements) {
    if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) continue
    if (ts.isExpressionStatement(statement)) {
      const accepted = acceptedTop(statement.expression, rootModule.bindings)
      if (
        accepted?.call !== undefined &&
        accepted.callback !== undefined &&
        (accepted.title !== undefined || accepted.hook)
      ) {
        if (accepted.title !== undefined) titles.push(accepted.title)
        // The callback body is covered by a declared suite/test. A hook callback is not a selected
        // group, so it is scanned conservatively for direct or helper test registration while
        // still allowing proven imports and member calls used by real setup/cleanup hooks.
        for (const argument of accepted.call.arguments) {
          if (argument === accepted.callback) continue
          scanEvaluation(argument, rootModule, false)
        }
        if (
          accepted.hook &&
          (ts.isArrowFunction(accepted.callback) || ts.isFunctionExpression(accepted.callback))
        ) {
          scanHookCallback(accepted.callback.body, rootModule)
        }
        continue
      }
      if (accepted?.problem) {
        mark(accepted.problem)
        continue
      }
    }
    scanEvaluation(statement, rootModule, false)
  }
  for (const module of parsedModules.values()) {
    if (module.file === file || !testAware.get(module.file)) continue
    for (const statement of module.parsed.statements) {
      if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) continue
      scanEvaluation(statement, module, true)
    }
  }
  if (problems.length > 0) throw new Error(`${file}: ${problems.join("; ")}`)
  return titles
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

  it("proves that declared split titles cover every top-level test once and refuses unproven registrations", () => {
    const repository = new Repository(ROOT)
    const moduleSources = new Map(repository.code().map((file) => [file, repository.source(file)]))
    for (const configured of PROJECTS) {
      for (const split of configured.split ?? []) {
        const declared = split.parts.flatMap(({ titles: own }) => own)
        const topLevel = splitTopLevelTitles(
          split.file,
          readFileSync(join(ROOT, split.file), "utf8"),
          moduleSources
        )
        assert.deepEqual([...declared].sort(), topLevel.sort(), split.file)
      }
    }
    const accepted = splitTopLevelTitles(
      "fixture.test.mts",
      `import { after, before, describe, it, suite, test } from "node:test"
      before(() => {})
      after(() => {})
      describe("Suite A", { timeout: 10 }, () => {
        it("inside A", () => {})
        for (const name of ["loop"]) test(name, () => {})
        it.skip("skipped inside A", () => {})
      })
      suite("Suite B", () => { it("inside B", () => {}) })
      it("Standalone", () => {})
      test("Standalone test", () => {})`
    )
    assert.deepEqual(accepted.sort(), ["Standalone", "Standalone test", "Suite A", "Suite B"])
    for (const [source, pattern] of [
      [
        `import { it } from "node:test"
        for (const name of ["Generated"]) it(name, () => {})`,
        /unprovable Node test API reference/,
      ],
      [
        `import { it } from "node:test"
        it.skip("skipped", () => {})`,
        /unprovable Node test API reference/,
      ],
      [
        `import { test } from "node:test"
        test.todo("todo")`,
        /unprovable Node test API reference/,
      ],
      [
        `import { it as check } from "node:test"
        check("aliased", () => {})`,
        /unsupported Node test registration/,
      ],
      [
        `import { describe as group } from "node:test"
        group("aliased suite", () => {})`,
        /unsupported Node test registration/,
      ],
      [
        `import * as nodeTest from "node:test"
        nodeTest.it("namespace", () => {})`,
        /unprovable Node test API reference/,
      ],
      [
        'import { describe } from "node:test"\n        describe(`Suite ${name}`, () => {})',
        /non-literal top-level test registration/,
      ],
      [
        `import { describe } from "node:test"
        if (true) describe("inside if", () => {})`,
        /unprovable Node test API reference/,
      ],
      [
        `import { expectFailure } from "node:test"
        expectFailure("expected", () => {})`,
        /unsupported Node test registration/,
      ],
      [
        `const { it } = require("node:test")
        it("required", () => {})`,
        /unproven runtime module loading|unprovable/,
      ],
      [
        `const nodeTest = await import("node:test")
        nodeTest.it("dynamic", () => {})`,
        /unproven runtime module loading|unprovable/,
      ],
      [
        [
          'import { describe, it } from "node:test"',
          'describe("A", () => { it("inner", () => {}) })',
          "const { test: check } = await import(`node:test`)",
          'check("Gone", () => {})',
        ].join("\n"),
        /unproven runtime module loading/,
      ],
      [
        [
          'import { describe, it } from "node:test"',
          'describe("A", () => { it("inner", () => {}) })',
          'const moduleName = "node:test"',
          "const { test: check } = await import(moduleName)",
          'check("Gone", () => {})',
        ].join("\n"),
        /unproven runtime module loading/,
      ],
      [
        `import { describe, it } from "node:test"
        describe("A", { timeout: (it("Gone", () => {}), 1000) }, () => { it("inner", () => {}) })`,
        /unprovable Node test API reference/,
      ],
      [
        `import { describe } from "node:test"
        describe("callback missing", { timeout: 10 }, () => {}) // positive sibling
        describe("no callback", { timeout: 10 })`,
        /without literal callback/,
      ],
    ] as const) {
      assert.throws(() => splitTopLevelTitles("fixture.test.mts", source), pattern)
    }
    const imported = (entries: Record<string, string>): ReadonlyMap<string, string> =>
      new Map(Object.entries(entries))
    for (const [root, modules, pattern] of [
      [
        `import { describe, it } from "node:test"
        import { register } from "./helpers/register.mts"
        register()
        describe("Covered", () => { it("inner", () => {}) })`,
        {
          "helpers/register.mts": `import { it } from "node:test"
          export const register = () => { it("new case", () => {}) }`,
        },
        /unsupported top-level call expression outside a covered suite/,
      ],
      [
        `import { describe } from "node:test"
        import "./helpers/escaped.mts"
        describe("Covered", () => {})`,
        {
          "helpers/escaped.mts": `import { it } from "node:test"
          it("new case", () => {})`,
        },
        /imported module .*escaped\.mts has an unsupported top-level call or registration/,
      ],
      [
        `import { describe } from "node:test"
        import "./helpers/wrapper.mts"
        describe("Covered", () => {})`,
        {
          "helpers/wrapper.mts": `import "./escaped.mts"`,
          "helpers/escaped.mts": `import { it } from "node:test"
          it("new case", () => {})`,
        },
        /imported module .*escaped\.mts has an unsupported top-level call or registration/,
      ],
      [
        `import { describe } from "node:test"
        import "./helpers/barrel.mts"
        describe("Covered", () => {})`,
        {
          "helpers/barrel.mts": `export * from "./escaped.mts"`,
          "helpers/escaped.mts": `import { it } from "node:test"
          it("new case", () => {})`,
        },
        /imported module .*escaped\.mts has an unsupported top-level call or registration/,
      ],
      [
        `import { describe, it } from "node:test"
        import { register } from "./helpers/barrel.mts"
        register()
        describe("Covered", () => { it("inner", () => {}) })`,
        {
          "helpers/barrel.mts": `export { register } from "./register.mts"`,
          "helpers/register.mts": `import { it } from "node:test"
          export const register = () => { it("new case", () => {}) }`,
        },
        /unsupported top-level call expression outside a covered suite/,
      ],
      [
        `import { describe } from "node:test"
        import { register } from "./missing.mts"
        describe("Covered", () => {})`,
        {},
        /unresolved local import "\.\/missing\.mts" cannot be proved safe/,
      ],
      [
        `import { before, describe } from "node:test"
        import { register } from "./helpers/register.mts"
        before(() => { register() })
        describe("Covered", () => {})`,
        {
          "helpers/register.mts": `import { it } from "node:test"
          export const register = () => { it("new case", () => {}) }`,
        },
        /top-level hook callback.*register/,
      ],
      [
        `import { before, describe, it } from "node:test"
        before(() => { it("escaped", () => {}) })
        describe("Covered", () => {})`,
        {},
        /Node test API reference .* in top-level hook callback/,
      ],
      [
        `import { before, describe } from "node:test"
        import { register } from "./helpers/register.mts"
        before(() => { register\`case\` })
        describe("Covered", () => {})`,
        {
          "helpers/register.mts": `import { it } from "node:test"
          export const register = () => { it("new case", () => {}) }`,
        },
        /tagged template evaluation in top-level hook callback/,
      ],
      [
        `import { describe } from "node:test"
        import { register } from "./helpers/register.mts"
        register\`case\`
        describe("Covered", () => {})`,
        {
          "helpers/register.mts": `import { it } from "node:test"
          export const register = () => { it("new case", () => {}) }`,
        },
        /unsupported top-level tagged template/,
      ],
      [
        `import { describe } from "node:test"
        import { type Fixture } from "./helpers/register.mts"
        describe("A", () => {})
        describe("B", () => {})`,
        {
          "helpers/register.mts": `import { it } from "node:test"
          export type Fixture = number
          export function register() { it("new case", () => {}) }
          register()`,
        },
        /imported module .*register\.mts has an unsupported top-level call or registration/,
      ],
      [
        `import { describe } from "node:test"
        export { type Fixture } from "./helpers/register.mts"
        describe("A", () => {})
        describe("B", () => {})`,
        {
          "helpers/register.mts": `import { it } from "node:test"
          export type Fixture = number
          export function register() { it("new case", () => {}) }
          register()`,
        },
        /imported module .*register\.mts has an unsupported top-level call or registration/,
      ],
    ] as const) {
      assert.throws(() => splitTopLevelTitles("fixture.test.mts", root, imported(modules)), pattern)
    }
    // A helper invoked inside a selected callback stays inside its parent's identity; the same
    // helper imported and invoked at top level is refused above.
    assert.deepEqual(
      splitTopLevelTitles(
        "fixture.test.mts",
        `import { describe } from "node:test"
        import { register } from "./helpers/register.mts"
        describe("Suite A", () => {
          register()
          another()
        })
        const another = () => {}`,
        imported({
          "helpers/register.mts": `import { it } from "node:test"
          export const register = () => { it("new case", () => {}) }`,
        })
      ),
      ["Suite A"]
    )
    // Node 26 erases `import type`/`export type` but keeps inline type-only imports/reexports as
    // runtime side-effect loads; the latter must reach the helper's top-level registration.
    for (const source of [
      `import { describe } from "node:test"
      import type { Fixture } from "./helpers/register.mts"
      describe("A", () => {})
      describe("B", () => {})`,
      `import { describe } from "node:test"
      export type { Fixture } from "./helpers/register.mts"
      describe("A", () => {})
      describe("B", () => {})`,
    ]) {
      assert.deepEqual(
        splitTopLevelTitles(
          "fixture.test.mts",
          source,
          imported({
            "helpers/register.mts": `import { it } from "node:test"
            export type Fixture = number
            export function register() { it("new case", () => {}) }
            register()`,
          })
        ),
        ["A", "B"]
      )
    }
    // Real top-level hooks remain valid when they call a proven non-test-aware local helper or
    // dispose an assigned resource through a member call.
    assert.deepEqual(
      splitTopLevelTitles(
        "fixture.test.mts",
        `import { after, before, describe } from "node:test"
        import { publish } from "./helpers/setup.mts"
        let releases: { dispose: () => void } | undefined
        before(async () => { releases = await publish(["1"]) })
        after(() => releases?.dispose())
        describe("Suite A", () => {})`,
        imported({
          "helpers/setup.mts": `import { type TestContext } from "node:test"
          export const publish = async (_versions: string[]) => ({ dispose: () => {} })`,
        })
      ),
      ["Suite A"]
    )
  })

  it("selects split top-level titles with the real Node 26 filter, including dynamic children", () => {
    mkdirSync(join(ROOT, ".tmp"), { recursive: true })
    const directory = mkdtempSync(join(ROOT, ".tmp", "suite-filter-"))
    const file = join(directory, "split.test.mjs")
    try {
      writeFileSync(
        file,
        `import { describe, it } from "node:test"
        describe("Suite A", () => {
          it("child one", () => {})
          for (const name of ["loop child"]) it(name, () => {})
        })
        describe("Suite B", () => { it("child two", () => {}) })
        it("Standalone", () => {})`
      )
      const env = cleanGitEnvironment()
      Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
      const result = spawnSync(
        process.execPath,
        [
          "--test",
          `--test-name-pattern=${filterFor(["Suite A", "Standalone"])}`,
          "--test-reporter=spec",
          file,
        ],
        { cwd: ROOT, env, encoding: "utf8" }
      )
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
      assert.match(result.stdout, /child one/)
      assert.match(result.stdout, /loop child/)
      assert.match(result.stdout, /Standalone/)
      assert.doesNotMatch(result.stdout, /child two/)

      // Node matches a child's own title too, and a negative skip pattern cannot safely exclude
      // another part: skipping top-level "B" also drops the selected A > B child.
      const childFile = join(directory, "children.test.mjs")
      writeFileSync(
        childFile,
        `import { describe, it } from "node:test"
        describe("A", () => {
          it("B", () => { console.log("NESTED_B_RAN") })
          it("C", () => { console.log("NESTED_C_RAN") })
        })`
      )
      const byChild = spawnSync(
        process.execPath,
        ["--test", "--test-name-pattern=^B$", "--test-reporter=spec", childFile],
        { cwd: ROOT, env, encoding: "utf8" }
      )
      assert.equal(byChild.status, 0, `${byChild.stdout}\n${byChild.stderr}`)
      assert.match(byChild.stdout, /NESTED_B_RAN/)
      assert.doesNotMatch(byChild.stdout, /NESTED_C_RAN/)
      const withSkip = spawnSync(
        process.execPath,
        [
          "--test",
          "--test-name-pattern=^A$",
          "--test-skip-pattern=^B$",
          "--test-reporter=spec",
          childFile,
        ],
        { cwd: ROOT, env, encoding: "utf8" }
      )
      assert.equal(withSkip.status, 0, `${withSkip.stdout}\n${withSkip.stderr}`)
      assert.match(withSkip.stdout, /NESTED_C_RAN/)
      assert.doesNotMatch(withSkip.stdout, /NESTED_B_RAN/)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("rejects runtime @playwright/test imports outside the central evidence helper", () => {
    const repository = new Repository(ROOT)
    const actual = new Map(
      [...repository.files]
        .filter((file) => file.startsWith("apps/web/e2e/") && file.endsWith(".ts"))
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
    // The workflow keeps the report mode for images/e2e and never publishes releases on recovery.
    assert.match(workflow, /pnpm test:images --report/)
    assert.match(workflow, /pnpm test:e2e --report/)
    assert.match(workflow, /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/)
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
