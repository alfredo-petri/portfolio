// What ran in each job of the CI: reads the output of the runners, checks it against the plan and
// writes the tables for reviewers.
import { relative } from "node:path"

import {
  type Exceptions,
  EXCEPTIONS_FILE,
  type Filter,
  type Job,
  type Project,
  PROJECTS,
  ROOT,
  type Unit,
} from "./suite-projects.mts"
import type { NodeResult } from "./suite-reporter.mts"

export type Failure = { name: string; message: string }

export type FileReport = {
  file: string
  // Without the skipped ones, which did not run.
  tests: number
  failed: number
  // How many times each test ran, by its full name, and the names of the skipped ones.
  names: Record<string, number>
  skipped: string[]
  durationMs: number
  failures: Failure[]
}

export type UnitReport = {
  project: string
  part: string
  exitCode: number
  durationMs: number
  files: FileReport[]
  // Present in the report of a split file, to measure each part on its own.
  filters?: Record<string, Filter>
}

export type JobReport = { job: string; units: UnitReport[] }

const MESSAGE_LIMIT = 1_500

class Collector {
  private readonly files = new Map<string, FileReport>()

  file(path: string): FileReport {
    const file = path.startsWith("/") ? relative(ROOT, path) : path
    const known = this.files.get(file)
    if (known) return known
    const report = {
      ...{ file, tests: 0, failed: 0, durationMs: 0 },
      ...{ names: {}, skipped: [], failures: [] },
    }
    this.files.set(file, report)
    return report
  }

  test(path: string, status: string, failure: Failure): void {
    const report = this.file(path)
    if (status === "skipped") {
      report.skipped.push(failure.name)
      return
    }
    report.tests += 1
    report.names[failure.name] = (report.names[failure.name] ?? 0) + 1
    if (status === "failed") {
      report.failed += 1
      report.failures.push({ ...failure, message: failure.message.slice(0, MESSAGE_LIMIT) })
    }
  }

  reports(): FileReport[] {
    return [...this.files.values()].sort((a, b) => (a.file < b.file ? -1 : 1))
  }
}

// A test defined by a helper carries the path of the helper. Node writes the files one after the other,
// even when they run together, and closes each one with its total or with its own failure.
// The parents of a test come after it, so its full name is complete when they appear.
const byEntry = (lines: string): Map<string, NodeResult[]> => {
  const entries = new Map<string, NodeResult[]>()
  let open: NodeResult[] = []
  for (const line of lines.split("\n").filter(Boolean)) {
    const result = JSON.parse(line) as NodeResult
    if (result.name !== result.file) {
      const { name } = result
      const first = open.findLastIndex(({ nesting }) => nesting <= result.nesting) + 1
      for (const child of open.slice(first)) {
        if (child.nesting > result.nesting) child.name = `${name} > ${child.name}`
      }
    }
    open.push(result)
    if (result.name !== result.file) continue
    entries.set(result.file, [...(entries.get(result.file) ?? []), ...open])
    open = []
  }
  for (const result of open) entries.set(result.file, [...(entries.get(result.file) ?? []), result])
  return entries
}

export const parseNode = (lines: string): FileReport[] => {
  const collector = new Collector()
  for (const [entry, results] of byEntry(lines)) {
    const report = collector.file(entry)
    for (const { kind, name, status, durationMs, message = "" } of results) {
      if (kind === "file") report.durationMs = durationMs
      else if (kind === "suite") continue
      else if (name !== entry) collector.test(entry, status, { name, message })
      else if (status === "failed") {
        // Node reports a file without tests, or one that did not load, as a test with its path.
        report.failed += 1
        report.failures.push({ name: "(the file)", message })
      }
    }
    // A failed hook leaves a failed suite and maybe no failed test.
    const suite = results.find(({ kind, status }) => kind === "suite" && status === "failed")
    if (suite && report.failures.length === 0) {
      report.failed += 1
      const message = (suite.message ?? "").slice(0, MESSAGE_LIMIT)
      report.failures.push({ name: suite.name, message })
    }
  }
  return collector.reports()
}

