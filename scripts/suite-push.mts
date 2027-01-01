// Which tests the pre-push may run on this machine, which can be a server in production. Everything
// else is left to the CI. This file starts nothing when imported, not even Git, so that its tests run
// without permission to start a process. Guide: aicontext/testes.md.
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { posix, relative, resolve } from "node:path"

import { pathKind, type PathKind } from "./suite-files.mts"
import type { Durations } from "./suite-projects.mts"

// Before a push: only what is fast, by the durations measured in the CI.
const QUICK_LIMIT_SECONDS = 10

export type QuickSelection = {
  chosen: string[]
  left: { file: string; reason: string }[]
}

// Conservative quick/pre-push choice: only a positive measured duration is a budgetable test. A
// missing measurement or a rounded zero is left to the CI with an explicit reason and command.
export const quickSelection = (
  candidates: readonly string[],
  durations: Durations,
  limit = QUICK_LIMIT_SECONDS
): QuickSelection => {
  const measured = (file: string): number | undefined => {
    const value = durations[file]
    return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined
  }
  const ordered = [...candidates].sort((a, b) => {
    const left = measured(a) ?? Number.POSITIVE_INFINITY
    const right = measured(b) ?? Number.POSITIVE_INFINITY
    return left === right ? a.localeCompare(b) : left - right
  })
  let budget = limit
  const chosen: string[] = []
  const left: { file: string; reason: string }[] = []
  for (const file of ordered) {
    const seconds = measured(file)
    if (seconds === undefined) {
      const value = durations[file]
      left.push({
        file,
        reason:
          value === undefined
            ? "no measured duration"
            : "rounded zero duration is not a measurement",
      })
      continue
    }
    if (budget - seconds < 0) {
      left.push({ file, reason: "over the quick budget" })
      continue
    }
    budget -= seconds
    chosen.push(file)
  }
  return { chosen, left }
}

// What the check reads: the checkout, or files in memory.
export type Tree = {
  source: (file: string) => string
  kind: (file: string) => PathKind
  projectOf: (test: string) => string | undefined
}

// The disk answers, and not the list of Git, because Vite also loads a file that Git ignores.
export const pushTree = (root: string, projectOf: Tree["projectOf"]): Tree => ({
  source: (file) => readFileSync(resolve(root, file), "utf8"),
  kind: (file) => pathKind(root, file),
  projectOf,
})

// Tests that someone read and that open no server or socket, start no process and send or wait for no
// signal. A new test stays out until it is reviewed and added here.
export const REVIEWED_TESTS: readonly string[] = [
  "apps/web/src/deploy/vercel-config.test.ts",
  "packages/operations/src/erasure-destination.test.ts",
]

// The only project of the pre-push. The dom one loads Astro and the plugins of its styles, and a click
// on a link makes happy-dom ask for the page; the others start processes.
const PROJECT = "functional"
const PROCESS_BLOCK = "scripts/suite-functional-setup.mts"
// What that project loads before its tests, in order.
export const SETUP: readonly string[] = [PROCESS_BLOCK, "scripts/suite-vitest-evidence-setup.mts"]
// The only file that may name child_process, because all that it does is block it. The exception is
// for this exact text: after any change the functional tests wait for a new review.
const PROCESS_BLOCK_SHA256 = "e997b8dfa3650597e5caa95862522eda6888ee28012c86725976b05574846657"

// What a reviewed test and all that it reaches may load from outside the repository, by exact name.
// A module of Node that can open a server or a socket, or start a process, never enters, not even for
// a function that does neither, such as isIP of node:net. Nor does a package of the workspace: which
// file it gives depends on the order of the conditions in its manifest.
const REVIEWED_MODULES: ReadonlySet<string> = new Set([
  ...["node:crypto", "node:fs", "node:os", "node:path", "vitest", "zod"],
  ...["@vercel/routing-utils", "ajv", "age-encryption"],
])

