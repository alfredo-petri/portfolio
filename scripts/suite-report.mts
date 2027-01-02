// What ran in each job of the CI: reads the output of the runners, checks it against the plan,
// builds the inventory with structured identities and provenance, and writes the tables for reviewers.
import { statSync } from "node:fs"
import { join, relative } from "node:path"

import { knownProject, knownSource, parseReportJson } from "./suite-playwright-privacy.mts"
import {
  PLAYWRIGHT_MODES,
  ALLOWED_BROWSERS,
  ALLOWED_DATABASES,
  CONTEXT_ENVIRONMENT_ALLOWLIST,
  type BrowserName,
  type ContextRule,
  type DatabaseName,
  type Exceptions,
  EXCEPTIONS_FILE,
  type ExecutionContext,
  type ExclusiveRule,
  type Job,
  type OutcomeStatus,
  type Project,
  PROJECTS,
  type RemovalDeclaration,
  ROOT,
  type SkipDeclaration,
  type TestIdentity,
  type Unit,
} from "./suite-projects.mts"
import type { NodeResult } from "./suite-reporter.mts"

export const INVENTORY_ARTIFACT = "test-inventory"
export const PRODUCT_CI_WORKFLOW = ".github/workflows/ci.yml"
export const INVENTORY_VERSION = 1

export type Failure = { name: string; message: string }

export type Outcome = TestIdentity & {
  context: ExecutionContext
  status: OutcomeStatus
}

export type FileReport = {
  file: string
  durationMs: number
  outcomes: Outcome[]
  failures: Failure[]
}

export type UnitReport = {
  project: string
  part: string
  exitCode: number
  durationMs: number
  context: ExecutionContext
  files: FileReport[]
  // Runner-resolved evidence per file and invocation (Vitest worker project/environment and
  // Playwright resolved browser per project and mode).
  evidence?: UnitEvidence
}

export type JobReport = { job: string; units: UnitReport[] }

export type VitestEvidence = { setup: unknown[]; reporter: unknown[]; cases: unknown[] }
export type PlaywrightOccurrenceEvidence = {
  file: string
  groups: string[]
  title: string
  project: string
  browser: BrowserName
}
export type PlaywrightEvidenceDocument = { mode: string; evidence: unknown }
export type UnitEvidence = {
  vitest?: VitestEvidence
  playwright?: { documents: PlaywrightEvidenceDocument[] }
}
export { PLAYWRIGHT_MODES }
export const PLAYWRIGHT_EFFECTIVE_BROWSER_ANNOTATION = "portfolio.e2e.effective-browser"

const MESSAGE_LIMIT = 1_500

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export const environmentPairs = (
  env: Readonly<Record<string, string>> | readonly (readonly [string, string])[]
): [string, string][] => {
  const entries = Array.isArray(env)
    ? env.map(([key, value]) => [key, value] as [string, string])
    : Object.entries(env as Record<string, string>)
  return entries
    .filter(
      (entry): entry is [string, string] =>
        typeof entry[0] === "string" && typeof entry[1] === "string"
    )
    .sort(([a], [b]) => compareStrings(a, b))
}

export const makeContext = (
  runner: ExecutionContext["runner"],
  environment: ExecutionContext["environment"] = [],
  extras: Omit<ExecutionContext, "runner" | "environment"> = {}
): ExecutionContext => ({
  runner,
  environment: environmentPairs(environment),
  ...(extras.variant !== undefined ? { variant: extras.variant } : {}),
  ...(extras.mode !== undefined ? { mode: extras.mode } : {}),
  ...(extras.project !== undefined ? { project: extras.project } : {}),
  ...(extras.slice !== undefined ? { slice: extras.slice } : {}),
  ...(extras.browser !== undefined ? { browser: extras.browser } : {}),
  ...(extras.database !== undefined ? { database: extras.database } : {}),
  ...(extras.vitestProject !== undefined ? { vitestProject: extras.vitestProject } : {}),
  ...(extras.workerEnvironment !== undefined
    ? { workerEnvironment: extras.workerEnvironment }
    : {}),
})

// Only the stable allowlist is ever part of the context. ASTRO_TELEMETRY_DISABLED is delivered by
// the runner even locally (value 1 unless the environment overrides it); unit-specific variables
// are taken from unit.env, never from an inherited shell value.
export const contextEnvironment = (
  unitEnv: Readonly<Record<string, string>>,
  ambient: NodeJS.ProcessEnv = process.env
): [string, string][] => {
  const pairs: [string, string][] = [
    [
      "ASTRO_TELEMETRY_DISABLED",
      unitEnv.ASTRO_TELEMETRY_DISABLED ?? ambient.ASTRO_TELEMETRY_DISABLED ?? "1",
    ],
  ]
  for (const key of [
    "PORTFOLIO_MACHINE",
    "PORTFOLIO_NGINX_IMAGE",
    "PORTFOLIO_RUNBOOK_MUTANTS",
  ] as const) {
    const value = unitEnv[key]
    if (typeof value === "string") pairs.push([key, value])
  }
  return environmentPairs(pairs)
}

export const unitContext = (
  project: Project,
  unit: Unit,
  ambient: NodeJS.ProcessEnv = process.env
): ExecutionContext =>
  makeContext(project.runner, contextEnvironment(unit.env, ambient), {
    ...(project.division.kind === "variants" ? { variant: unit.part } : {}),
    ...(project.division.kind === "slices" ? { slice: unit.part } : {}),
    ...(project.needs.postgres ? { database: "postgres" as const } : {}),
    ...(project.runner === "vitest" ? { vitestProject: project.name } : {}),
  })

export const contextTuple = (context: ExecutionContext): unknown[] => [
  context.runner,
  context.variant ?? null,
  environmentPairs(context.environment ?? []),
  context.mode ?? null,
  context.project ?? null,
  context.slice ?? null,
  context.browser ?? null,
  context.database ?? null,
  context.vitestProject ?? null,
  context.workerEnvironment ?? null,
]

export const contextKey = (context: ExecutionContext): string =>
  JSON.stringify(contextTuple(context))

export const identityKey = (identity: TestIdentity, context: ExecutionContext): string =>
  JSON.stringify([identity.file, identity.groups, identity.title, contextTuple(context)])

const outcomeKey = (outcome: Outcome): string =>
  JSON.stringify([
    outcome.file,
    outcome.groups,
    outcome.title,
    contextTuple(outcome.context),
    outcome.status,
  ])

export const displayIdentity = (identity: {
  file?: string
  groups: readonly string[]
  title: string
}): string => [...identity.groups, identity.title].join(" > ")

// How a problem names a test of Playwright, or nothing for the other runners. Its titles come from a
// run over the pages and stay in the inventory; here there are only names of this repository, and
// the diagnosis of the run says the line of each test.
export const playwrightPlace = ({
  file,
  context,
}: {
  file: string
  context: ExecutionContext
}): string | undefined => {
  if (context.runner !== "playwright") {
    return /^apps\/web\/e2e(?:-content)?\//.test(file) ? knownSource(file) : undefined
  }
  const mode = PLAYWRIGHT_MODES.find((item) => item === context.mode) ?? "unknown"
  const project = knownProject(context.project) === context.project ? context.project : "unknown"
  const browser = ALLOWED_BROWSERS.find((item) => item === context.browser) ?? "unknown"
  return `${knownSource(file)} (mode ${mode}, project ${project}, browser ${browser})`
}

const contextExtrasDefault = (context: ExecutionContext): boolean =>
  context.variant === undefined &&
  context.mode === undefined &&
  context.project === undefined &&
  context.slice === undefined &&
  context.browser === undefined &&
  context.database === undefined &&
  context.vitestProject === undefined &&
  context.workerEnvironment === undefined &&
  environmentPairs(context.environment ?? []).length === 0

// A skip/removal declaration with no context matches only the plain context (no variant, mode,
// project, slice, browser, database worker dimensions or extra environment). A declaration with
// context matches every dimension exactly; omitted optional dimensions must be absent as well.
export const contextMatches = (
  rule: ContextRule | undefined,
  context: ExecutionContext
): boolean => {
  if (rule === undefined) return contextExtrasDefault(context)
  if (rule.runner !== undefined && rule.runner !== context.runner) return false
  if (rule.variant !== context.variant) return false
  if (rule.mode !== context.mode) return false
  if (rule.project !== context.project) return false
  if (rule.slice !== context.slice) return false
  if (rule.browser !== context.browser) return false
  if (rule.database !== context.database) return false
  if (rule.vitestProject !== context.vitestProject) return false
  if (rule.workerEnvironment !== context.workerEnvironment) return false
  if (rule.environment !== undefined) {
    return (
      JSON.stringify(environmentPairs(rule.environment)) ===
      JSON.stringify(environmentPairs(context.environment ?? []))
    )
  }
  return environmentPairs(context.environment ?? []).length === 0
}

const matchesIdentity = (
  declaration: { file: string; groups: readonly string[]; title: string; context?: ContextRule },
  identity: TestIdentity,
  context: ExecutionContext
): boolean =>
  declaration.file === identity.file &&
  declaration.groups.length === identity.groups.length &&
  declaration.groups.every((group, index) => group === identity.groups[index]) &&
  declaration.title === identity.title &&
  contextMatches(declaration.context, context)

export const exclusiveSkip = (project: Project | undefined, outcome: Outcome): boolean => {
  if (!project || project.division.kind !== "slices") return false
  if (outcome.status !== "skipped" && outcome.status !== "todo") return false
  if (outcome.context.slice === undefined) return false
  return (project.exclusive ?? []).some(
    (rule) =>
      (rule.file === undefined || rule.file === outcome.file) &&
      rule.groups.length === outcome.groups.length &&
      rule.groups.every((group, index) => group === outcome.groups[index]) &&
      rule.title === outcome.title &&
      !rule.parts.includes(outcome.context.slice ?? "")
  )
}

class Collector {
  private readonly files = new Map<string, FileReport>()