type VitestJson = {
  testResults: {
    name: string
    startTime: number
    endTime: number
    status: string
    message: string
    assertionResults: { fullName: string; status: string; failureMessages: string[] | null }[]
  }[]
}

export const parseVitest = (json: string): FileReport[] => {
  const collector = new Collector()
  for (const result of (JSON.parse(json) as VitestJson).testResults) {
    const report = collector.file(result.name)
    report.durationMs += Math.max(0, result.endTime - result.startTime)
    for (const { fullName, status, failureMessages } of result.assertionResults) {
      collector.test(result.name, /^(?:passed|failed)$/.test(status) ? status : "skipped", {
        name: fullName,
        message: (failureMessages ?? []).join("\n"),
      })
    }
    if (result.status === "failed" && report.failures.length === 0) {
      report.failed += 1
      report.failures.push({ name: "(the file)", message: result.message.slice(0, MESSAGE_LIMIT) })
    }
  }
  return collector.reports()
}

type PlaywrightSuite = {
  title: string
  file: string
  suites?: PlaywrightSuite[]
  specs: {
    title: string
    tests: {
      projectName: string
      status: string
      results: { duration: number; error?: { message?: string } }[]
    }[]
  }[]
}

// One document per mode of the release stack.
export const parsePlaywright = (documents: readonly string[], directory: string): FileReport[] => {
  const collector = new Collector()
  const visit = (suite: PlaywrightSuite, parents: string[]): void => {
    const path = `${directory}/${suite.file}`
    for (const { title, tests } of suite.specs) {
      for (const { projectName, status, results } of tests) {
        collector.file(path).durationMs += results.reduce((sum, item) => sum + item.duration, 0)
        const outcome =
          status === "expected" ? "passed" : status === "skipped" ? "skipped" : "failed"
        collector.test(path, outcome, {
          name: [`[${projectName}]`, ...parents, title].join(" › "),
          message: results.map(({ error }) => error?.message ?? "").join("\n"),
        })
      }
    }
    for (const child of suite.suites ?? []) visit(child, [...parents, child.title])
  }
  for (const document of documents) {
    for (const suite of (JSON.parse(document) as { suites: PlaywrightSuite[] }).suites) {
      visit(suite, [])
    }
  }
  return collector.reports()
}

export type Skips = ReadonlyMap<string, ReadonlySet<string>>

// The names that each file may skip.
export const declaredSkips = ({ skips }: Exceptions): Skips => {
  const allowed = new Map<string, Set<string>>()
  for (const { file, variants, tests } of skips) {
    const names = variants.flatMap((variant) => tests.map((test) => variant + test))
    allowed.set(file, new Set([...(allowed.get(file) ?? []), ...names]))
  }
  return allowed
}

// What makes a unit fail even when the runner says that all is well.
export const unitProblems = (
  planned: Unit,
  report: UnitReport,
  skips: Skips,
  deferSkips = false
): string[] => {
  const problems: string[] = []
  const label = `${planned.project} ${planned.part}`
  const ran = new Map(report.files.map((file) => [file.file, file]))
  for (const file of planned.files) {
    const own = ran.get(file)
    if (!own || (own.tests === 0 && own.failed === 0))
      problems.push(`${label}: ${file} did not run`)
    if (!deferSkips) {
      for (const name of own?.skipped ?? []) {
        if (!skips.get(file)?.has(name)) problems.push(`${label}: ${file} skipped "${name}"`)
      }
    }
  }
  for (const file of ran.keys()) {
    if (!planned.files.includes(file)) problems.push(`${label}: ${file} is not of this part`)
  }
  for (const { file, failed } of report.files) {
    if (failed > 0) problems.push(`${label}: ${file} failed`)
  }
  if (report.exitCode !== 0 && problems.length === 0) {
    problems.push(`${label}: the runner ended with ${report.exitCode}`)
  }
  return problems
}