// Any other file would go through a plugin, as a style does, or load a JSX runtime.
const CODE = /\.[cm]?[jt]s$/
// What Vite tries for a name without extension. The order does not matter: two answers are refused.
const ENDINGS = ["mjs", "js", "mts", "ts", "jsx", "tsx", "json"].flatMap((extension) => [
  `.${extension}`,
  `/index.${extension}`,
])

// The check understands these few forms and takes them out of the text. Whatever is left with a word
// of UNKNOWN is refused, so a form that nobody thought of leaves the test to the CI.
const QUOTED = "[\"'`]([^\"'`]*)[\"'`]"
const KNOWN = new RegExp(
  [
    // Types disappear before the test runs.
    String.raw`\b(?:import|export)\s+type\s+(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s*["'][^"']*["']`,
    String.raw`\b(?:import|export)\s*(?:\w+\s*,?\s*)?(?:\*(?:\s*as\s+\w+)?|\{[^}]*\})?\s*from\s*${QUOTED}`,
    String.raw`\bimport\s*${QUOTED}`,
    String.raw`\bimport\s*\(\s*${QUOTED}\s*\)`,
    String.raw`\bimport\.meta\.(?:dirname|env|filename|url)\b`,
    String.raw`\bprocess\??\.(?:cwd|env|getuid|platform|stderr|stdout)\b`,
  ].join("|"),
  "g"
)
const UNKNOWN = new RegExp(
  [
    // Not the word in a comment: import followed by what only code has.
    String.raw`\bimport\s*(?:\.\s*meta\b[\s?.]*\w*|[("'\`{/]|\*\s*(?:as\b|/)|\w+\s*(?:,|=|\bfrom\b))`,
    String.raw`\bfrom\s*["'\`/]`,
    String.raw`["'\`]node:\w+`,
    String.raw`\.listen\b`,
    String.raw`\b(?:require|createRequire|getBuiltinModule|eval|Function|process|globalThis)\b`,
    // A mock may load a file of __mocks__, beside the one that it names.
    String.raw`\b(?:mock|doMock|importActual|importOriginal|importMock)\b`,
    String.raw`\b(?:fetch|sendBeacon|XMLHttpRequest|WebSocket|EventSource|(?:Shared)?Worker)\b`,
  ].join("|")
)

// Vitest loads the environment that a test names before any setup, and looks for the name in the whole
// text of the test, code included.
const ENVIRONMENT = /@(?:vitest|jest)-environment/

// A file with cases of its own, which Vitest would count for the test that loads it.
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/

// The snapshot of a test, which Vitest looks for and runs before the test, even when nothing uses it.
const snapshotOf = (test: string): string =>
  posix.join(posix.dirname(test), "__snapshots__", `${posix.basename(test)}.snap`)

type Reading = { problem: string } | { next: string[] }

// The files that a name means inside `file`, or why nobody can tell.
const filesOf = (file: string, name: string, tree: Tree): Reading => {
  if (REVIEWED_MODULES.has(name)) return { next: [] }
  if (!/^\.\.?(?:\/|$)/.test(name)) return { problem: `loads ${name} in ${file}` }
  const base = posix.join(posix.dirname(file), name)
  const refused = {
    problem: `loads ${name}, which is a link or leaves the repository, in ${file}`,
  }
  const kind = tree.kind(base)
  if (kind === "refused") return refused
  if (kind === "file") return { next: [base] }
  const found: string[] = []
  for (const ending of [...ENDINGS, "/package.json"]) {
    const candidate = tree.kind(`${base}${ending}`)
    if (candidate === "refused") return refused
    if (candidate === "file") found.push(`${base}${ending}`)
  }
  if (found.length > 1) {
    return { problem: `loads ${name}, which can be ${found.join(" or ")}, in ${file}` }
  }
  return found.length === 0 || found[0]?.endsWith("/package.json")
    ? { problem: `loads ${name} in ${file}` }
    : { next: found }
}