  file(path: string): FileReport {
    const file = path.startsWith("/") ? relative(ROOT, path) : path
    const known = this.files.get(file)
    if (known) return known
    const report: FileReport = { file, durationMs: 0, outcomes: [], failures: [] }
    this.files.set(file, report)
    return report
  }

  outcome(
    path: string,
    identity: TestIdentity,
    context: ExecutionContext,
    status: OutcomeStatus,
    failure?: string
  ): void {
    const report = this.file(path)
    report.outcomes.push({
      ...identity,
      context: makeContext(context.runner, context.environment ?? [], context),
      status,
    })
    if (status === "failed") {
      report.failures.push({
        name: displayIdentity(identity),
        message: (failure ?? "").slice(0, MESSAGE_LIMIT),
      })
    }
  }

  hookFailure(path: string, name: string, message: string): void {
    this.file(path).failures.push({ name, message: message.slice(0, MESSAGE_LIMIT) })
  }

  reports(): FileReport[] {
    return [...this.files.values()].sort((a, b) => compareStrings(a.file, b.file))
  }
}

const failedOutcomes = (report: FileReport): number =>
  report.outcomes.filter(({ status }) => status === "failed").length

const totalFailed = (report: FileReport): number =>
  failedOutcomes(report) + Math.max(0, report.failures.length - failedOutcomes(report))

// Node writes the files one after the other, even when they run together, and closes each one with
// its own total or with its own failure. A test defined by a helper carries the helper's path.
const byEntry = (lines: string): Map<string, NodeResult[]> => {
  const entries = new Map<string, NodeResult[]>()
  let open: NodeResult[] = []
  for (const line of lines.split("\n").filter(Boolean)) {
    const result = JSON.parse(line) as NodeResult
    open.push(result)
    // Only the explicit summary marker closes a file. A test titled with the file's literal path
    // is still an ordinary test and must not be mistaken for that marker.
    if (result.kind === "file") {
      entries.set(result.file, [...(entries.get(result.file) ?? []), ...open])
      open = []
    }
  }
  for (const result of open) entries.set(result.file, [...(entries.get(result.file) ?? []), result])
  return entries
}

const parentGroups = (events: NodeResult[], index: number): string[] => {
  const groups: string[] = []
  let current = index
  for (;;) {
    const nesting = events[current]?.nesting ?? 0
    let parent: number | undefined
    for (let next = current + 1; next < events.length; next += 1) {
      if ((events[next]?.nesting ?? 0) < nesting) {
        parent = next
        break
      }
    }
    if (parent === undefined) return groups
    const ancestor = events[parent]
    if (ancestor?.kind === "suite" || ancestor?.kind === "test") {
      groups.unshift(ancestor.name)
    }
    current = parent
  }
}

const WORKER_ENVIRONMENT = /^[a-z][a-z0-9-]{0,63}$/

const evidenceFile = (raw: unknown): string | undefined => {
  if (typeof raw !== "string" || raw.length === 0) return undefined
  const file = raw.startsWith("/") ? relative(ROOT, raw) : raw
  if (file.length === 0 || file.startsWith("..") || file.startsWith("/")) return undefined
  return file
}

type VitestFileEvidence = { project: string; environment: string }

const vitestEntries = (
  input: unknown,
  kind: "setup" | "reporter"
): { valid: Map<string, VitestFileEvidence[]>; problems: string[] } => {
  const valid = new Map<string, VitestFileEvidence[]>()
  const problems: string[] = []
  if (!Array.isArray(input)) {
    problems.push(`${kind} evidence is not an array`)
    return { valid, problems }
  }
  for (const [index, raw] of input.entries()) {
    if (!isObject(raw)) {
      problems.push(`${kind} evidence ${index} is malformed`)
      continue
    }
    if (kind === "setup") {
      if (
        Object.keys(raw).length !== 2 ||
        typeof raw.testPath !== "string" ||
        typeof raw.environment !== "string" ||
        !WORKER_ENVIRONMENT.test(raw.environment)
      ) {
        problems.push(`${kind} evidence ${index} is malformed or has an invalid environment`)
        continue
      }
      const file = evidenceFile(raw.testPath)
      if (file === undefined) {
        problems.push(`${kind} evidence ${index} has an invalid test path`)
        continue
      }
      valid.set(file, [...(valid.get(file) ?? []), { project: "", environment: raw.environment }])
    } else {
      if (
        Object.keys(raw).length !== 2 ||
        typeof raw.moduleId !== "string" ||
        typeof raw.project !== "string" ||
        raw.project.length === 0
      ) {
        problems.push(`${kind} evidence ${index} is malformed`)
        continue
      }
      const file = evidenceFile(raw.moduleId)
      if (file === undefined) {
        problems.push(`${kind} evidence ${index} has an invalid module path`)
        continue
      }
      valid.set(file, [...(valid.get(file) ?? []), { project: raw.project, environment: "" }])
    }
  }
  return { valid, problems }
}

const vitestFileContexts = (
  evidence: VitestEvidence | undefined
): Map<string, VitestFileEvidence> => {
  const result = new Map<string, VitestFileEvidence>()
  if (!evidence) return result
  const setup = vitestEntries(evidence.setup, "setup")
  const reporter = vitestEntries(evidence.reporter, "reporter")
  if (setup.problems.length > 0 || reporter.problems.length > 0) return result
  for (const [file, entries] of setup.valid) {
    const projects = reporter.valid.get(file) ?? []
    const firstSetup = entries[0]
    const firstProject = projects[0]
    if (
      entries.length === 1 &&
      projects.length === 1 &&
      firstSetup !== undefined &&
      firstProject !== undefined
    ) {
      result.set(file, {
        project: firstProject.project,
        environment: firstSetup.environment,
      })
    }
  }
  return result
}

type VitestCaseEvidence = {
  file: string
  project: string
  groups: string[]
  title: string
  fails: boolean
  attempts: number
  retry: number
  repeats: number
  repeatCount: number
}

const parseVitestCases = (input: unknown): { valid: VitestCaseEvidence[]; problems: string[] } => {
  const valid: VitestCaseEvidence[] = []
  const problems: string[] = []
  if (!Array.isArray(input)) {
    problems.push("Vitest test-case evidence is not an array")
    return { valid, problems }
  }
  for (const [index, raw] of input.entries()) {
    if (
      !isObject(raw) ||
      !exactKeys(raw, [
        "moduleId",
        "project",
        "groups",
        "title",
        "fails",
        "attempts",
        "retry",
        "repeats",
        "repeatCount",
      ]) ||
      typeof raw.moduleId !== "string" ||
      typeof raw.project !== "string" ||
      raw.project.length === 0 ||
      !Array.isArray(raw.groups) ||
      raw.groups.some((group) => typeof group !== "string") ||
      typeof raw.title !== "string" ||
      typeof raw.fails !== "boolean" ||
      typeof raw.attempts !== "number" ||
      !Number.isSafeInteger(raw.attempts) ||
      raw.attempts < 0 ||
      typeof raw.retry !== "number" ||
      !Number.isSafeInteger(raw.retry) ||
      raw.retry < 0 ||
      typeof raw.repeats !== "number" ||
      !Number.isSafeInteger(raw.repeats) ||
      raw.repeats < 0 ||
      typeof raw.repeatCount !== "number" ||
      !Number.isSafeInteger(raw.repeatCount) ||
      raw.repeatCount < 0
    ) {
      problems.push(`Vitest test-case evidence ${index} is malformed`)
      continue
    }
    const file = evidenceFile(raw.moduleId)
    if (file === undefined) {
      problems.push(`Vitest test-case evidence ${index} has an invalid module path`)
      continue
    }
    valid.push({
      file,
      project: raw.project,
      groups: [...(raw.groups as string[])],
      title: raw.title,
      fails: raw.fails,
      attempts: raw.attempts,
      retry: raw.retry,
      repeats: raw.repeats,
      repeatCount: raw.repeatCount,
    })
  }
  return { valid, problems }
}

const vitestCaseKey = (item: { file: string; groups: readonly string[]; title: string }): string =>
  JSON.stringify([item.file, item.groups, item.title])