const key = ({ project, part }: { project: string; part: string }): string => `${project} ${part}`

// Every unit of the plan ran once, in its job, with all of its files.
export const planProblems = (
  jobs: readonly Job[],
  reports: readonly JobReport[],
  skips: Skips,
  projects: readonly Project[] = PROJECTS
): string[] => {
  const problems: string[] = []
  const found = new Map<string, UnitReport>()
  for (const { units } of reports) {
    for (const unit of units) {
      if (found.has(key(unit))) problems.push(`${key(unit)} ran more than once`)
      found.set(key(unit), unit)
    }
  }
  const byProject = new Map(projects.map((project) => [project.name, project]))
  const executedByFile = new Map<string, Set<string>>()
  for (const { file, names } of reports
    .flatMap(({ units }) => units)
    .flatMap(({ files }) => files)) {
    const owned = executedByFile.get(file) ?? new Set<string>()
    for (const [name, runs] of Object.entries(names)) if (runs > 0) owned.add(name)
    executedByFile.set(file, owned)
  }
  const seen = new Map<string, Set<string>>()
  const skipped = new Map<string, Set<string>>()
  for (const planned of jobs.flatMap(({ units }) => units)) {
    const project = byProject.get(planned.project)
    const report = found.get(key(planned))
    found.delete(key(planned))
    if (report) {
      // Skips are judged together below, because a sliced file may skip a test in one part when
      // another part runs it.
      problems.push(...unitProblems(planned, report, skips, true))
      for (const { file, names, skipped: namesSkipped } of report?.files ?? []) {
        const skippedKnown = skipped.get(file) ?? new Set<string>()
        for (const name of namesSkipped) skippedKnown.add(name)
        skipped.set(file, skippedKnown)
        if (!project || project.division.kind !== "shards") continue
        for (const [name, runs] of Object.entries(names)) {
          if (runs === 0) continue
          const seenKey = `${file}\0${name}`
          const where = seen.get(seenKey) ?? new Set<string>()
          where.add(`${planned.project} ${planned.part}`)
          seen.set(seenKey, where)
        }
      }
    } else {
      problems.push(`${key(planned)} did not run`)
    }
  }
  for (const [seenKey, where] of seen) {
    if (where.size > 1) {
      const [file = "", name = ""] = seenKey.split("\0")
      problems.push(`${file} ran "${name}" more than once across parts: ${[...where].join(", ")}`)
    }
  }
  for (const [file, names] of skipped) {
    const executed = executedByFile.get(file) ?? new Set<string>()
    for (const name of names) {
      const declared = skips.get(file)?.has(name) ?? false
      // A sliced file may skip a test in a part when another part executes it.
      const inOtherPart = executed.has(name) && name !== "" && !declared
      if (declared) continue
      if (byProject.get(fileProject(file, jobs))?.division.kind === "slices" && inOtherPart)
        continue
      problems.push(`${file} skipped "${name}"`)
    }
  }
  problems.push(...[...found.keys()].map((name) => `${name} is not in the plan`))
  for (const [file, names] of skips) {
    // A report that never arrived was already reported: do not list its skips as over too.
    if (!skipped.has(file)) continue
    for (const name of names) {
      if (!skipped.get(file)?.has(name)) {
        problems.push(`${file} no longer skips "${name}": remove it from ${EXCEPTIONS_FILE}`)
      }
    }
  }
  return problems
}

const fileProject = (file: string, jobs: readonly Job[]): string =>
  jobs.flatMap(({ units }) => units).find(({ files }) => files.includes(file))?.project ?? ""

export type Counts = Record<string, number>
export type Inventory = {
  version: 1 | 2
  tests: Record<string, Counts>
  skipped: Record<string, Counts>
}

// The first inventory (version 1) had only the executed tests. It still reads, without the identity
// of the skipped ones.
export const normalizeInventory = (raw: unknown): Inventory => {
  const value = raw as Partial<Inventory> & Record<string, unknown>
  if (value && value.version === 2 && value.tests && value.skipped) {
    return value as Inventory
  }
  return {
    version: 1,
    tests: (raw ?? {}) as Record<string, Counts>,
    skipped: {},
  }
}

