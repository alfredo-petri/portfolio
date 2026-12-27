// Records the real Vitest project and module path resolved by the runner for every test file,
// including files whose tests are all skipped.
import { appendFileSync } from "node:fs"

type VitestModule = {
  moduleId?: unknown
  project?: { name?: unknown }
}

export default class VitestEvidenceReporter {
  onTestModuleStart(module: VitestModule): void {
    const destination = process.env.PORTFOLIO_SUITE_VITEST_REPORTER_EVIDENCE
    if (!destination) return
    appendFileSync(
      destination,
      `${JSON.stringify({ moduleId: module.moduleId, project: module.project?.name })}\n`
    )
  }
}