// Every assertion recorded by the JSON reporter needs exactly one worker-side case entry with the
// same structured identity, fails=false, retry=0, repeats=0, repeatCount=0 and a raw execution
// matching the JSON multiset: executed tests need one attempt and skipped/todo need zero. The
// matching is by multiplicity, so duplicate titles do not depend on assertion or evidence order.
// An expected failure, a retried test or a repeated execution is never a raw pass.
const vitestCaseProblems = (
  expected: readonly {
    file: string
    groups: readonly string[]
    title: string
    status: OutcomeStatus
  }[],
  cases: readonly VitestCaseEvidence[],
  expectedProject?: string
): string[] => {
  const problems: string[] = []
  const labels = new Map<string, { file: string; groups: readonly string[]; title: string }>()
  const expectedCounts = new Map<string, number>()
  const expectedExecuted = new Map<string, number>()
  const expectedNonExecuted = new Map<string, number>()
  for (const item of expected) {
    const key = vitestCaseKey(item)
    labels.set(key, item)
    expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1)
    const executed = item.status === "passed" || item.status === "failed"
    const target = executed ? expectedExecuted : expectedNonExecuted
    target.set(key, (target.get(key) ?? 0) + 1)
  }
  const caseCounts = new Map<string, number>()
  const caseExecuted = new Map<string, number>()
  const caseNonExecuted = new Map<string, number>()
  for (const item of cases) {
    const key = vitestCaseKey(item)
    labels.set(key, item)
    caseCounts.set(key, (caseCounts.get(key) ?? 0) + 1)
    const where = `${item.file} ${displayIdentity(item)}`
    if (item.attempts === 0) caseNonExecuted.set(key, (caseNonExecuted.get(key) ?? 0) + 1)
    else caseExecuted.set(key, (caseExecuted.get(key) ?? 0) + 1)
    if (expectedProject !== undefined && item.project !== expectedProject) {
      problems.push(
        `Vitest test-case evidence project divergence for ${where}: ran in ${item.project}, expected ${expectedProject}`
      )
    }
    if (item.fails) {
      problems.push(`Vitest expected failure (fails) is not a raw pass for ${where}`)
    }
    if (item.retry > 0) {
      problems.push(`Vitest retry is not authorized for ${where}: configured retry ${item.retry}`)
    }
    if (item.attempts > 1) {
      problems.push(`Vitest retry is not authorized for ${where}: ran ${item.attempts} attempts`)
    }
    if (item.repeats > 0) {
      problems.push(
        `Vitest repeats is not authorized for ${where}: configured repeats ${item.repeats}`
      )
    }
    if (item.repeatCount > 0) {
      problems.push(
        `Vitest repeats is not authorized for ${where}: ran ${item.repeatCount} repeats`
      )
    }
  }
  for (const key of new Set([...expectedCounts.keys(), ...caseCounts.keys()])) {
    const wanted = expectedCounts.get(key) ?? 0
    const actual = caseCounts.get(key) ?? 0
    const label = labels.get(key)
    const where = label ? `${label.file} ${displayIdentity(label)}` : key
    if (actual > wanted) {
      problems.push(`duplicate or unexpected Vitest test-case evidence for ${where}`)
    } else if (actual < wanted) {
      problems.push(`missing Vitest test-case evidence for ${where}`)
    }
    const wantedExecuted = expectedExecuted.get(key) ?? 0
    const wantedNonExecuted = expectedNonExecuted.get(key) ?? 0
    const actualExecuted = caseExecuted.get(key) ?? 0
    const actualNonExecuted = caseNonExecuted.get(key) ?? 0
    if (actualExecuted !== wantedExecuted || actualNonExecuted !== wantedNonExecuted) {
      problems.push(
        `invalid Vitest attempts evidence for ${where}: expected ${wantedExecuted} executed and ${wantedNonExecuted} non-executed, got ${actualExecuted} executed and ${actualNonExecuted} non-executed`
      )
    }
  }
  return problems
}

const validateVitestEvidence = (
  files: readonly string[],
  expectedProject: string,
  evidence: VitestEvidence | undefined,
  expectedCases: readonly {
    file: string
    groups: readonly string[]
    title: string
    status: OutcomeStatus
  }[]
): { problems: string[]; byFile: Map<string, VitestFileEvidence> } => {
  const problems: string[] = []
  const byFile = new Map<string, VitestFileEvidence>()
  if (!evidence) {
    return {
      problems: [`missing Vitest worker evidence for project ${expectedProject}`],
      byFile,
    }
  }
  const setup = vitestEntries(evidence.setup, "setup")
  const reporter = vitestEntries(evidence.reporter, "reporter")
  const cases = parseVitestCases(evidence.cases)
  problems.push(...setup.problems, ...reporter.problems, ...cases.problems)
  problems.push(...vitestCaseProblems(expectedCases, cases.valid, expectedProject))
  const expected = new Set(files)
  for (const [kind, parsed] of [
    ["setup", setup],
    ["reporter", reporter],
  ] as const) {
    for (const [file, entries] of parsed.valid) {
      if (!expected.has(file)) {
        problems.push(`${kind} evidence names unexpected file ${file}`)
        continue
      }
      if (entries.length > 1) {
        const values = entries.map((entry) =>
          kind === "setup" ? entry.environment : entry.project
        )
        const divergent = new Set(values).size > 1
        problems.push(
          `${divergent ? "divergent" : "duplicate"} ${kind} evidence for ${file} (${values.join(", ")})`
        )
      }
    }
  }
  for (const file of files) {
    const setupEntries = setup.valid.get(file) ?? []
    const reporterEntries = reporter.valid.get(file) ?? []
    if (setupEntries.length === 0) {
      problems.push(`missing setup worker environment evidence for ${file}`)
    }
    if (reporterEntries.length === 0) {
      problems.push(`missing reporter project evidence for ${file}`)
    }
    if (setupEntries.length !== 1 || reporterEntries.length !== 1) continue
    const setupEntry = setupEntries[0]
    const reporterEntry = reporterEntries[0]
    if (setupEntry === undefined || reporterEntry === undefined) continue
    if (reporterEntry.project !== expectedProject) {
      problems.push(
        `Vitest worker project divergence for ${file}: ran in ${reporterEntry.project}, expected ${expectedProject}`
      )
    }
    byFile.set(file, {
      project: reporterEntry.project,
      environment: setupEntry.environment,
    })
  }
  return { problems, byFile }
}

const playwrightOccurrenceKey = (occurrence: {
  file: string
  groups: readonly string[]
  title: string
  project: string
  browser: string
}): string =>
  JSON.stringify([
    occurrence.file,
    occurrence.groups,
    occurrence.title,
    occurrence.project,
    occurrence.browser,
  ])

// The problems of a Playwright report never repeat a value of it, which may be a text of a page:
// only names of the lists of this repository.
const knownMode = (modes: readonly string[], mode: string): string =>
  modes.find((item) => item === mode) ?? "unknown mode"

const validatePlaywrightEvidence = (
  evidence: readonly PlaywrightEvidenceDocument[] | undefined,
  modes: readonly string[]
): { problems: string[]; byMode: Map<string, PlaywrightOccurrenceEvidence[]> } => {
  const problems: string[] = []
  const byMode = new Map<string, PlaywrightOccurrenceEvidence[]>()
  if (!evidence || evidence.length === 0) {
    return { problems: ["missing Playwright resolved browser evidence"], byMode }
  }
  const seenModes = new Set<string>()
  for (const document of evidence) {
    if (
      !isObject(document) ||
      !exactKeys(document, ["mode", "evidence"]) ||
      typeof document.mode !== "string" ||
      document.mode.length === 0
    ) {
      problems.push("malformed Playwright evidence entry")
      continue
    }
    const mode = knownMode(modes, document.mode)
    if (seenModes.has(document.mode)) {
      problems.push(`duplicate Playwright evidence for mode ${mode}`)
    }
    seenModes.add(document.mode)
    if (!modes.includes(document.mode)) problems.push("unexpected Playwright evidence mode")
    const raw = document.evidence
    if (
      !isObject(raw) ||
      !exactKeys(raw, ["mode", "occurrences"]) ||
      raw.mode !== document.mode ||
      !Array.isArray(raw.occurrences)
    ) {
      problems.push(`malformed Playwright evidence for mode ${mode}`)
      continue
    }
    if (raw.occurrences.length === 0) {
      problems.push(`Playwright evidence for mode ${mode} has no occurrences`)
    }
    const occurrences: PlaywrightOccurrenceEvidence[] = []
    for (const rawOccurrence of raw.occurrences) {
      if (
        !isObject(rawOccurrence) ||
        !exactKeys(rawOccurrence, ["file", "groups", "title", "project", "browser"]) ||
        typeof rawOccurrence.file !== "string" ||
        rawOccurrence.file.length === 0 ||
        evidenceFile(rawOccurrence.file) !== rawOccurrence.file ||
        !Array.isArray(rawOccurrence.groups) ||
        rawOccurrence.groups.some((group) => typeof group !== "string") ||
        typeof rawOccurrence.title !== "string" ||
        typeof rawOccurrence.project !== "string" ||
        rawOccurrence.project.length === 0 ||
        typeof rawOccurrence.browser !== "string" ||
        !ALLOWED_BROWSERS.includes(rawOccurrence.browser as BrowserName)
      ) {
        problems.push(`malformed Playwright occurrence evidence in mode ${mode}`)
        continue
      }
      occurrences.push({
        file: rawOccurrence.file,
        groups: [...(rawOccurrence.groups as string[])],
        title: rawOccurrence.title,
        project: rawOccurrence.project,
        browser: rawOccurrence.browser as BrowserName,
      })
    }
    if (!byMode.has(document.mode)) byMode.set(document.mode, occurrences)
  }
  for (const mode of modes) {
    if (!seenModes.has(mode)) problems.push(`missing Playwright evidence for mode ${mode}`)
    if (!byMode.has(mode)) byMode.delete(mode)
  }
  return { problems, byMode }
}

const nodeStatus = (status: string): OutcomeStatus => {
  if (status === "passed" || status === "failed" || status === "todo") return status
  return "skipped"
}

