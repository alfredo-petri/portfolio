// Records the real Vitest project, module path and test-case outcome metadata resolved by the
// runner, including files whose tests are all skipped, expected failures (`fails`), retries and
// repeats.
import { appendFileSync } from "node:fs"

type VitestProject = { name?: unknown }
type VitestModule = {
  moduleId?: unknown
  project?: VitestProject
  type?: unknown
  name?: unknown
  parent?: VitestSuite | VitestModule
}
type VitestSuite = {
  type?: unknown
  name?: unknown
  parent?: VitestSuite | VitestModule
}
type VitestTestCase = {
  name?: unknown
  parent?: VitestSuite | VitestModule
  module?: VitestModule
  options?: { fails?: unknown; retry?: unknown; repeats?: unknown }
  result?: () => { state?: unknown }
  diagnostic?: () => { retryCount?: unknown; repeatCount?: unknown } | undefined
}

const projectOf = (module: VitestModule | undefined): unknown => module?.project?.name

const moduleOf = (testCase: VitestTestCase): VitestModule | undefined => {
  if (testCase.module) return testCase.module
  let current = testCase.parent
  while (current) {
    if ((current as VitestModule).moduleId !== undefined) return current as VitestModule
    current = (current as VitestSuite).parent
  }
  return undefined
}

const groupsOf = (testCase: VitestTestCase): string[] => {
  const groups: string[] = []
  let current = testCase.parent
  while (current && current.type === "suite") {
    if (typeof current.name === "string") groups.unshift(current.name)
    current = current.parent
  }
  return groups
}

export default class VitestEvidenceReporter {
  onTestModuleStart(module: VitestModule): void {
    const destination = process.env.PORTFOLIO_SUITE_VITEST_REPORTER_EVIDENCE
    if (!destination) return
    appendFileSync(
      destination,
      `${JSON.stringify({ moduleId: module.moduleId, project: projectOf(module) })}\n`
    )
  }

  onTestCaseResult(testCase: VitestTestCase): void {
    const destination = process.env.PORTFOLIO_SUITE_VITEST_CASE_EVIDENCE
    if (!destination) return
    const module = moduleOf(testCase)
    const state = testCase.result?.().state
    const executed = state === "passed" || state === "failed"
    const diagnostic = testCase.diagnostic?.()
    const nonNegativeInteger = (value: unknown): number | null =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
    const retryCount = nonNegativeInteger(diagnostic?.retryCount)
    const repeatCount = nonNegativeInteger(diagnostic?.repeatCount)
    const attempts = executed
      ? retryCount === null
        ? null
        : retryCount + 1
      : state === "skipped"
        ? 0
        : null
    const actualRepeats = executed ? repeatCount : state === "skipped" ? 0 : null
    const optionCount = (raw: unknown): number | null => {
      if (raw === undefined) return 0
      if (typeof raw === "number") return nonNegativeInteger(raw)
      if (
        typeof raw === "object" &&
        raw !== null &&
        typeof (raw as { count?: unknown }).count === "number"
      ) {
        return nonNegativeInteger((raw as { count: number }).count)
      }
      return null
    }
    const retry = optionCount(testCase.options?.retry)
    const repeats = optionCount(testCase.options?.repeats)
    appendFileSync(
      destination,
      `${JSON.stringify({
        moduleId: module?.moduleId,
        project: projectOf(module),
        groups: groupsOf(testCase),
        title: testCase.name,
        fails: testCase.options?.fails === true,
        attempts,
        retry,
        repeats,
        repeatCount: actualRepeats,
      })}\n`
    )
  }
}
