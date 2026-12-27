// Records the real Vitest project, module path and test-case outcome metadata resolved by the
// runner, including files whose tests are all skipped and expected failures (`fails`).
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
  options?: { fails?: unknown }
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
    appendFileSync(
      destination,
      `${JSON.stringify({
        moduleId: module?.moduleId,
        project: projectOf(module),
        groups: groupsOf(testCase),
        title: testCase.name,
        fails: testCase.options?.fails === true,
      })}\n`
    )
  }
}