export const parseNode = (lines: string, context: ExecutionContext): FileReport[] => {
  const collector = new Collector()
  for (const [entry, results] of byEntry(lines)) {
    const summary = results.find(({ kind }) => kind === "file")
    const report = collector.file(entry)
    const file = report.file
    report.durationMs = summary?.durationMs ?? 0
    const events = results.filter(({ kind }) => kind !== "file")
    for (const [index, event] of events.entries()) {
      const groups = parentGroups(events, index)
      const { kind, name, status, message = "" } = event
      if (kind === "suite") {
        const mapped = nodeStatus(status)
        if (mapped === "skipped" || mapped === "todo") {
          collector.outcome(file, { file, groups, title: name }, context, mapped)
        } else if (mapped === "failed") {
          collector.hookFailure(file, displayIdentity({ file, groups, title: name }), message)
        }
        continue
      }
      const mapped = nodeStatus(status)
      collector.outcome(file, { file, groups, title: name }, context, mapped, message)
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
    assertionResults: {
      fullName?: string
      ancestorTitles?: string[]
      title?: string
      status: string
      failureMessages: string[] | null
    }[]
  }[]
}

const vitestStatus = (status: string): OutcomeStatus => {
  if (status === "passed" || status === "failed" || status === "todo") return status
  return "skipped"
}

const reportedFile = (path: string): string => (path.startsWith("/") ? relative(ROOT, path) : path)

export const parseVitest = (
  json: string,
  context: ExecutionContext,
  evidence?: VitestEvidence
): FileReport[] => {
  const parsed = JSON.parse(json) as VitestJson
  const expectedCases = parsed.testResults.flatMap((result) =>
    result.assertionResults.map((assertion) => {
      const groups = Array.isArray(assertion.ancestorTitles) ? assertion.ancestorTitles : []
      const title =
        typeof assertion.title === "string" ? assertion.title : (assertion.fullName ?? "")
      return {
        file: reportedFile(result.name),
        groups: [...groups],
        title,
        status: vitestStatus(assertion.status),
      }
    })
  )
  const cases = parseVitestCases(evidence?.cases)
  const caseProblems = [
    ...cases.problems,
    ...vitestCaseProblems(expectedCases, cases.valid, context.vitestProject),
  ]
  if (caseProblems.length > 0) {
    throw new Error(`Vitest test evidence rejected: ${caseProblems.join("; ")}`)
  }
  const collector = new Collector()
  const filesEvidence = vitestFileContexts(evidence)
  for (const result of parsed.testResults) {
    const report = collector.file(result.name)
    const file = report.file
    report.durationMs += Math.max(0, result.endTime - result.startTime)
    const ownEvidence = filesEvidence.get(file)
    const outcomeContext = makeContext(context.runner, context.environment ?? [], {
      ...context,
      ...(ownEvidence !== undefined
        ? { vitestProject: ownEvidence.project, workerEnvironment: ownEvidence.environment }
        : {}),
    })
    for (const assertion of result.assertionResults) {
      const groups = Array.isArray(assertion.ancestorTitles) ? assertion.ancestorTitles : []
      const title =
        typeof assertion.title === "string" ? assertion.title : (assertion.fullName ?? "")
      collector.outcome(
        file,
        { file, groups: [...groups], title },
        outcomeContext,
        vitestStatus(assertion.status),
        (assertion.failureMessages ?? []).join("\n")
      )
    }
    if (result.status === "failed" && report.failures.length === 0) {
      collector.hookFailure(file, "(the file)", result.message)
    }
  }
  return collector.reports()
}

type PlaywrightTestJson = {
  projectName?: unknown
  status?: unknown
  expectedStatus?: unknown
  annotations?: unknown
  results?: unknown
}

export type PlaywrightDocument = { mode: string; json: string }

const playwrightProofBrowser = (annotations: unknown, where: string): BrowserName => {
  if (!Array.isArray(annotations)) {
    throw new Error(`Playwright ${where}: annotations are missing`)
  }
  const proof = annotations.filter(
    (annotation) =>
      isObject(annotation) && annotation.type === PLAYWRIGHT_EFFECTIVE_BROWSER_ANNOTATION
  )
  if (proof.length === 0) {
    throw new Error(`Playwright ${where}: missing effective browser proof`)
  }
  if (proof.length > 1) {
    throw new Error(`Playwright ${where}: duplicate effective browser proof`)
  }
  const annotation = proof[0]
  // The automatic fixture appends a runtime annotation with only type and description. A static
  // test annotation declared in the spec carries a location (and cannot run the fixture), so it
  // is never accepted as proof for a skipped test.
  if (
    !isObject(annotation) ||
    Object.keys(annotation).some((key) => key !== "type" && key !== "description")
  ) {
    throw new Error(`Playwright ${where}: invalid effective browser proof`)
  }
  const description = annotation.description
  if (typeof description !== "string" || !ALLOWED_BROWSERS.includes(description as BrowserName)) {
    throw new Error(`Playwright ${where}: invalid effective browser proof`)
  }
  return description as BrowserName
}

const playwrightApprovedStatus = (raw: PlaywrightTestJson, where: string): OutcomeStatus => {
  const results = raw.results
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error(`Playwright ${where}: missing test result`)
  }
  if (results.length !== 1) {
    throw new Error(`Playwright ${where}: retries are not authorized`)
  }
  const result = results[0]
  if (!isObject(result)) throw new Error(`Playwright ${where}: malformed test result`)
  if (result.retry !== 0) {
    throw new Error(`Playwright ${where}: retries are not authorized`)
  }
  const status = raw.status
  const expectedStatus = raw.expectedStatus
  const actualStatus = result.status
  if (expectedStatus === "failed") {
    throw new Error(`Playwright ${where}: expected failure is not a raw pass`)
  }
  if (status === "expected" && expectedStatus === "passed" && actualStatus === "passed") {
    return "passed"
  }
  if (status === "skipped" && expectedStatus === "skipped" && actualStatus === "skipped") {
    return "skipped"
  }
  if (
    status === "interrupted" ||
    expectedStatus === "interrupted" ||
    actualStatus === "interrupted"
  ) {
    throw new Error(`Playwright ${where}: interrupted result is not a raw pass`)
  }
  if (status === "timedOut" || expectedStatus === "timedOut" || actualStatus === "timedOut") {
    throw new Error(`Playwright ${where}: timed out result is not a raw pass`)
  }
  if (status === "unexpected" || actualStatus === "failed") {
    throw new Error(`Playwright ${where}: unexpected result is not a raw pass`)
  }
  throw new Error(`Playwright ${where}: unsupported or missing test result`)
}

const playwrightOccurrenceProblems = (
  mode: string,
  expected: readonly PlaywrightOccurrenceEvidence[],
  actual: readonly PlaywrightOccurrenceEvidence[]
): string[] => {
  const expectedCounts = new Map<string, number>()
  const actualCounts = new Map<string, number>()
  const labels = new Map<string, PlaywrightOccurrenceEvidence>()
  for (const item of expected) {
    const key = playwrightOccurrenceKey(item)
    labels.set(key, item)
    expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1)
  }
  for (const item of actual) {
    const key = playwrightOccurrenceKey(item)
    labels.set(key, item)
    actualCounts.set(key, (actualCounts.get(key) ?? 0) + 1)
  }
  const problems: string[] = []
  for (const key of new Set([...expectedCounts.keys(), ...actualCounts.keys()])) {
    const wanted = expectedCounts.get(key) ?? 0
    const have = actualCounts.get(key) ?? 0
    if (wanted === have) continue
    const item = labels.get(key)
    if (!item) continue
    const label = `${mode} ${knownProject(item.project)} ${knownSource(item.file)} browser ${item.browser}`
    if (have > wanted) {
      problems.push(
        `${have - wanted > 0 && wanted > 0 ? "duplicate" : "unexpected"} Playwright evidence for ${label}`
      )
    }
    if (have < wanted) {
      problems.push(`missing Playwright occurrence evidence for ${label}`)
    }
  }
  return problems
}

// A name that the system refuses, as one that is too long, is not of a file, and its error has it.
const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

const isSpecFile = (directory: string, file: string): boolean =>
  /^(?:[\w-]+\/)*[\w.-]+\.spec\.ts$/.test(file) && isFile(join(ROOT, directory, file))

// One document per mode of the release stack. The mode, browser project and effective browser are
// part of every test identity: production and preview are not the same environment, and a same-name
// project with a different browser cannot reuse the old proof.
export const parsePlaywright = (
  documents: readonly PlaywrightDocument[],
  directory: string,
  context: ExecutionContext,
  evidence?: readonly PlaywrightEvidenceDocument[],
  modes: readonly string[] = PLAYWRIGHT_MODES
): FileReport[] => {
  const collector = new Collector()
  const validatedEvidence = validatePlaywrightEvidence(evidence, modes)
  if (validatedEvidence.problems.length > 0) {
    throw new Error(`Playwright test evidence rejected: ${validatedEvidence.problems.join("; ")}`)
  }
  if (documents.length === 0) throw new Error("Playwright test JSON is missing")
  const seenJsonModes = new Set<string>()
  for (const document of documents) {
    if (
      typeof document.mode !== "string" ||
      document.mode.length === 0 ||
      !modes.includes(document.mode)
    ) {
      throw new Error("Playwright unexpected or malformed JSON mode")
    }
    if (seenJsonModes.has(document.mode)) {
      throw new Error(`Playwright duplicate JSON for mode ${document.mode}`)
    }
    seenJsonModes.add(document.mode)
  }
  for (const mode of modes) {
    if (!seenJsonModes.has(mode)) throw new Error(`Playwright missing JSON for mode ${mode}`)
  }
  const occurrencesByMode = new Map<string, PlaywrightOccurrenceEvidence[]>()
  const visit = (
    mode: string,
    suite: unknown,
    parents: string[],
    occurrences: PlaywrightOccurrenceEvidence[],
    path: string
  ): void => {
    if (
      !isObject(suite) ||
      !Array.isArray(suite.specs) ||
      (suite.suites !== undefined && !Array.isArray(suite.suites))
    ) {
      throw new Error(`Playwright ${mode}: malformed JSON suite`)
    }
    for (const spec of suite.specs) {
      const line = isObject(spec) && Number.isSafeInteger(spec.line) ? `:${String(spec.line)}` : ""
      const where = `${knownSource(path)}${line}`
      if (
        !isObject(spec) ||
        typeof spec.title !== "string" ||
        !Array.isArray(spec.tests) ||
        spec.tests.length === 0
      ) {
        throw new Error(`Playwright ${mode}: malformed JSON spec in ${where}`)
      }
      for (const testRaw of spec.tests) {
        if (!isObject(testRaw) || typeof testRaw.projectName !== "string") {
          throw new Error(`Playwright ${mode}: malformed JSON test in ${where}`)
        }
        const projectName = testRaw.projectName
        if (knownProject(projectName) !== projectName) {
          throw new Error(`Playwright ${mode}: unknown project name in ${where}`)
        }
        const test = `${mode} ${projectName} ${where}`
        const browser = playwrightProofBrowser(testRaw.annotations, test)
        const outcomeStatus = playwrightApprovedStatus(testRaw as PlaywrightTestJson, test)
        const results = testRaw.results as { duration?: unknown }[]
        const duration = Number(results[0]?.duration ?? 0)
        const occurrence: PlaywrightOccurrenceEvidence = {
          file: path,
          groups: [...parents],
          title: spec.title,
          project: projectName,
          browser,
        }
        occurrences.push(occurrence)
        const nextContext = makeContext(context.runner, context.environment ?? [], {
          ...context,
          mode,
          project: projectName,
          browser,
        })
        collector.outcome(
          path,
          { file: path, groups: [...parents], title: spec.title },
          nextContext,
          outcomeStatus
        )
        collector.file(path).durationMs += Number.isFinite(duration) ? Math.max(0, duration) : 0
      }
    }
    for (const child of (suite.suites ?? []) as unknown[]) {
      if (!isObject(child) || typeof child.title !== "string") {
        throw new Error(`Playwright ${mode}: malformed JSON child suite in ${knownSource(path)}`)
      }
      // A test defined by an imported helper keeps the file of the entry spec suite: nested
      // suites may carry the helper's file in Playwright JSON, but identity stays with the spec
      // that imported and invoked it.
      visit(mode, child, [...parents, child.title], occurrences, path)
    }
  }
  for (const { mode, json } of documents) {
    if (typeof json !== "string" || json.trim().length === 0) {
      throw new Error(`Playwright ${mode}: JSON report is empty`)
    }
    const parsed = parseReportJson(json, mode)
    if (!isObject(parsed) || !Array.isArray(parsed.suites)) {
      throw new Error(`Playwright ${mode}: malformed JSON report`)
    }
    const occurrences: PlaywrightOccurrenceEvidence[] = []
    for (const suite of parsed.suites) {
      if (!isObject(suite) || typeof suite.file !== "string" || suite.file.length === 0) {
        throw new Error(`Playwright ${mode}: malformed JSON suite`)
      }
      if (!isSpecFile(directory, suite.file)) {
        throw new Error(`Playwright ${mode}: a suite is not of a spec of its folder`)
      }
      const path = collector.file(`${directory}/${suite.file}`).file
      visit(mode, suite, [], occurrences, path)
    }
    if (occurrences.length === 0) {
      throw new Error(`Playwright ${mode}: JSON report has no test occurrences`)
    }
    occurrencesByMode.set(mode, occurrences)
  }
  for (const mode of modes) {
    const expected = occurrencesByMode.get(mode) ?? []
    const actual = validatedEvidence.byMode.get(mode) ?? []
    const problems = playwrightOccurrenceProblems(mode, expected, actual)
    if (problems.length > 0) {
      throw new Error(`Playwright test evidence rejected: ${problems.join("; ")}`)
    }
  }
  return collector.reports()
}

