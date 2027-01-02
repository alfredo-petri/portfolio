// Whose each text of the pages is (Spec 005, CA-48): the ones of the site and the invented ones, and how to find
// them in what a file or a program says, however it writes them. Whatever is found is only told by a place, which
// has words of the contracts, numbers and nothing that was read. It imports no package: the runner of the tests
// also uses it in the jobs that install nothing.
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { TEST_CONTENT_SENTINEL } from "../apps/web/src/content/origin.ts"
import type { SiteContent } from "../apps/web/src/content/schema.ts"
import {
  hasEnoughLetters,
  hasWords,
  LONG,
  type OwnText,
  SITE_ADDRESSES,
  sitemapSearch,
  type Sought,
  textLeaves,
} from "../apps/web/src/content/text-matches.ts"
import {
  readings,
  unescapedAddress,
  unescapedMarkup,
} from "../apps/web/src/content/text-readings.ts"
import { type Locale, LOCALES } from "../apps/web/src/i18n/routes.ts"
import {
  DATA_URL_PROBLEM,
  dataUrlsIn,
  fragmentStartIn,
  inspectDataUrls,
  isDataUrlProblem,
  type UrlContext,
  type UrlPlace,
  writtenDataUrlsIn,
  type WrittenUrl,
} from "../apps/web/src/site/data-urls.ts"
import { TEST_SEO_SENTINEL } from "../apps/web/src/site/seo-origin.ts"
import type { SiteSeo } from "../apps/web/src/site/seo-texts.ts"
import {
  inlineMapsIn,
  inspectSourceMaps,
  isSourceMapProblem,
  looksLikeSourceMap,
  SOURCE_MAP_PROBLEM,
} from "../apps/web/src/site/source-maps.ts"

export {
  isAlone,
  type OwnText,
  type Sought,
  soughtOf,
} from "../apps/web/src/content/text-matches.ts"
export { readings } from "../apps/web/src/content/text-readings.ts"

export type Source = "site" | "test"
export type Origin = { source: Source; seo: SiteSeo; content: SiteContent }

export const MARKS: readonly OwnText[] = [
  { place: "the mark of the test content", text: TEST_CONTENT_SENTINEL, mark: true },
  { place: "the mark of the test SEO", text: TEST_SEO_SENTINEL, mark: true },
]

export const seoTexts = ({ source, seo }: Pick<Origin, "source" | "seo">): OwnText[] =>
  LOCALES.flatMap((locale) =>
    (["heading", "title", "description"] as const).map((field) => ({
      key: field,
      place: `${source} SEO ${locale} ${field}`,
      text: seo[locale].home[field],
    }))
  )

// Names of things, dates and addresses inside the site, which any program may have as well.
const LABELS = ["id", "slug", "kind", "type", "key", "start", "end"]

// Only for a content that passed its schema: every key is then a word of the contract.
export const contentTexts = ({
  source,
  content,
}: Pick<Origin, "source" | "content">): OwnText[] => {
  const visit = (value: unknown, place: string, key?: string): OwnText[] => {
    if (typeof value === "string") return [{ place, text: value, ...(key ? { key } : {}) }]
    if (Array.isArray(value)) {
      return value.flatMap((item, index) => visit(item, `${place} item ${index + 1}`))
    }
    if (typeof value !== "object" || value === null) return []
    return Object.entries(value).flatMap(([key, item]) => {
      if (LABELS.includes(key)) return []
      const field = `${place} ${key}`
      if (key !== "stack" && key !== "technologies") return visit(item, field, key)
      if (!Array.isArray(item)) return []
      return item.flatMap((text: unknown, index): OwnText[] => {
        if (typeof text !== "string" || !hasWords(text)) return []
        if (text.length < LONG && !hasEnoughLetters(text)) return []
        return [{ place: `${field} item ${index + 1}`, text, technology: true }]
      })
    })
  }
  return visit(content, `${source} content`)
}

export const catalogOf = (root: string, locale: Locale): unknown =>
  JSON.parse(readFileSync(join(root, `apps/web/src/i18n/messages/${locale}.json`), "utf8"))

// What every image says, whatever its content: the interface, the address of the site and the one of its
// source, which is in the labels.
export const commonTexts = (root: string): string[] => {
  const messages = LOCALES.flatMap((locale) => textLeaves(catalogOf(root, locale)))
  return [...messages, ...SITE_ADDRESSES]
}

// The start of a run of these letters may be of what is before it, so each of the four is tried.
const base64In = (text: string): string[] => {
  const runs = text.match(/[\w+/-]{24,}/g) ?? []
  if (runs.length === 0) return []
  return [0, 1, 2, 3].map((moved) =>
    runs.map((run) => Buffer.from(run.slice(moved), "base64").toString("utf8")).join("\n")
  )
}

