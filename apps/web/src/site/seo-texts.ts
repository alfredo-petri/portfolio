import { readJson } from "../content/json-text.ts"
import type { Locale } from "../i18n/routes.ts"

// The heading of the home and the texts of its SEO, which belong to a content and not to the interface
// (Spec 005). Nothing reads them from here yet. Both the build and the plan of the measurements will, and
// the plan has no package installed, so the contract is checked by hand.

export interface SeoTexts {
  readonly locale: Locale
  readonly home: { readonly heading: string; readonly title: string; readonly description: string }
}
/**
 * What a file has, or `undefined` when it is not there or the system did not let it be read. Whoever opens it
 * leaves the error behind, because it has a path. An empty file is a text, and not this.
 */
export type SeoFileText = string | undefined
export type SeoReading = { readonly seo: SeoTexts } | { readonly problems: readonly string[] }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isShown = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== ""

/** The name of an unknown key is free text from the file, so it is only counted. */
const unknownKeys = (value: object, known: readonly string[]): string[] => {
  const count = Object.keys(value).filter((key) => !known.includes(key)).length
  if (count === 0) return []
  return [count === 1 ? "has an unknown key" : `has ${count} unknown keys`]
}

const textProblems = (path: string, value: unknown): string[] => {
  if (value === undefined) return [`${path}: is missing`]
  if (typeof value !== "string") return [`${path}: must be a text`]
  return isShown(value) ? [] : [`${path}: must not be blank`]
}

const homeProblems = (home: unknown): string[] => {
  if (home === undefined) return ["home: is missing"]
  if (!isRecord(home)) return ["home: must be an object"]
  const fields = ["heading", "title", "description"]
  return [
    ...unknownKeys(home, fields).map((problem) => `home: ${problem}`),
    ...fields.flatMap((field) => textProblems(`home.${field}`, home[field])),
  ]
}

const localeProblems = (value: unknown, locale: Locale): string[] => {
  if (value === undefined) return ["locale: is missing"]
  return value === locale ? [] : ["locale: is not the language of the file"]
}

/** The texts of one language, just as they are written, or all that is wrong and never what it says. */
export const readSeoFile = (text: SeoFileText, locale: Locale): SeoReading => {
  if (text === undefined) return { problems: ["cannot be read"] }
  const json = readJson(text)
  if ("problems" in json) return json
  const { value } = json
  if (!isRecord(value)) return { problems: ["must be an object"] }
  const problems = [
    ...unknownKeys(value, ["locale", "home"]),
    ...localeProblems(value.locale, locale),
    ...homeProblems(value.home),
  ]
  const { heading, title, description } = isRecord(value.home) ? value.home : {}
  if (problems.length === 0 && isShown(heading) && isShown(title) && isShown(description)) {
    return { seo: { locale, home: { heading, title, description } } }
  }
  return { problems }
}

/** For the build, which stops with everything that is wrong in the two files. */
export const readSeo = (
  texts: Readonly<Record<Locale, SeoFileText>>
): Readonly<Record<Locale, SeoTexts>> => {
  const problems: string[] = []
  const read = (locale: Locale): SeoTexts | undefined => {
    const reading = readSeoFile(texts[locale], locale)
    if ("seo" in reading) return reading.seo
    for (const problem of reading.problems) problems.push(`${locale}.json: ${problem}`)
    return undefined
  }
  const [en, portuguese] = [read("en"), read("pt-BR")]
  if (en && portuguese) return { en, "pt-BR": portuguese }
  throw new Error(`Invalid SEO texts in apps/web/seo:\n  ${problems.join("\n  ")}`)
}