export type Counts = Record<string, number>
export type InventoryOutcome = Outcome & { count: number }
export type Inventory = {
  version: typeof INVENTORY_VERSION
  repository: string
  commit: string
  tree: string
  workflow: string
  counts: { files: number; executed: number; skipped: number; todo: number }
  outcomes: InventoryOutcome[]
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(value).sort()
  const expected = [...keys].sort()
  return own.length === expected.length && own.every((key, index) => key === expected[index])
}

const isSafeCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0

const parseContext = (raw: unknown, where: string): ExecutionContext => {
  if (!isObject(raw)) throw new Error(`${where}: context is not an object`)
  const allowed = [
    "runner",
    "environment",
    "variant",
    "mode",
    "project",
    "slice",
    "browser",
    "database",
    "vitestProject",
    "workerEnvironment",
  ]
  const extra = Object.keys(raw).filter((key) => !allowed.includes(key))
  if (extra.length > 0) throw new Error(`${where}: unknown context keys`)
  if (raw.runner !== "vitest" && raw.runner !== "node" && raw.runner !== "playwright") {
    throw new Error(`${where}: invalid runner`)
  }
  if (!Array.isArray(raw.environment)) throw new Error(`${where}: environment is not an array`)
  const environment: [string, string][] = []
  const names = new Set<string>()
  for (const entry of raw.environment) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      typeof entry[1] !== "string"
    ) {
      throw new Error(`${where}: malformed environment entry`)
    }
    if (!CONTEXT_ENVIRONMENT_ALLOWLIST.has(entry[0])) {
      throw new Error(`${where}: unlisted environment key`)
    }
    if (names.has(entry[0])) throw new Error(`${where}: repeated environment key ${entry[0]}`)
    names.add(entry[0])
    environment.push([entry[0], entry[1]])
  }
  for (const field of [
    "variant",
    "mode",
    "project",
    "slice",
    "vitestProject",
    "workerEnvironment",
  ] as const) {
    if (raw[field] !== undefined && (typeof raw[field] !== "string" || raw[field].length === 0)) {
      throw new Error(`${where}: ${field} is not a non-empty string`)
    }
  }
  if (
    raw.workerEnvironment !== undefined &&
    !/^[a-z][a-z0-9-]{0,63}$/.test(String(raw.workerEnvironment))
  ) {
    throw new Error(`${where}: invalid workerEnvironment`)
  }
  if (raw.browser !== undefined && !ALLOWED_BROWSERS.includes(raw.browser as BrowserName)) {
    throw new Error(`${where}: invalid browser`)
  }
  if (raw.database !== undefined && !ALLOWED_DATABASES.includes(raw.database as DatabaseName)) {
    throw new Error(`${where}: invalid database`)
  }
  return makeContext(raw.runner, environment, {
    ...(typeof raw.variant === "string" ? { variant: raw.variant } : {}),
    ...(typeof raw.mode === "string" ? { mode: raw.mode } : {}),
    ...(typeof raw.project === "string" ? { project: raw.project } : {}),
    ...(typeof raw.slice === "string" ? { slice: raw.slice } : {}),
    ...(typeof raw.browser === "string" ? { browser: raw.browser as BrowserName } : {}),
    ...(typeof raw.database === "string" ? { database: raw.database as DatabaseName } : {}),
    ...(typeof raw.vitestProject === "string" ? { vitestProject: raw.vitestProject } : {}),
    ...(typeof raw.workerEnvironment === "string"
      ? { workerEnvironment: raw.workerEnvironment }
      : {}),
  })
}

const inventoryCounts = (outcomes: readonly InventoryOutcome[]): Inventory["counts"] => {
  const files = new Set<string>()
  let executed = 0
  let skipped = 0
  let todo = 0
  for (const outcome of outcomes) {
    files.add(outcome.file)
    if (outcome.status === "passed" || outcome.status === "failed") executed += outcome.count
    else if (outcome.status === "skipped") skipped += outcome.count
    else todo += outcome.count
  }
  return { files: files.size, executed, skipped, todo }
}

export const compileInventory = (
  reports: readonly JobReport[],
  metadata: { repository: string; commit: string; tree: string },
  projects: readonly Project[] = PROJECTS
): Inventory => {
  const byProject = new Map(projects.map((project) => [project.name, project]))
  const byKey = new Map<string, InventoryOutcome>()
  for (const { project, files } of reports.flatMap(({ units }) => units)) {
    const configured = byProject.get(project)
    for (const { outcomes } of files) {
      for (const outcome of outcomes) {
        if (exclusiveSkip(configured, outcome)) continue
        const key = outcomeKey(outcome)
        const known = byKey.get(key)
        if (known) known.count += 1
        else byKey.set(key, { ...structuredClone(outcome), count: 1 })
      }
    }
  }
  const outcomes = [...byKey.values()].sort((a, b) => compareStrings(outcomeKey(a), outcomeKey(b)))
  const inventory: Inventory = {
    version: INVENTORY_VERSION,
    repository: metadata.repository,
    commit: metadata.commit,
    tree: metadata.tree,
    workflow: PRODUCT_CI_WORKFLOW,
    counts: inventoryCounts(outcomes),
    outcomes,
  }
  return parseInventory(inventory)
}

export const parseInventory = (raw: unknown): Inventory => {
  if (!isObject(raw)) throw new Error("inventory: expected an object")
  if (
    !exactKeys(raw, ["version", "repository", "commit", "tree", "workflow", "counts", "outcomes"])
  ) {
    throw new Error("inventory: unexpected schema or keys")
  }
  if (raw.version !== INVENTORY_VERSION) {
    throw new Error("inventory: unsupported version")
  }
  if (typeof raw.repository !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(raw.repository)) {
    throw new Error("inventory: invalid repository")
  }
  if (typeof raw.commit !== "string" || !/^[0-9a-f]{40}$/.test(raw.commit)) {
    throw new Error("inventory: invalid commit")
  }
  if (typeof raw.tree !== "string" || !/^[0-9a-f]{40}$/.test(raw.tree)) {
    throw new Error("inventory: invalid tree")
  }
  if (raw.workflow !== PRODUCT_CI_WORKFLOW) {
    throw new Error("inventory: invalid workflow")
  }
  if (!isObject(raw.counts) || !exactKeys(raw.counts, ["files", "executed", "skipped", "todo"])) {
    throw new Error("inventory: invalid counts object")
  }
  for (const field of ["files", "executed", "skipped", "todo"] as const) {
    const value = raw.counts[field]
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`inventory: invalid count ${field}`)
    }
  }
  if (!Array.isArray(raw.outcomes) || raw.outcomes.length === 0) {
    throw new Error("inventory: outcomes must be a non-empty array")
  }
  const outcomes: InventoryOutcome[] = []
  const seen = new Set<string>()
  for (const [index, entry] of raw.outcomes.entries()) {
    const where = `inventory outcome ${index}`
    if (!isObject(entry)) throw new Error(`${where}: not an object`)
    if (!exactKeys(entry, ["file", "groups", "title", "context", "status", "count"])) {
      throw new Error(`${where}: unexpected schema or keys`)
    }
    if (typeof entry.file !== "string" || entry.file.length === 0) {
      throw new Error(`${where}: invalid file`)
    }
    if (!Array.isArray(entry.groups) || entry.groups.some((group) => typeof group !== "string")) {
      throw new Error(`${where}: invalid groups`)
    }
    if (typeof entry.title !== "string") throw new Error(`${where}: invalid title`)
    if (
      entry.status !== "passed" &&
      entry.status !== "failed" &&
      entry.status !== "skipped" &&
      entry.status !== "todo"
    ) {
      throw new Error(`${where}: invalid status`)
    }
    if (!isSafeCount(entry.count)) throw new Error(`${where}: invalid count`)
    const context = parseContext(entry.context, where)
    const outcome: InventoryOutcome = {
      file: entry.file,
      groups: [...(entry.groups as string[])],
      title: entry.title,
      context,
      status: entry.status,
      count: entry.count,
    }
    const key = outcomeKey(outcome)
    if (seen.has(key)) throw new Error(`${where}: duplicate outcome`)
    seen.add(key)
    outcomes.push(outcome)
  }
  const sorted = outcomes.sort((a, b) => compareStrings(outcomeKey(a), outcomeKey(b)))
  const counts = inventoryCounts(sorted)
  for (const field of ["files", "executed", "skipped", "todo"] as const) {
    if (raw.counts[field] !== counts[field]) throw new Error(`inventory: counts.${field} mismatch`)
  }
  return {
    version: INVENTORY_VERSION,
    repository: raw.repository,
    commit: raw.commit,
    tree: raw.tree,
    workflow: PRODUCT_CI_WORKFLOW,
    counts,
    outcomes: sorted,
  }
}