const read = (file: string, tree: Tree): Reading => {
  if (file.endsWith(".json")) return { next: [] }
  if (!CODE.test(file)) return { problem: `loads ${file}, which is not plain code` }
  const source = tree.source(file)
  if (
    file === PROCESS_BLOCK &&
    createHash("sha256").update(source).digest("hex") === PROCESS_BLOCK_SHA256
  ) {
    return { next: [] }
  }
  const next: string[] = []
  for (const [, ...names] of source.matchAll(KNOWN)) {
    const name = names.find((value) => value !== undefined)
    if (name === undefined) continue
    const target = filesOf(file, name, tree)
    if ("problem" in target) return target
    next.push(...target.next)
  }
  const [unknown] = UNKNOWN.exec(source.replaceAll(KNOWN, " ")) ?? []
  return unknown === undefined
    ? { next }
    : { problem: `uses ${unknown.replaceAll(/\s+/g, "")} in ${file}` }
}

// Why the pre-push leaves a test to the CI, or nothing. The list says who was reviewed; the files that
// the test reaches are read again on every push, because a dependency may have changed since then.
export const refusalOf = (
  test: string,
  tree: Tree,
  reviewed: readonly string[] = REVIEWED_TESTS
): string | undefined => {
  if (!reviewed.includes(test)) {
    return "not reviewed for the pre-push: it may need a server, a socket, a process or a signal"
  }
  const project = tree.projectOf(test)
  if (project !== PROJECT) {
    return `runs in the project ${project}, and the pre-push only runs ${PROJECT}`
  }
  const unread = [test, ...SETUP].find((file) => tree.kind(file) !== "file")
  if (unread !== undefined) return `needs ${unread}, which is a link or is missing`
  const snapshot = snapshotOf(test)
  if (tree.kind(snapshot) !== "missing") {
    return `has ${snapshot}, which Vitest runs before the test`
  }
  const [environment] = ENVIRONMENT.exec(tree.source(test)) ?? []
  if (environment !== undefined) return `uses ${environment} in ${test}`
  const reached = new Set([test, ...SETUP])
  for (const file of reached) {
    if (file !== test && TEST.test(file)) return `loads ${file}, which is another test`
    const reading = read(file, tree)
    if ("problem" in reading) return reading.problem
    for (const found of reading.next) reached.add(found)
  }
  return undefined
}

export const pushSelection = (
  candidates: readonly string[],
  durations: Durations,
  tree: Tree,
  { reviewed, limit }: { reviewed?: readonly string[]; limit?: number } = {}
): QuickSelection => {
  const safe: string[] = []
  const refused: QuickSelection["left"] = []
  for (const file of candidates) {
    const reason = refusalOf(file, tree, reviewed)
    if (reason === undefined) safe.push(file)
    else refused.push({ file, reason })
  }
  const { chosen, left } = quickSelection(safe, durations, limit)
  return { chosen, left: [...refused, ...left] }
}

// What the pre-push says of the tests that it ran and that did not pass. It names no command: the ones
// that run a single file here have no protection.
export const pushFailureText = (failed: readonly string[], empty: readonly string[]): string =>
  [
    "",
    "These files did not pass:",
    ...failed.map((file) => `${file} failed`),
    ...empty.map((file) => `${file} ran no test`),
    "Correct them and push again. The CI runs them with the rest of the suite.",
  ].join("\n")

// The exact files of a unit of the pre-push, for the configuration of Vitest. Its filters accept any
// part of a path, even of an absolute one, so `a.test.ts` would also load `a.test.ts.server.test.ts`.
export const PUSH_FILES = "PORTFOLIO_SUITE_PUSH_FILES"

export type VitestProject = {
  root: string
  test?: {
    dir?: string
    include?: string[]
    exclude?: string[]
    includeSource?: string[]
    environment?: string
    snapshotEnvironment?: string
    setupFiles?: string | string[]
    globalSetup?: string | string[]
  }
}
type PushPlugin = { name: string; configResolved: (config: VitestProject) => void }
type ProjectOptions = {
  test: {
    name: string
    root?: string
    include?: string[]
    setupFiles?: string | string[]
    globalSetup?: string | string[]
  }
}
type PushOptions = { css: { postcss: { plugins: never[] } } }
type PushProject = PushOptions & { plugins: PushPlugin[]; test: ProjectOptions["test"] }
export type PushConfig = PushOptions & {
  test: { update: "none"; projects: PushProject[] }
}

