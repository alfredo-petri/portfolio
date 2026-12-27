// Records the browser actually resolved by Playwright for each named project in this mode. A
// project renamed to another browser cannot reuse the previous browser identity.
import { writeFileSync } from "node:fs"

type PlaywrightProject = {
  name?: unknown
  use?: { browserName?: unknown; defaultBrowserType?: unknown }
}

type PlaywrightConfig = { projects?: readonly PlaywrightProject[] }

export default class PlaywrightEvidenceReporter {
  onBegin(config: PlaywrightConfig): void {
    const directory = process.env.PORTFOLIO_E2E_REPORT_DIR
    if (!directory) return
    const mode = process.env.PORTFOLIO_E2E_MODE ?? "local"
    const projects = (config.projects ?? []).map((project) => ({
      name: project.name ?? "",
      browser: project.use?.browserName ?? project.use?.defaultBrowserType ?? "chromium",
    }))
    writeFileSync(`${directory}/${mode}.evidence`, `${JSON.stringify({ mode, projects })}\n`)
  }
}