export type StatusCounts = { passed: number; failed: number; skipped: number; todo: number }

const emptyCounts = (): StatusCounts => ({ passed: 0, failed: 0, skipped: 0, todo: 0 })

const indexOutcomes = (
  outcomes: readonly InventoryOutcome[]
): Map<string, { identity: TestIdentity; context: ExecutionContext; counts: StatusCounts }> => {
  const index = new Map<
    string,
    { identity: TestIdentity; context: ExecutionContext; counts: StatusCounts }
  >()
  for (const outcome of outcomes) {
    const key = identityKey(outcome, outcome.context)
    let entry = index.get(key)
    if (!entry) {
      entry = {
        identity: { file: outcome.file, groups: outcome.groups, title: outcome.title },
        context: outcome.context,
        counts: emptyCounts(),
      }
      index.set(key, entry)
    }
    entry.counts[outcome.status] += outcome.count
  }
  return index
}

const canonicalRemovalContext = (context: ContextRule | undefined): unknown => {
  if (context === undefined) return null
  const normalized = {
    runner: context.runner ?? null,
    variant: context.variant ?? null,
    environment: environmentPairs(context.environment ?? []),
    mode: context.mode ?? null,
    project: context.project ?? null,
    slice: context.slice ?? null,
    browser: context.browser ?? null,
    database: context.database ?? null,
    vitestProject: context.vitestProject ?? null,
    workerEnvironment: context.workerEnvironment ?? null,
  }
  const empty =
    normalized.runner === null &&
    normalized.variant === null &&
    normalized.environment.length === 0 &&
    normalized.mode === null &&
    normalized.project === null &&
    normalized.slice === null &&
    normalized.browser === null &&
    normalized.database === null &&
    normalized.vitestProject === null &&
    normalized.workerEnvironment === null
  return empty ? null : normalized
}

// Key order, environment pair order and reason do not alter the historical/active identity.
const removalKey = (declaration: {
  file: string
  groups: readonly string[]
  title: string
  context?: ContextRule
}): string =>
  JSON.stringify([
    declaration.file,
    declaration.groups,
    declaration.title,
    canonicalRemovalContext(declaration.context),
  ])

// Declaration entries that are present in the base are old authorizations: only entries introduced by
// this change can authorize a removal. Equal entries are compared as a multiset, so a second entry
// added for a new removal is new.
export const activeRemovals = (
  current: readonly RemovalDeclaration[],
  base: readonly RemovalDeclaration[] = []
): { active: RemovalDeclaration[]; expired: RemovalDeclaration[] } => {
  const remaining = new Map<string, number>()
  for (const declaration of base) {
    const key = removalKey(declaration)
    remaining.set(key, (remaining.get(key) ?? 0) + 1)
  }
  const active: RemovalDeclaration[] = []
  const expired: RemovalDeclaration[] = []
  for (const declaration of current) {
    const key = removalKey(declaration)
    const count = remaining.get(key) ?? 0
    if (count > 0) {
      remaining.set(key, count - 1)
      expired.push(declaration)
    } else active.push(declaration)
  }
  return { active, expired }
}

export type InventoryProblem = TestIdentity & {
  context: ExecutionContext
  count: number
  kind: "removed" | "new-skip" | "expired-removal" | "unused-removal" | "ambiguous-removal"
}

export const inventoryProblems = (
  base: Inventory,
  current: Inventory,
  declarations: { removals: readonly RemovalDeclaration[] },
  baseRemovals: readonly RemovalDeclaration[] = []
): InventoryProblem[] => {
  const problems: InventoryProblem[] = []
  const baseIndex = indexOutcomes(base.outcomes)
  const currentIndex = indexOutcomes(current.outcomes)
  const keys = new Set([...baseIndex.keys(), ...currentIndex.keys()])
  // Base declarations are historical and inert: they neither authorize another removal nor
  // block maintenance, addition or reintroduction. Only the multiset difference is active.
  const { active } = activeRemovals(declarations.removals, baseRemovals)
  const activeLeft = active.map(() => 1)
  for (const key of [...keys].sort()) {
    const before = baseIndex.get(key)?.counts ?? emptyCounts()
    const after = currentIndex.get(key)?.counts ?? emptyCounts()
    const entry = baseIndex.get(key) ?? currentIndex.get(key)
    if (!entry) continue
    const identity = entry.identity
    const context = entry.context
    const baseExecuted = before.passed + before.failed
    const currentExecuted = after.passed + after.failed
    const baseNonexecuted = before.skipped + before.todo
    const currentNonexecuted = after.skipped + after.todo
    const missingExecuted = Math.max(0, baseExecuted - currentExecuted)
    const leftoverExecuted = Math.max(0, currentExecuted - baseExecuted)
    const remainingBaseNonexecuted = Math.max(0, baseNonexecuted - leftoverExecuted)
    const missingNonexecuted = Math.max(0, remainingBaseNonexecuted - currentNonexecuted)
    const missing = missingExecuted + missingNonexecuted
    if (currentNonexecuted > baseNonexecuted) {
      problems.push({
        ...identity,
        context,
        count: currentNonexecuted - baseNonexecuted,
        kind: "new-skip",
      })
    }
    if (missing > 0) {
      let authorized = 0
      let hasWhateverLeft = currentExecuted + currentNonexecuted > 0
      for (const [index, declaration] of active.entries()) {
        if (!matchesIdentity(declaration, identity, context)) continue
        if (hasWhateverLeft) {
          problems.push({
            ...identity,
            context,
            count: missing,
            kind: "ambiguous-removal",
          })
          hasWhateverLeft = false
        }
        if (authorized < missing && activeLeft[index] === 1) {
          activeLeft[index] = 0
          authorized += 1
        }
        if (authorized >= missing) break
      }
      if (authorized < missing) {
        problems.push({
          ...identity,
          context,
          count: missing - authorized,
          kind: "removed",
        })
      }
    }
  }
  for (const [index, declaration] of active.entries()) {
    if (activeLeft[index] === 1) {
      problems.push({
        file: declaration.file,
        groups: [...declaration.groups],
        title: declaration.title,
        context: makeContext("node"),
        count: 1,
        kind: "unused-removal",
      })
    }
  }
  return problems
}

// The exact revert of a failed squash accepts no difference at all: identities, contexts, states and
// multiplicities are the certified ones in both directions, without removal declarations.
export const exactInventoryProblems = (certified: Inventory, current: Inventory): string[] => {
  const keyed = ({ outcomes }: Inventory) =>
    new Map(outcomes.map((outcome) => [outcomeKey(outcome), outcome]))
  const before = keyed(certified)
  const after = keyed(current)
  return [...new Set([...before.keys(), ...after.keys()])].sort(compareStrings).flatMap((key) => {
    const expected = before.get(key)
    const found = after.get(key)
    const outcome = expected ?? found
    if (!outcome || expected?.count === found?.count) return []
    const place = playwrightPlace(outcome)
    const label =
      place === undefined
        ? `${outcome.file} "${displayIdentity(outcome)}" (${outcome.status}, ${contextKey(outcome.context)})`
        : `${place} (${outcome.status})`
    if (!expected) return [`${label} is not in the certified inventory`]
    if (!found) return [`certified case ${label} is missing`]
    return [`${label} ran ${found.count} time(s) instead of the certified ${expected.count}`]
  })
}

export const newSkipped = (base: Inventory, current: Inventory): InventoryProblem[] => {
  const baseIndex = indexOutcomes(base.outcomes)
  const currentIndex = indexOutcomes(current.outcomes)
  const result: InventoryProblem[] = []
  for (const [key, entry] of currentIndex) {
    const before = baseIndex.get(key)?.counts ?? emptyCounts()
    const after = entry.counts
    const baseNonexecuted = before.skipped + before.todo
    const currentNonexecuted = after.skipped + after.todo
    if (currentNonexecuted > baseNonexecuted) {
      result.push({
        ...entry.identity,
        context: entry.context,
        count: currentNonexecuted - baseNonexecuted,
        kind: "new-skip",
      })
    }
  }
  return result
}

export const removedTests = (
  base: Inventory,
  current: Inventory,
  exceptions: Exceptions,
  baseExceptions?: Exceptions
): InventoryProblem[] =>
  inventoryProblems(base, current, exceptions, baseExceptions?.removals ?? []).filter(
    (problem) => problem.kind === "removed" || problem.kind === "ambiguous-removal"
  )

export type Skips = readonly SkipDeclaration[]

export const skipDeclarations = (exceptions: Exceptions): Skips => exceptions.skips

const skipMatches = (declaration: SkipDeclaration, outcome: Outcome): boolean =>
  matchesIdentity(declaration, outcome, outcome.context)

const skipKey = (declaration: SkipDeclaration): string => removalKey(declaration)