const mergeCount = (
  target: Record<string, Counts>,
  file: string,
  name: string,
  count: number,
  sliced: boolean
): void => {
  const known = (target[file] ??= {})
  const before = known[name] ?? 0
  known[name] = sliced ? Math.max(before, count) : before + count
}

// How many times each test ran, and which declared rendered tests were skipped in the whole CI. The
// parts of a sliced file repeat their fixed tests, so the largest count stands for all of them,
// whatever the number of parts. A skipped test is never in `tests`: it does not count as executed.
export const takeInventory = (reports: readonly JobReport[]): Inventory => {
  const inventory: Inventory = { version: 2, tests: {}, skipped: {} }
  for (const { project, files } of reports.flatMap(({ units }) => units)) {
    const sliced = PROJECTS.find(({ name }) => name === project)?.division.kind === "slices"
    for (const { file, names, skipped: namesSkipped } of files) {
      for (const [name, count] of Object.entries(names)) {
        mergeCount(inventory.tests, file, name, count, sliced)
      }
      const counts = new Map<string, number>()
      for (const name of namesSkipped) counts.set(name, (counts.get(name) ?? 0) + 1)
      for (const [name, count] of counts) {
        mergeCount(inventory.skipped, file, name, count, sliced)
      }
    }
  }
  return inventory
}

const occurrences = (inventory: Inventory, field: "tests" | "skipped"): Map<string, number> => {
  const total = new Map<string, number>()
  for (const tests of Object.values(inventory[field])) {
    for (const [name, runs] of Object.entries(tests)) {
      total.set(name, (total.get(name) ?? 0) + runs)
    }
  }
  return total
}

// Tests of the base that no longer run. A test that only moved still runs. A declared skip never
// counts as an approved removal: one executed test that becomes skipped is gone, and a skipped test
// that disappears is gone too. Only an explicit `removals` entry allows it.
export const removedTests = (
  base: Inventory,
  current: Inventory,
  exceptions: Exceptions
): { file: string; test: string }[] => {
  const removedOnPurpose = ({ file, test }: { file: string; test: string }) =>
    exceptions.removals.some((item) => item.file === file && (item.test ?? test) === test)
  const count = (inventory: Inventory, file: string, test: string) =>
    inventory.tests[file]?.[test] ?? 0
  const moved = new Map<string, number>()
  for (const [file, tests] of Object.entries(current.tests)) {
    for (const [test, runs] of Object.entries(tests)) {
      const added = runs - count(base, file, test)
      if (added > 0) moved.set(test, (moved.get(test) ?? 0) + added)
    }
  }
  const removed: { file: string; test: string }[] = []
  for (const [file, tests] of Object.entries(base.tests)) {
    for (const [test, runs] of Object.entries(tests)) {
      const missing = runs - count(current, file, test)
      if (missing <= 0) continue
      const elsewhere = moved.get(test) ?? 0
      moved.set(test, elsewhere - missing)
      if (elsewhere < missing && !removedOnPurpose({ file, test })) removed.push({ file, test })
    }
  }
  if (base.version >= 2) {
    const present = occurrences(current, "tests")
    for (const [name, runs] of occurrences(current, "skipped")) {
      present.set(name, (present.get(name) ?? 0) + runs)
    }
    for (const [file, tests] of Object.entries(base.skipped)) {
      for (const [test, runs] of Object.entries(tests)) {
        const now = present.get(test) ?? 0
        const missing = runs - now
        if (now > 0) {
          // One occurrence stands for the skipped case that still exists somewhere.
          present.set(test, now - Math.min(now, runs))
        }
        if (missing > 0 && !removedOnPurpose({ file, test })) removed.push({ file, test })
      }
    }
  }
  return removed
}

