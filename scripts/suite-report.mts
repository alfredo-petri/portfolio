// What ran in each job of the CI: reads the output of the runners, checks it against the plan,
// builds the inventory with structured identities and provenance, and writes the tables for reviewers.
import { relative } from "node:path"

import {
  type ContextRule,
  type Exceptions,
  EXCEPTIONS_FILE,
  type ExecutionContext,
  type ExclusiveRule,
  type Filter,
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
  // Present in the report of a split file, to measure each part on its own.
  filters?: Record<string, Filter>
}

export type JobReport = { job: string; units: UnitReport[] }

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
})

export const unitContext = (project: Project, unit: Unit): ExecutionContext =>
  makeContext(project.runner, environmentPairs(unit.env), {
    ...(project.division.kind === "variants" ? { variant: unit.part } : {}),
    ...(project.division.kind === "slices" ? { slice: unit.part } : {}),
  })

export const contextTuple = (context: ExecutionContext): unknown[] => [
  context.runner,
  context.variant ?? null,
  environmentPairs(context.environment ?? []),
  context.mode ?? null,
  context.project ?? null,
  context.slice ?? null,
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

export const displayIdentity = (identity: TestIdentity): string =>
  [...identity.groups, identity.title].join(" > ")

const contextExtrasDefault = (context: ExecutionContext): boolean =>
  context.variant === undefined &&
  context.mode === undefined &&
  context.project === undefined &&
  context.slice === undefined &&
  environmentPairs(context.environment ?? []).length === 0

// A skip/removal declaration with no context matches only the plain context (no variant, mode,
// project or slice, no extra environment). A declaration with context matches every dimension
// exactly; omitted optional dimensions must be absent in the outcome as well.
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

const executed = (report: FileReport): number =>
  report.outcomes.reduce(
    (total, { status }) => total + (status === "passed" || status === "failed" ? 1 : 0),
    0
  )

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
    if (result.kind === "file" || result.name === result.file) {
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
    if (ancestor?.kind === "suite") groups.unshift(ancestor.name)
    current = parent
  }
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
      if (name === entry || name === file) {
        if (status === "failed") collector.hookFailure(file, "(the file)", message)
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

export const parseVitest = (json: string, context: ExecutionContext): FileReport[] => {
  const collector = new Collector()
  for (const result of (JSON.parse(json) as VitestJson).testResults) {
    const report = collector.file(result.name)
    const file = report.file
    report.durationMs += Math.max(0, result.endTime - result.startTime)
    for (const assertion of result.assertionResults) {
      const groups = Array.isArray(assertion.ancestorTitles) ? assertion.ancestorTitles : []
      const title =
        typeof assertion.title === "string" ? assertion.title : (assertion.fullName ?? "")
      collector.outcome(
        file,
        { file, groups: [...groups], title },
        context,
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

export type PlaywrightDocument = { mode: string; json: string }

// One document per mode of the release stack. The mode and the browser project are part of every
// test identity: production and preview are not the same environment.
export const parsePlaywright = (
  documents: readonly PlaywrightDocument[],
  directory: string,
  context: ExecutionContext
): FileReport[] => {
  const collector = new Collector()
  const visit = (suite: PlaywrightSuite, parents: string[], mode: string): void => {
    const rawPath = `${directory}/${suite.file}`
    const path = collector.file(rawPath).file
    for (const { title, tests } of suite.specs) {
      for (const { projectName, status, results } of tests) {
        const outcomeStatus =
          status === "expected" ? "passed" : status === "skipped" ? "skipped" : "failed"
        const nextContext = makeContext(context.runner, context.environment ?? [], {
          ...context,
          mode,
          project: projectName,
        })
        collector.outcome(
          path,
          { file: path, groups: [...parents], title },
          nextContext,
          outcomeStatus,
          results.map(({ error }) => error?.message ?? "").join("\n")
        )
        collector.file(path).durationMs += results.reduce((sum, item) => sum + item.duration, 0)
      }
    }
    for (const child of suite.suites ?? []) visit(child, [...parents, child.title], mode)
  }
  for (const { mode, json } of documents) {
    for (const suite of (JSON.parse(json) as { suites: PlaywrightSuite[] }).suites) {
      visit(suite, [], mode)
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
  const allowed = ["runner", "environment", "variant", "mode", "project", "slice"]
  const extra = Object.keys(raw).filter((key) => !allowed.includes(key))
  if (extra.length > 0) throw new Error(`${where}: unknown context keys: ${extra.join(", ")}`)
  if (raw.runner !== "vitest" && raw.runner !== "node" && raw.runner !== "playwright") {
    throw new Error(`${where}: invalid runner`)
  }
  if (!Array.isArray(raw.environment)) throw new Error(`${where}: environment is not an array`)
  const environment: [string, string][] = []
  for (const entry of raw.environment) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      typeof entry[1] !== "string"
    ) {
      throw new Error(`${where}: malformed environment entry`)
    }
    environment.push([entry[0], entry[1]])
  }
  for (const field of ["variant", "mode", "project", "slice"] as const) {
    if (raw[field] !== undefined && typeof raw[field] !== "string") {
      throw new Error(`${where}: ${field} is not a string`)
    }
  }
  return makeContext(raw.runner, environment, {
    ...(typeof raw.variant === "string" ? { variant: raw.variant } : {}),
    ...(typeof raw.mode === "string" ? { mode: raw.mode } : {}),
    ...(typeof raw.project === "string" ? { project: raw.project } : {}),
    ...(typeof raw.slice === "string" ? { slice: raw.slice } : {}),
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
    throw new Error(`inventory: unsupported version ${String(raw.version)}`)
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
    declaration.context ?? null,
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
  const { active, expired } = activeRemovals(declarations.removals, baseRemovals)
  for (const declaration of expired) {
    problems.push({
      file: declaration.file,
      groups: [...declaration.groups],
      title: declaration.title,
      context: makeContext("node"),
      count: 1,
      kind: "expired-removal",
    })
  }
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
  for (const { units } of reports) {
    for (const unit of units) {
      if (found.has(`${unit.project} ${unit.part}`)) {
        problems.push(`${unit.project} ${unit.part} ran more than once`)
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
  const plannedUnits = jobs.flatMap(({ units }) => units)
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
  problems.push(...[...found.keys()].map((key) => `${key} is not in the plan`))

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
          `${planned.project} ${planned.part}: ${displayIdentity(outcome)} ran in two parts`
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
      const executedAny = [...statusByPart.values()].some((matches) =>
        matches.some(({ status }) => status === "passed" || status === "failed")
      )
      if (executedAny) {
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
      problems.push(
        `${outcome.file} skipped "${displayIdentity(outcome)}" without a declared reason`
      )
    } else {
      skippedDeclarationsLeft.set(key, (skippedDeclarationsLeft.get(key) ?? 1) - 1)
    }
  }
  for (const declaration of declarations) {
    const key = skipKey(declaration)
    if ((skippedDeclarationsLeft.get(key) ?? 0) > 0) {
      problems.push(
        `${declaration.file} no longer skips "${displayIdentity(declaration)}": remove it from ${EXCEPTIONS_FILE}`
      )
    }
  }
  return problems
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
  if (contextKey(report.context) !== contextKey(expected)) {
    problems.push(
      `${label}: the report context does not match the planned variant, mode or environment`
    )
  }
  for (const outcome of report.files.flatMap(({ outcomes }) => outcomes)) {
    const matches =
      configured.runner === "playwright"
        ? outcome.context.runner === "playwright" &&
          typeof outcome.context.mode === "string" &&
          outcome.context.mode.length > 0 &&
          typeof outcome.context.project === "string" &&
          outcome.context.project.length > 0 &&
          contextKey(
            makeContext(expected.runner, expected.environment, {
              ...expected,
              mode: outcome.context.mode,
              project: outcome.context.project,
            })
          ) === contextKey(outcome.context)
        : contextKey(outcome.context) === contextKey(expected)
    if (!matches) {
      problems.push(`${label}: ${displayIdentity(outcome)} ran in an unexpected context`)
    }
  }
  const ran = new Map(report.files.map((file) => [file.file, file]))
  for (const file of planned.files) {
    const own = ran.get(file)
    if (!own || (executed(own) === 0 && own.failures.length === 0)) {
      problems.push(`${label}: ${file} did not run`)
    }
    if (configured.division.kind !== "slices") {
      for (const outcome of own?.outcomes ?? []) {
        if (outcome.status !== "skipped" && outcome.status !== "todo") continue
        if (!declarations.some((declaration) => skipMatches(declaration, outcome))) {
          problems.push(
            `${label}: ${outcome.file} ${
              outcome.status === "todo" ? "has an undeclared todo" : "skipped"
            } "${displayIdentity(outcome)}"`
          )
        }
      }
    }
  }
  for (const file of ran.keys()) {
    if (!planned.files.includes(file)) problems.push(`${label}: ${file} is not of this part`)
  }
  for (const file of report.files) {
    if (totalFailed(file) > 0) problems.push(`${label}: ${file.file} failed`)
  }
  if (report.exitCode !== 0 && problems.length === 0) {
    problems.push(`${label}: the runner ended with ${report.exitCode}`)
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
  const { needs, division } = PROJECTS.find(({ name }) => name === project) ?? {}
  const env = [
    ...(HEAVY.has(project) ? ["PORTFOLIO_DOCKER_CONTEXT=<context>"] : []),
    ...(needs?.postgres ? ["TEST_DATABASE_URL=<url>"] : []),
    ...(needs?.browsers ? ["PORTFOLIO_RELEASE_IMAGE_STATE=<file>"] : []),
  ]
  const partOption = division && division.kind !== "shards" ? [`--part ${part}`] : []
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