// Each non-executed outcome needs a matching declaration, one occurrence per entry. Declarations
// that match nothing are stale. Exclusive declared skips are already removed from this check.
export const planProblems = (
  jobs: readonly Job[],
  reports: readonly JobReport[],
  exceptions: Exceptions | Skips,
  projects: readonly Project[] = PROJECTS
): string[] => {
  const problems: string[] = []
  const declarations = Array.isArray(exceptions)
    ? exceptions
    : skipDeclarations(exceptions as Exceptions)
  const byProject = new Map(projects.map((project) => [project.name, project]))
  const found = new Map<string, UnitReport>()
  const plannedUnits = jobs.flatMap(({ units }) => units)
  const plannedKeys = new Set(plannedUnits.map(({ project, part }) => `${project} ${part}`))
  // The names of a part come from its report: only the ones of the plan are repeated.
  const partName = ({ project, part }: UnitReport): string => {
    const key = `${project} ${part}`
    if (plannedKeys.has(key)) return key
    return `an unknown part of ${byProject.get(project)?.name ?? "an unknown project"}`
  }
  for (const { units } of reports) {
    for (const unit of units) {
      if (found.has(`${unit.project} ${unit.part}`)) {
        problems.push(`${partName(unit)} ran more than once`)
      }
      found.set(`${unit.project} ${unit.part}`, unit)
    }
  }
  const outcomesByUnit = new Map<string, Outcome[]>()
  const skippedDeclarationsLeft = new Map<string, number>()
  for (const declaration of declarations) {
    const key = skipKey(declaration)
    skippedDeclarationsLeft.set(key, (skippedDeclarationsLeft.get(key) ?? 0) + 1)
  }
  for (const planned of plannedUnits) {
    const key = `${planned.project} ${planned.part}`
    const report = found.get(key)
    found.delete(key)
    const project = byProject.get(planned.project)
    if (!report) {
      problems.push(`${key} did not run`)
      continue
    }
    if (!project) {
      problems.push(`${key}: project is not configured`)
      continue
    }
    problems.push(
      ...unitProblems(planned, report, declarations, project, unitContext(project, planned))
    )
    outcomesByUnit.set(
      key,
      report.files.flatMap(({ outcomes }) => outcomes)
    )
  }
  problems.push(...[...found.values()].map((unit) => `${partName(unit)} is not in the plan`))

  const allOutcomes = [...outcomesByUnit.values()].flat()
  // Each outcome must not appear twice across parts of a sharded project. Variants and slices repeat
  // the file by design.
  for (const planned of plannedUnits) {
    const project = byProject.get(planned.project)
    if (!project || project.division.kind !== "shards") continue
  }
  const seenShard = new Map<string, string>()
  for (const planned of plannedUnits) {
    const project = byProject.get(planned.project)
    if (!project || project.division.kind !== "shards") continue
    const own = outcomesByUnit.get(`${planned.project} ${planned.part}`) ?? []
    for (const outcome of own) {
      const key = JSON.stringify([outcome.file, outcome.groups, outcome.title, outcome.status])
      const first = seenShard.get(key)
      if (first && first !== `${planned.project} ${planned.part}`) {
        problems.push(
          `${planned.project} ${planned.part}: ${playwrightPlace(outcome) ?? displayIdentity(outcome)} ran in two parts`
        )
      } else seenShard.set(key, `${planned.project} ${planned.part}`)
    }
  }

  // Slices: exclusive identities must run exactly in their declared parts and be present as
  // skipped/todo in the others; every other identity must be executed in every part where present.
  for (const project of projects.filter(({ division }) => division.kind === "slices")) {
    const units = plannedUnits.filter(({ project: name }) => name === project.name)
    const parts = units.map(({ part }) => part)
    const outcomesOf = (part: string): Outcome[] =>
      outcomesByUnit.get(`${project.name} ${part}`) ?? []
    const identityMap = new Map<string, TestIdentity>()
    for (const outcome of units.flatMap(({ part }) => outcomesOf(part))) {
      const key = identityKey(outcome, makeContext(outcome.context.runner, []))
      identityMap.set(key, { file: outcome.file, groups: outcome.groups, title: outcome.title })
    }
    const matchedRules = new Set<ExclusiveRule>()
    for (const rule of project.exclusive ?? []) {
      for (const part of parts) {
        const matches = outcomesOf(part).filter(
          (outcome) =>
            (rule.file === undefined || outcome.file === rule.file) &&
            outcome.groups.length === rule.groups.length &&
            outcome.groups.every((group, index) => group === rule.groups[index]) &&
            outcome.title === rule.title
        )
        if (matches.length === 0) {
          problems.push(
            `${project.name} ${part}: missing exclusive test "${displayIdentity({ file: rule.file ?? "", groups: rule.groups, title: rule.title })}"`
          )
          continue
        }
        if (rule.parts.includes(part)) {
          matchedRules.add(rule)
          const executedHere = matches.filter(
            ({ status }) => status === "passed" || status === "failed"
          )
          if (executedHere.length === 0) {
            problems.push(
              `${project.name} ${part}: exclusive test "${displayIdentity(matches[0] ?? { file: "", groups: [], title: "" })}" did not run`
            )
          }
        } else {
          const expectedNonExec = matches.filter(
            ({ status }) => status === "skipped" || status === "todo"
          )
          const executedHere = matches.filter(
            ({ status }) => status === "passed" || status === "failed"
          )
          if (executedHere.length > 0) {
            problems.push(
              `${project.name} ${part}: exclusive test "${displayIdentity(executedHere[0] ?? { file: "", groups: [], title: "" })}" ran outside its declared parts`
            )
          }
          if (expectedNonExec.length === 0) {
            problems.push(
              `${project.name} ${part}: exclusive test "${displayIdentity(matches[0] ?? { file: "", groups: [], title: "" })}" is neither run nor skipped"`
            )
          }
        }
      }
    }
    for (const rule of project.exclusive ?? []) {
      if (!matchedRules.has(rule)) {
        problems.push(
          `${project.name}: exclusive rule "${displayIdentity({ file: rule.file ?? "", groups: rule.groups, title: rule.title })}" never ran in a declared part`
        )
      }
    }
    for (const identity of identityMap.values()) {
      const matchesRule = (project.exclusive ?? []).some(
        (rule) =>
          (rule.file === undefined || rule.file === identity.file) &&
          rule.groups.length === identity.groups.length &&
          rule.groups.every((group, index) => group === identity.groups[index]) &&
          rule.title === identity.title
      )
      if (matchesRule) continue
      const statusByPart = new Map(
        parts.map((part) => [
          part,
          outcomesOf(part).filter(
            (outcome) =>
              outcome.file === identity.file &&
              outcome.title === identity.title &&
              outcome.groups.length === identity.groups.length &&
              outcome.groups.every((group, index) => group === identity.groups[index])
          ),
        ])
      )
      for (const [part, matches] of statusByPart) {
        if (matches.length === 0) {
          problems.push(
            `${project.name} ${part}: test "${displayIdentity(identity)}" is missing in this slice`
          )
        }
      }
      for (const [part, matches] of statusByPart) {
        if (
          matches.length === 0 ||
          !matches.some(({ status }) => status === "passed" || status === "failed")
        ) {
          problems.push(
            `${project.name} ${part}: distributed test "${displayIdentity(identity)}" is not executed in this part`
          )
        }
      }
    }
  }

  // Skips/todos: exclusive expected skips are not skips. Every other skip/todo needs a declared
  // entry, one occurrence per entry; stale declarations fail.
  for (const outcome of allOutcomes) {
    if (outcome.status !== "skipped" && outcome.status !== "todo") continue
    let project: Project | undefined
    for (const planned of plannedUnits) {
      if (outcomesByUnit.get(`${planned.project} ${planned.part}`)?.includes(outcome)) {
        project = byProject.get(planned.project)
        break
      }
    }
    if (exclusiveSkip(project, outcome)) continue
    const matching = declarations.filter((declaration) => skipMatches(declaration, outcome))
    const key = matching.map(skipKey).find((item) => (skippedDeclarationsLeft.get(item) ?? 0) > 0)
    if (key === undefined) {
      const place = playwrightPlace(outcome)
      problems.push(
        place === undefined
          ? `${outcome.file} skipped "${displayIdentity(outcome)}" without a declared reason`
          : `${place} skipped a test without a declared reason`
      )
    } else {
      skippedDeclarationsLeft.set(key, (skippedDeclarationsLeft.get(key) ?? 1) - 1)
    }
  }
  for (const declaration of declarations) {
    const key = skipKey(declaration)
    if ((skippedDeclarationsLeft.get(key) ?? 0) > 0) {
      const place = playwrightPlace({
        file: declaration.file,
        context: { runner: "node", ...declaration.context } as ExecutionContext,
      })
      problems.push(
        place === undefined
          ? `${declaration.file} no longer skips "${displayIdentity(declaration)}": remove it from ${EXCEPTIONS_FILE}`
          : `${place} no longer skips a declared test: remove it from ${EXCEPTIONS_FILE}`
      )
    }
  }
  return problems
}

// Planned files without a single case, not even a skipped one. Node ends well with such a file.
export const filesWithoutCases = (planned: Unit, report: UnitReport): string[] => {
  const ran = new Set(
    report.files
      .filter(({ outcomes, failures }) => outcomes.length > 0 || failures.length > 0)
      .map(({ file }) => file)
  )
  return planned.files.filter((file) => !ran.has(file))
}