const exactPaths = (value: string): string[] => {
  const files = JSON.parse(value) as unknown
  const plain = (file: unknown): file is string =>
    typeof file === "string" && /^\w[\w./-]*$/.test(file) && !file.includes("..")
  if (!Array.isArray(files) || files.length === 0 || !files.every(plain)) {
    throw new Error(`${PUSH_FILES} needs a list of exact paths`)
  }
  const seen = new Set<string>()
  for (const file of files) {
    if (!REVIEWED_TESTS.includes(file)) {
      throw new Error(`${PUSH_FILES} includes ${file}, which is not reviewed for the pre-push`)
    }
    if (seen.has(file)) throw new Error(`${PUSH_FILES} includes duplicate file ${file}`)
    seen.add(file)
  }
  return files
}

// Vitest loads the files of `value` and no other, in Node and after the reviewed setup. A global setup
// runs in the main process, without the block of processes, so not even a reviewed file may be one.
const approve = (config: VitestProject, value: string): void => {
  const root = resolve(import.meta.dirname, "..")
  const files = exactPaths(value)
  const test = (config.test ??= {})
  const listOf = (own: string | string[] = []): string =>
    [own]
      .flat()
      .map((file) => relative(root, resolve(config.root, file)))
      .join(", ")
  const setup = listOf(test.setupFiles)
  const globalSetup = listOf(test.globalSetup)
  if (setup !== SETUP.join(", ") || globalSetup !== "") {
    throw new Error(
      `The project ${PROJECT} has setupFiles [${setup}] and globalSetup [${globalSetup}], and scripts/suite-push.mts only reviewed setupFiles [${SETUP.join(", ")}]. Review the setup and update SETUP.`
    )
  }
  test.dir = config.root
  test.include = files.map((file) => relative(config.root, resolve(root, file)))
  test.exclude = []
  test.includeSource = []
  test.environment = "node"
  // Another one could look for the snapshots in another place.
  test.snapshotEnvironment = undefined
}

// The configuration of Vitest, which in the pre-push has only the functional project. The filter
// --project is not enough: Vitest loads the configuration that a project extends, with Astro and its
// plugins, before it leaves that project out. A global setup of the root would run too. Nor does Vite
// look for a configuration of PostCSS, which is code, when it gets one from the start.
export const forPush = <Config extends { test: { projects: readonly ProjectOptions[] } }>(
  config: Config,
  value = process.env[PUSH_FILES]
): Config | PushConfig => {
  if (value === undefined) return config
  const configResolved = (project: VitestProject): void => approve(project, value)
  const plugins = [{ name: "portfolio:push-files", configResolved }]
  const css = (): PushOptions["css"] => ({ postcss: { plugins: [] } })
  const projects = config.test.projects
    .filter(({ test }) => test.name === PROJECT)
    .map(({ test }) => ({
      css: css(),
      plugins,
      test: {
        name: test.name,
        root: test.root,
        include: test.include,
        setupFiles: test.setupFiles,
        globalSetup: test.globalSetup,
      },
    }))
  return { css: css(), test: { update: "none", projects } }
}

// Where the tests that are never for the machine that pushes may run.
export const inProductCi = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.GITHUB_ACTIONS === "true" && env.GITHUB_WORKFLOW === "Product CI"

// Tests that start the pre-push itself. They stay in the plan, so the CI refuses a run where one of them
// is missing or skipped.
export const CI_ONLY_TESTS: readonly string[] = ["scripts/suite-push-run.test.mts"]

// What a report covers: everything in the Product CI, and anywhere else all but those tests.
export const reportUnits = <Unit extends { files: readonly string[] }>(
  units: readonly Unit[],
  env: NodeJS.ProcessEnv = process.env
): Unit[] =>
  inProductCi(env)
    ? [...units]
    : units
        .map((unit) => ({
          ...unit,
          files: unit.files.filter((file) => !CI_ONLY_TESTS.includes(file)),
        }))
        .filter(({ files }) => files.length > 0)