// A skipped test that the base did not skip. Declaring it in the exceptions does not make it old.
export const newSkipped = (
  base: Inventory,
  current: Inventory
): { file: string; test: string }[] => {
  if (base.version < 2) return []
  const found: { file: string; test: string }[] = []
  for (const [file, tests] of Object.entries(current.skipped)) {
    for (const [test, runs] of Object.entries(tests)) {
      const before = base.skipped[file]?.[test] ?? 0
      if (runs > before) found.push({ file, test })
    }
  }
  return found
}

export const minutes = (durationMs: number): string => {
  const seconds = Math.round(durationMs / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

const sum = (files: readonly FileReport[], field: "tests" | "failed" | "skipped"): number =>
  files.reduce(
    (total, { [field]: value }) => total + (Array.isArray(value) ? value.length : value),
    0
  )

const HEAVY = new Set(PROJECTS.filter(({ needs }) => needs.docker).map(({ name }) => name))

export const localCommand = ({ project, part }: UnitReport, file: string): string => {
  const { needs, division } = PROJECTS.find(({ name }) => name === project) ?? {}
  const env = [
    ...(HEAVY.has(project) ? ["PORTFOLIO_DOCKER_CONTEXT=<context>"] : []),
    ...(needs?.postgres ? ["TEST_DATABASE_URL=<url>"] : []),
    ...(needs?.browsers ? ["PORTFOLIO_RELEASE_IMAGE_STATE=<file>"] : []),
  ]
  const partOption = division && division.kind !== "shards" ? [`--part ${part}`] : []
  // The browser suite always runs whole, over the images of the same job.
  const target = needs?.browsers ? "test:e2e" : `test ${[...partOption, file].join(" ")}`
  return [...env, "pnpm", target].join(" ")
}

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll(/\s+/g, " ").trim()

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g")

export const renderReport = (
  reports: readonly JobReport[],
  problems: readonly string[] = []
): string => {
  const units = reports.flatMap(({ job, units }) => units.map((unit) => ({ job, unit })))
  const rows = units.map(({ job, unit }) => {
    const { project, part, exitCode, files, durationMs } = unit
    const failed = sum(files, "failed")
    const mark = failed > 0 || exitCode !== 0 ? "❌" : "✅"
    return `| ${mark} ${project} | ${part} | ${job} | ${files.length} | ${sum(files, "tests")} | ${failed} | ${sum(files, "skipped")} | ${minutes(durationMs)} |`
  })
  const all = units.flatMap(({ unit }) => unit.files)
  const lines = [
    "| Project | Part | Job | Files | Tests | Failures | Skipped | Time |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |",
    ...rows,
    ...(rows.length > 1
      ? [
          `| **Total** | | | ${all.length} | ${sum(all, "tests")} | ${sum(all, "failed")} | ${sum(all, "skipped")} | |`,
        ]
      : []),
  ]
  const failures = units.flatMap(({ unit }) =>
    unit.files
      .filter(({ failures }) => failures.length > 0)
      .flatMap((file) => [
        "",
        `### ❌ ${file.file} (${unit.project} ${unit.part})`,
        "",
        `Repeat: \`${localCommand(unit, file.file)}\``,
        "",
        ...file.failures.flatMap(({ name, message }) => [
          `- **${cell(name)}**`,
          "",
          "  ```text",
          ...message
            .replaceAll(ANSI, "")
            .replaceAll("```", "~~~")
            .split("\n")
            .slice(0, 12)
            .map((line) => `  ${line}`),
          "  ```",
        ]),
      ])
  )
  const slowest = [...units.flatMap(({ unit }) => unit.files)]
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 10)
    .map(({ file, durationMs }) => `| ${file} | ${minutes(durationMs)} |`)
  return [
    ...lines,
    ...(problems.length > 0
      ? ["", "### Problems", "", ...problems.map((item) => `- ${item}`)]
      : []),
    ...failures,
    "",
    "<details><summary>Slowest files</summary>",
    "",
    "| File | Time |",
    "| --- | ---: |",
    ...slowest,
    "",
    "</details>",
    "",
  ].join("\n")
}
