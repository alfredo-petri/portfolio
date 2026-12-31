import { readJson } from "./json-text.ts"
import { invalidContent, parseContent, type SiteContent } from "./schema.ts"

type ContentFile = keyof SiteContent

/** The files arrive as text because a JSON import, like `JSON.parse`, may print what it refuses. */
export const readContent = (
  texts: Readonly<Record<ContentFile, string>>,
  now: Date
): SiteContent => {
  const problems: string[] = []
  const read = (file: ContentFile): unknown => {
    const result = readJson(texts[file])
    if ("value" in result) return result.value
    for (const problem of result.problems) problems.push(`${file}.json: ${problem}`)
    return undefined
  }
  const files = {
    profile: read("profile"),
    experience: read("experience"),
    projects: read("projects"),
    site: read("site"),
  }
  if (problems.length > 0) throw invalidContent(problems)
  return parseContent(files, now)
}
