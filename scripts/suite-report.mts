// What ran in each job of the CI: reads the output of the runners, checks it against the plan and
// writes the tables for reviewers.
import { relative } from "node:path"

import { type Job, PROJECTS, ROOT, type Unit } from "./suite-projects.mts"
import type { NodeResult } from "./suite-reporter.mts"

export type Failure = { name: string; message: string }

export type FileReport = {
  file: string
  tests: number
  failed: number
  skipped: number
  durationMs: number
  failures: Failure[]
}

export type UnitReport = {
  project: string
  part: string
  exitCode: number
  durationMs: number
  files: FileReport[]
}

export type JobReport = { job: string; units: UnitReport[] }

const MESSAGE_LIMIT = 1_500

class Collector {
  private readonly files = new Map<string, FileReport>()

  file(path: string): FileReport {
    const file = path.startsWith("/") ? relative(ROOT, path) : path
    const known = this.files.get(file)
    if (known) return known
    const report = { file, tests: 0, failed: 0, skipped: 0, durationMs: 0, failures: [] }
    this.files.set(file, report)
    return report
  }

  test(path: string, status: string, failure: Failure): void {
    const report = this.file(path)
    report.tests += 1
    if (status === "skipped") report.skipped += 1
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
const byEntry = (lines: string): Map<string, NodeResult[]> => {
  const entries = new Map<string, NodeResult[]>()
  let open: NodeResult[] = []
  for (const line of lines.split("\n").filter(Boolean)) {
    const result = JSON.parse(line) as NodeResult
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

const allowsSkips = (project: string): boolean =>
  PROJECTS.find(({ name }) => name === project)?.allowsSkips ?? false

// What makes a unit fail even when the runner says that all is well.
export const unitProblems = (planned: Unit, report: UnitReport): string[] => {
  const problems: string[] = []
  const label = `${planned.project} ${planned.part}`
  const ran = new Map(report.files.map((file) => [file.file, file]))
  for (const file of planned.files) {
    const own = ran.get(file)
    if (!own || (own.tests === 0 && own.failed === 0))
      problems.push(`${label}: ${file} did not run`)
    else if (own.skipped > 0 && !allowsSkips(planned.project)) {
      problems.push(`${label}: ${file} skipped ${own.skipped} tests`)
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
export const planProblems = (jobs: readonly Job[], reports: readonly JobReport[]): string[] => {
  const problems: string[] = []
  const found = new Map<string, UnitReport>()
  for (const { units } of reports) {
    for (const unit of units) {
      if (found.has(key(unit))) problems.push(`${key(unit)} ran more than once`)
      found.set(key(unit), unit)
    }
  }
  for (const planned of jobs.flatMap(({ units }) => units)) {
    const report = found.get(key(planned))
    found.delete(key(planned))
    problems.push(...(report ? unitProblems(planned, report) : [`${key(planned)} did not run`]))
  }
  return [...problems, ...[...found.keys()].map((name) => `${name} is not in the plan`)]
}

export const minutes = (durationMs: number): string => {
  const seconds = Math.round(durationMs / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

const sum = (files: readonly FileReport[], field: "tests" | "failed" | "skipped"): number =>
  files.reduce((total, file) => total + file[field], 0)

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