// What makes a unit fail even when the runner says that all is well.
export const unitProblems = (
  planned: Unit,
  report: UnitReport,
  declarations: Skips,
  project?: Project,
  expectedContext?: ExecutionContext
): string[] => {
  const configured = project ?? PROJECTS.find(({ name }) => name === planned.project)
  if (!configured) return [`${planned.project} ${planned.part}: project is not configured`]
  const expected = expectedContext ?? unitContext(configured, planned)
  const problems: string[] = []
  const label = `${planned.project} ${planned.part}`
  const ofPlaywright = configured.runner === "playwright"
  const fileName = (file: string): string => (ofPlaywright ? knownSource(file) : file)
  const nameOf = (outcome: Outcome): string =>
    playwrightPlace(outcome) ?? (ofPlaywright ? "a test" : displayIdentity(outcome))
  if (contextKey(report.context) !== contextKey(expected)) {
    problems.push(
      `${label}: the report context does not match the planned variant, mode, database, project or environment`
    )
  }
  let vitestByFile = new Map<string, VitestFileEvidence>()
  const allOutcomes = report.files.flatMap(({ outcomes }) => outcomes)
  if (configured.runner === "vitest") {
    const validated = validateVitestEvidence(
      planned.files,
      configured.name,
      report.evidence?.vitest,
      allOutcomes
    )
    problems.push(...validated.problems.map((problem) => `${label}: ${problem}`))
    vitestByFile = validated.byFile
  }
  const modes: readonly string[] = configured.playwright?.modes ?? PLAYWRIGHT_MODES
  let playwrightByMode = new Map<string, PlaywrightOccurrenceEvidence[]>()
  if (configured.runner === "playwright") {
    const validated = validatePlaywrightEvidence(report.evidence?.playwright?.documents, modes)
    problems.push(...validated.problems.map((problem) => `${label}: ${problem}`))
    playwrightByMode = validated.byMode
  }
  for (const outcome of allOutcomes) {
    let matches: boolean
    if (configured.runner === "playwright") {
      const mode = outcome.context.mode ?? ""
      const projectName = outcome.context.project ?? ""
      const browser = outcome.context.browser
      matches =
        outcome.context.runner === "playwright" &&
        modes.includes(mode) &&
        projectName.length > 0 &&
        browser !== undefined &&
        ALLOWED_BROWSERS.includes(browser) &&
        contextKey(
          makeContext(expected.runner, expected.environment, {
            ...expected,
            mode,
            project: projectName,
            browser,
          })
        ) === contextKey(outcome.context)
    } else if (configured.runner === "vitest") {
      const fileEvidence = vitestByFile.get(outcome.file)
      const wanted = makeContext(expected.runner, expected.environment, {
        ...expected,
        ...(fileEvidence !== undefined
          ? {
              vitestProject: fileEvidence.project,
              workerEnvironment: fileEvidence.environment,
            }
          : {}),
      })
      matches = fileEvidence !== undefined && contextKey(wanted) === contextKey(outcome.context)
    } else {
      matches = contextKey(outcome.context) === contextKey(expected)
    }
    if (!matches) {
      problems.push(`${label}: ${nameOf(outcome)} ran in an unexpected context`)
    }
  }
  if (configured.runner === "playwright") {
    const outcomesByMode = new Map<string, PlaywrightOccurrenceEvidence[]>()
    for (const outcome of allOutcomes) {
      const mode = outcome.context.mode ?? ""
      const projectName = outcome.context.project ?? ""
      const browser = outcome.context.browser
      if (
        outcome.context.runner !== "playwright" ||
        !modes.includes(mode) ||
        projectName.length === 0 ||
        browser === undefined ||
        !ALLOWED_BROWSERS.includes(browser)
      ) {
        continue
      }
      const list = outcomesByMode.get(mode) ?? []
      list.push({
        file: outcome.file,
        groups: outcome.groups,
        title: outcome.title,
        project: projectName,
        browser,
      })
      outcomesByMode.set(mode, list)
    }
    for (const mode of modes) {
      const rawModeOutcomes = allOutcomes.filter(
        (outcome) => outcome.context.runner === "playwright" && outcome.context.mode === mode
      )
      if (rawModeOutcomes.length === 0) {
        problems.push(`${label}: Playwright mode ${mode} produced no results`)
      }
      const expectedOccurrences = outcomesByMode.get(mode) ?? []
      const actualOccurrences = playwrightByMode.get(mode) ?? []
      problems.push(
        ...playwrightOccurrenceProblems(mode, expectedOccurrences, actualOccurrences).map(
          (problem) => `${label}: ${problem}`
        )
      )
    }
  }
  const ran = new Map(report.files.map((file) => [file.file, file]))
  const withoutCases = new Set(filesWithoutCases(planned, report))
  for (const file of planned.files) {
    const own = ran.get(file)
    if (withoutCases.has(file)) problems.push(`${label}: ${file} did not run`)
    if (configured.division.kind !== "slices") {
      for (const outcome of own?.outcomes ?? []) {
        if (outcome.status !== "skipped" && outcome.status !== "todo") continue
        if (!declarations.some((declaration) => skipMatches(declaration, outcome))) {
          const what = outcome.status === "todo" ? "has an undeclared todo" : "skipped"
          problems.push(
            ofPlaywright || playwrightPlace(outcome) !== undefined
              ? `${label}: ${nameOf(outcome)} ${what}`
              : `${label}: ${outcome.file} ${what} "${displayIdentity(outcome)}"`
          )
        }
      }
    }
  }
  for (const file of ran.keys()) {
    if (!planned.files.includes(file))
      problems.push(`${label}: ${fileName(file)} is not of this part`)
  }
  for (const file of report.files) {
    if (totalFailed(file) > 0) problems.push(`${label}: ${fileName(file.file)} failed`)
  }
  if (report.exitCode !== 0 && problems.length === 0) {
    problems.push(
      `${label}: the runner ended with ${Number.isSafeInteger(report.exitCode) ? report.exitCode : "an unknown code"}`
    )
  }
  return problems
}

export const minutes = (durationMs: number): string => {
  const seconds = Math.round(durationMs / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

const sumOutcomes = (
  units: readonly UnitReport[],
  predicate: (status: OutcomeStatus) => boolean
): number =>
  units.reduce(
    (total, unit) =>
      total +
      unit.files.reduce(
        (own, file) => own + file.outcomes.filter(({ status }) => predicate(status)).length,
        0
      ),
    0
  )

const HEAVY = new Set(PROJECTS.filter(({ needs }) => needs.docker).map(({ name }) => name))

export const localCommand = ({ project, part }: UnitReport, file: string): string => {
  const { needs, division, job } = PROJECTS.find(({ name }) => name === project) ?? {}
  const env = [
    ...(HEAVY.has(project) ? ["PORTFOLIO_DOCKER_CONTEXT=<context>"] : []),
    ...(needs?.postgres ? ["TEST_DATABASE_URL=<url>"] : []),
    ...(needs?.browsers || job === "test-image" ? ["PORTFOLIO_RELEASE_IMAGE_STATE=<file>"] : []),
  ]
  const partOption = division && division.kind !== "shards" ? [`--part ${part}`] : []
  const target = needs?.browsers ? `test:${project}` : `test ${[...partOption, file].join(" ")}`
  return [...env, "pnpm", target].join(" ")
}

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll(/\s+/g, " ").trim()

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g")

// What the summary says of a part: for Playwright, for a project that is not one of these and, when
// the plan is given, for what is not of it, only names of this repository.
const shownUnit = (
  job: string,
  unit: UnitReport,
  plan?: readonly Job[]
): UnitReport & { job: string } => {
  const configured = PROJECTS.find(({ name }) => name === unit.project)
  const planned = (plan ?? []).some(
    ({ name, units }) =>
      name === job &&
      units.some(({ project, part }) => project === unit.project && part === unit.part)
  )
  const closed =
    configured === undefined ||
    configured.runner === "playwright" ||
    unit.context.runner === "playwright"
  if (!closed && (plan === undefined || planned)) return { ...unit, job }
  const known = {
    ...unit,
    project: configured?.name ?? "unknown project",
    part: /^(?:\d+\/\d+|local)$/.test(unit.part) ? unit.part : "unknown part",
    job: planned || job === configured?.name || job === configured?.job ? job : "unknown job",
  }
  if (!closed) return known
  return {
    ...known,
    files: unit.files.map((file) => ({
      ...file,
      file: knownSource(file.file),
      failures: file.failures.map(() => ({ name: "a test", message: "see its diagnosis" })),
    })),
  }
}

export const renderReport = (
  reports: readonly JobReport[],
  problems: readonly string[] = [],
  plan?: readonly Job[]
): string => {
  const units = reports.flatMap(({ job, units }) =>
    units.map((unit) => ({ unit: shownUnit(job, unit, plan) }))
  )
  const rows = units.map(({ unit }) => {
    const { job, project, part, exitCode, files, durationMs } = unit
    const failed = files.reduce((sum, file) => sum + totalFailed(file), 0)
    const tests = files.reduce(
      (sum, file) =>
        sum +
        file.outcomes.filter(({ status }) => status === "passed" || status === "failed").length,
      0
    )
    const skipped = files.reduce(
      (sum, file) =>
        sum +
        file.outcomes.filter(({ status }) => status === "skipped" || status === "todo").length,
      0
    )
    const mark = failed > 0 || exitCode !== 0 ? "❌" : "✅"
    return `| ${mark} ${project} | ${part} | ${job} | ${files.length} | ${tests} | ${skipped} | ${failed} | ${minutes(durationMs)} |`
  })
  const allUnits = units.map(({ unit }) => unit)
  const lines = [
    "| Project | Part | Job | Files | Executed | Skipped/Todo | Failures | Time |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |",
    ...rows,
    ...(rows.length > 1
      ? [
          `| **Total** | | | ${allUnits.reduce((s, u) => s + u.files.length, 0)} | ${sumOutcomes(allUnits, (s) => s === "passed" || s === "failed")} | ${sumOutcomes(allUnits, (s) => s === "skipped" || s === "todo")} | ${allUnits.reduce((s, u) => s + u.files.reduce((t, f) => t + totalFailed(f), 0), 0)} | |`,
        ]
      : []),
  ]
  const failures = units.flatMap(({ unit }) =>
    unit.files
      .filter(({ failures: own }) => own.length > 0)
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