// The text without its URLs, each one by its place. Everything around them stays as it was.
const withoutUrls = (
  text: string,
  urls: Iterable<{ readonly start: number; readonly end: number }>
): string => {
  const pieces: string[] = []
  let previous = 0
  for (const { start, end } of urls) {
    // One reading can find a URL inside of what another one takes for a single URL.
    if (start >= previous) pieces.push(text.slice(previous, start))
    previous = Math.max(previous, end)
  }
  return [...pieces, text.slice(previous)].join(" ")
}

type TextSurface = {
  text: Buffer | string
  wholeValue?: boolean
  rawHtml?: true
  isAttribute?: true
  urlContext?: UrlContext
} & UrlPlace

/**
 * An artifact may have raw bytes, interpreted values, or multiple NUL-delimited layer members. The surfaces of a page
 * come together, each one after the bytes that write it: their maps are all read before the first of their URLs.
 */
export const placesInValues = (
  surfaces: Iterable<TextSurface | readonly TextSurface[]>,
  sought: readonly Sought[]
): string[] => {
  const found = new Set<Sought>()
  let mapProblem = false
  let dataProblem = false
  const readUrl = inspectDataUrls()
  const inSitemapLines = sitemapSearch(sought)
  const note = (text: string) => {
    if (found.size === sought.length) return
    for (const word of inSitemapLines(text)) found.add(word)
    const forms = readings(text)
    for (const word of sought) if (!found.has(word) && forms.some(word.finds)) found.add(word)
  }
  const maps = inspectSourceMaps(note, undefined, undefined, note)
  const readExplicit = (urls: readonly WrittenUrl[], place: UrlPlace) => {
    if (dataProblem) return
    try {
      for (const url of urls) for (const bytes of readUrl(url, place)) note(bytes.toString("utf8"))
    } catch (error) {
      if (!isDataUrlProblem(error)) throw error
      dataProblem = true
    }
  }

  /** Reads the maps of a file, and gives what is left to do with it. */
  const withMapsRead = (
    file: string,
    {
      wholeValue = false,
      rawHtml,
      isAttribute,
      shownBy,
      writes,
      urlContext,
    }: Omit<TextSurface, "text">
  ) => {
    let outsideMaps = file
    let represented = rawHtml === true
    if (!rawHtml) {
      // The fragment of a URL has no directive, so it stays as the page shows it.
      const end = isAttribute ? fragmentStartIn(file) : file.length
      const inline = inlineMapsIn(file.slice(0, end))
      outsideMaps = inline.residue + file.slice(end)
      try {
        represented = !mapProblem && maps.possibleMap(file)
        if (!represented) maps.inline(inline, !mapProblem)
      } catch (error) {
        if (!isSourceMapProblem(error)) throw error
        mapProblem = true
      }
    }
    const wasRefused = mapProblem
    return () => {
      // The maps in the bytes of a page are the ones of its values, which were all read by now. However its text
      // starts, a page is no map itself.
      const refusedMap = !rawHtml && wasRefused && looksLikeSourceMap(file)
      if (represented || refusedMap) {
        outsideMaps = maps.withoutRepresentedMaps(outsideMaps, rawHtml ? "page" : undefined)
      }
      note(wholeValue ? outsideMaps.trim() : outsideMaps)
      if (refusedMap) return

      // Both readings of a URL come before the general search, which does not see a read or refused one again.
      const urls = writtenDataUrlsIn(outsideMaps, wholeValue, urlContext)
      readExplicit(urls, { shownBy, writes })
      // Keep the existing single non-recursive pass on unrelated Base64 carriers.
      const other = withoutUrls(outsideMaps, urls)
      for (const form of base64In(other)) note(form)
      const normalized = unescapedAddress(unescapedMarkup(other))
      if (normalized !== other) {
        const rest = withoutUrls(normalized, dataUrlsIn(normalized, wholeValue))
        for (const form of base64In(rest)) note(form)
      }
    }
  }
  const filesOf = ({ text }: TextSurface): string[] =>
    text
      .toString()
      .split("\0")
      .filter((file) => file !== "")
  for (const surface of surfaces) {
    if ("text" in surface) {
      for (const file of filesOf(surface)) withMapsRead(file, surface)()
      continue
    }
    const pending = surface.flatMap((one) => filesOf(one).map((file) => withMapsRead(file, one)))
    for (const finish of pending) finish()
  }
  const places = sought.filter((word) => found.has(word)).map(({ place }) => place)
  if (mapProblem) places.push(SOURCE_MAP_PROBLEM)
  if (dataProblem) places.push(DATA_URL_PROBLEM)
  return places
}

export const placesIn = (said: Buffer | string, sought: readonly Sought[]): string[] =>
  placesInValues([{ text: said }], sought)
