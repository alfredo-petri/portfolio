// Reads every JSON file with the texts of the pages before their format is checked. Prettier quotes the lines around
// what it cannot read, and the log of the CI is public (Spec 005, CA-48). Here only the file and the place are said,
// and what this accepts is JSON for Prettier too. What the texts have to be is checked by the build.
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { openText } from "../apps/web/src/content/consumed.ts"
import { readJson } from "../apps/web/src/content/json-text.ts"
import { LOCALES } from "../apps/web/src/i18n/routes.ts"

export const PAGE_FILES: readonly string[] = ["apps/web", "apps/web/test"].flatMap((base) => [
  ...["profile", "experience", "projects", "site"].map((name) => `${base}/content/${name}.json`),
  ...LOCALES.map((locale) => `${base}/seo/${locale}.json`),
])

const problemsOf = (path: string): readonly string[] => {
  const text = openText(path)
  if (text === undefined) return ["cannot be read"]
  const json = readJson(text)
  return "problems" in json ? json.problems : []
}

/** Whether the files are right, all of them or only the `asked` ones, which may be of anything else too. */
export const checkPageFiles = (
  root: string,
  asked: readonly string[],
  say: (line: string) => void
): boolean => {
  const paths = asked.map((path) => resolve(root, path))
  const isAsked = (file: string) => asked.length === 0 || paths.includes(join(root, file))
  const problems = PAGE_FILES.filter(isAsked).flatMap((file) =>
    problemsOf(join(root, file)).map((problem) => `${file}: ${problem}`)
  )
  for (const problem of problems) say(problem)
  return problems.length === 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = resolve(import.meta.dirname, "..")
  // A commit gives whole paths.
  if (!checkPageFiles(root, process.argv.slice(2), console.error)) process.exitCode = 1
}
