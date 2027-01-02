import { LOCALES, localizePath } from "../i18n/routes.ts"
import { readings, unescapedAddress } from "./text-readings.ts"

export type OwnText = {
  place: string
  text: string
  // The name of its field, when it is the only value there.
  key?: string
  // Written on purpose and nowhere else: finding it is never a coincidence.
  mark?: true
  // A phrase from a list of technologies. Both origins may use the same label.
  technology?: true
}

// From this length on, a sentence is looked for as it is, also inside another one.
export const LONG = 8
// A shorter one with this many letters counts only when it stands alone.
const LETTERS = 4
export const hasWords = (text: string): boolean => /[\p{L}\p{N}].*\s.*[\p{L}\p{N}]/su.test(text)
export const hasEnoughLetters = (text: string): boolean =>
  (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= LETTERS

export type Sought = {
  place: string
  finds: (said: string) => boolean
  findsInPath?: (path: string) => boolean
  // Its text, when it also counts as a whole value.
  value?: string
}

export const textLeaves = (value: unknown): string[] => {
  if (typeof value === "string") return [value]
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(textLeaves) : []
}

const escaped = (text: string): string => text.replaceAll(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")

/** Whether a text is there by itself, and not as a part of longer words. */
export const isAlone = (said: string, text: string): boolean => {
  const [starts, ends] = [/^[\p{L}\p{N}]/u.test(text), /[\p{L}\p{N}\p{M}]$/u.test(text)]
  for (let at = said.indexOf(text); at >= 0; at = said.indexOf(text, at + 1)) {
    const end = at + text.length
    // Two units may be a single letter.
    const isLonger =
      (starts && /[\p{L}\p{N}\p{M}]$/u.test(said.slice(Math.max(0, at - 2), at))) ||
      (ends && /^[\p{L}\p{N}\p{M}]/u.test(said.slice(end, end + 2)))
    if (!isLonger) return true
  }
  return false
}

// Common interface labels and single words only count as the values of their fields.
export const soughtOf = (
  texts: readonly OwnText[],
  common: readonly string[]
): { sought: Sought[]; free: string[] } => {
  const sought: Sought[] = []
  const free: string[] = []
  for (const { place, text, key, mark } of texts) {
    const forms = [...new Set([text, text.replaceAll(/\r\n?/g, "\n")])]
    const words = hasWords(text)
    const isSentence =
      text.length >= LONG &&
      (words || /^(?:https|mailto):/.test(text)) &&
      !common.some((one) => one.includes(text))
    const isShortSentence =
      text.length < LONG &&
      words &&
      hasEnoughLetters(text) &&
      !common.some((one) => isAlone(one, text))
    if (mark || isSentence || isShortSentence) {
      const finds = (said: string) =>
        forms.some((form) => (mark || isSentence ? said.includes(form) : isAlone(said, form)))
      sought.push({ place, finds, findsInPath: finds })
    } else if (key !== undefined) {
      // As JSON, as a script writes it, or in the props of an island, where 0 is the kind of the value.
      const field = new RegExp(
        `(?<![\\w$-])(["'\`]?)${escaped(key)}\\1\\s*:\\s*(?:\\[0,\\s*)?(["'\`])(?:${forms.map(escaped).join("|")})\\2`
      )
      sought.push({ place, finds: (said) => field.test(said) })
    } else free.push(place)
  }
  return { sought, free }
}

/** Paths use phrases and marks, without field or standalone-value matches meant for file contents. */
export const filePathProblems = (path: string, sought: readonly Sought[]): string[] => {
  const decoded = unescapedAddress(path)
  return sought
    .filter(
      ({ findsInPath }) => findsInPath?.(path) || (decoded !== path && findsInPath?.(decoded))
    )
    .map(({ place }) => `${place}, in the file path`)
}

// Look close to the text for a delimiter, without scanning the rest of a long line again.
const AROUND = 200
const isWholeIn = (said: string, text: string): boolean => {
  for (let at = said.indexOf(text); at >= 0; at = said.indexOf(text, at + 1)) {
    const end = at + text.length
    const start = said.slice(Math.max(0, at - AROUND), at)
    const [before, after] = [start.trimEnd(), said.slice(end, end + AROUND).trimStart()]
    const [last = "", next = ""] = [before.at(-1), after[0]]
    const isString = last === next && /["'`]/.test(last)
    const isElement = last === ">" && next === "<"
    const isComment = before.endsWith("<!--") && after.startsWith("-->")
    const isBare = /<[a-z][^<>]*\s[\w:-]+=$/i.test(start) && /^[\s>]/.test(said.slice(end, end + 1))
    const isAlone =
      (last === "\0" || (before === "" && at <= AROUND)) &&
      (next === "\0" || (after === "" && said.length - end <= AROUND))
    if (isString || isElement || isComment || isBare || isAlone) return true
  }
  return false
}

// A line of robots.txt has no delimiter of its own, and its field has any case.
const SITEMAP_LINE = /(?:(?:^|\0)\uFEFF?|[\n\r])[ \t]*sitemap[ \t]*:([^\n\r\0]*)/gi
const withoutSpaces = (text: string): string => {
  const isSpace = (at: number) => text[at] === " " || text[at] === "\t"
  let [start, end] = [0, text.length]
  while (start < end && isSpace(start)) start += 1
  while (end > start && isSpace(end - 1)) end -= 1
  return text.slice(start, end)
}

/**
 * Finds the whole values that are the one of a Sitemap line, for a text as it was delivered and not for its
 * readings: an escape writes no line, field or comment. Only the value, once it is alone, is also read without them.
 */
export const sitemapSearch = (sought: readonly Sought[]) => {
  const byValue = new Map<string, Sought[]>()
  for (const one of sought) {
    if (one.value !== undefined) byValue.set(one.value, [...(byValue.get(one.value) ?? []), one])
  }
  return (said: string): ReadonlySet<Sought> => {
    const found = new Set<Sought>()
    if (byValue.size === 0) return found
    for (const [, line = ""] of said.matchAll(SITEMAP_LINE)) {
      const comment = line.indexOf("#")
      const value = withoutSpaces(comment === -1 ? line : line.slice(0, comment))
      // A text can have a "#" of its own, which is only the same when the whole line is.
      for (const form of [withoutSpaces(line), ...readings(value)]) {
        for (const one of byValue.get(form) ?? []) found.add(one)
      }
    }
    return found
  }
}

/** The addresses that the structure of the site repeats, after the texts of its interface and its content. */
export const SITE_ADDRESSES = [
  "https://alfredopetri.dev.br/pt-br",
  "https://github.com/alfredo-petri/portfolio",
] as const

/**
 * The common texts for the whole values. A longer address may have the one of a home in it, but the structure only
 * has the whole one in places that are proven. Where the interface or the content says it too, it stays.
 */
export const commonValues = (common: readonly string[], site: string): string[] => {
  const values = [...common]
  const homes = LOCALES.map((locale) => URL.parse(localizePath("home", locale), site)?.href)
  for (const address of SITE_ADDRESSES) {
    const at = homes.includes(address) ? values.lastIndexOf(address) : -1
    if (at !== -1) values.splice(at, 1)
  }
  return values
}

const isDistinctive = (text: string): boolean =>
  (/\p{L}/u.test(text) && hasEnoughLetters(text)) || /[\p{So}\p{Extended_Pictographic}]/u.test(text)

/** A distinctive standalone value counts too, unless shared by the interface or published content. */
export const withWholeValues = (
  sought: readonly Sought[],
  seo: readonly OwnText[],
  common: readonly string[]
): Sought[] =>
  sought.map((one) => {
    const text = seo.find(({ place }) => place === one.place)?.text.trim()
    if (text === undefined || one.finds(text) || !isDistinctive(text)) return one
    if (common.some((other) => other.trim() === text)) return one
    return { ...one, value: text, finds: (said) => one.finds(said) || isWholeIn(said, text) }
  })
