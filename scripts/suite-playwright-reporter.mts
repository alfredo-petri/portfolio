// Records the browser actually resolved for each test occurrence of this run and mode. The proof
// comes from the automatic fixture annotation in the worker, never from the project configuration:
// a same-name project with a browser override (or a stale configuration) cannot reuse old proof.
import { writeFileSync } from "node:fs"
import { relative, resolve } from "node:path"

import { PLAYWRIGHT_EFFECTIVE_BROWSER_ANNOTATION } from "../apps/web/e2e/playwright-proof.ts"

const ROOT = resolve(import.meta.dirname, "..")
const ALLOWED_BROWSERS = new Set(["chromium", "firefox", "webkit"])

type Annotation = { type?: unknown; description?: unknown }
type Project = { name?: unknown }
type Suite = {
  type?: unknown
  title?: unknown
  location?: { file?: unknown }
  parent?: Suite
  project?: () => Project | undefined
}
type TestCase = {
  title?: unknown
  annotations?: readonly Annotation[]
  location?: { file?: unknown }
  parent?: Suite
}
type Occurrence = {
  file: string
  groups: string[]
  title: string
  project: string
  browser: string | null
}

const projectName = (suite: Suite | undefined): string => {
  let current = suite
  while (current) {
    const project = current.project?.()
    if (typeof project?.name === "string" && project.name.length > 0) return project.name
    if (current.type === "project" && typeof current.title === "string" && current.title.length > 0)
      return current.title
    current = current.parent
  }
  return ""
}

const describeGroups = (suite: Suite | undefined): string[] => {
  const groups: string[] = []
  let current = suite
  while (current) {
    if (current.type === "describe" && typeof current.title === "string")
      groups.unshift(current.title)
    current = current.parent
  }
  return groups
}

const resolvedBrowser = (annotations: readonly Annotation[] | undefined): string | null => {
  const proof = (annotations ?? []).filter(
    (annotation) => annotation?.type === PLAYWRIGHT_EFFECTIVE_BROWSER_ANNOTATION
  )
  if (proof.length !== 1) return null
  const candidate = proof[0]
  if (
    !candidate ||
    typeof candidate !== "object" ||
    Object.keys(candidate).some((key) => key !== "type" && key !== "description")
  ) {
    return null
  }
  const description = candidate.description
  return typeof description === "string" && ALLOWED_BROWSERS.has(description) ? description : null
}

const entryFile = (test: TestCase): string => {
  let suite = test.parent
  while (suite) {
    if (suite.type === "file") {
      const rawFile = suite.location?.file
      return typeof rawFile === "string" && rawFile.length > 0
        ? relative(ROOT, rawFile).replaceAll("\\", "/")
        : ""
    }
    suite = suite.parent
  }
  return ""
}

export default class PlaywrightEvidenceReporter {
  private readonly occurrences: Occurrence[] = []
  private readonly outputFile: string | undefined

  // Only the configuration says where: a variable could be of another start.
  constructor({ outputFile }: { outputFile?: string } = {}) {
    this.outputFile = outputFile
  }

  onTestEnd(test: TestCase): void {
    this.occurrences.push({
      file: entryFile(test),
      groups: describeGroups(test.parent),
      title: typeof test.title === "string" ? test.title : "",
      project: projectName(test.parent),
      browser: resolvedBrowser(test.annotations),
    })
  }

  onEnd(): void {
    if (this.outputFile === undefined) return
    const mode = process.env.PORTFOLIO_E2E_MODE ?? "local"
    writeFileSync(this.outputFile, `${JSON.stringify({ mode, occurrences: this.occurrences })}\n`)
  }
}
