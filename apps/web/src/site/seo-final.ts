import { sha256 } from "../content/consumed.ts"
import {
  commonValues,
  filePathProblems,
  sitemapSearch,
  soughtOf,
  withWholeValues,
} from "../content/text-matches.ts"
import { readings } from "../content/text-readings.ts"
import { LOCALES, type Locale, type RouteId, type SitePages } from "../i18n/routes.ts"
import {
  DATA_URL_PROBLEM,
  fragmentStartIn,
  inspectDataUrls,
  isDataUrlProblem,
  type UrlContext,
  type UrlPlace,
  urlPage,
  writtenDataUrlsIn,
} from "./data-urls.ts"
import { type DiscoveryFile, withoutDiscoveryAddresses } from "./discovery-files.ts"
import { htmlSearchValues } from "./html.ts"
import { notFoundSeoProblems, seoResidue, withoutThemeMetadata } from "./seo-html.ts"
import { type SeoDigests, TEST_SEO_SENTINEL } from "./seo-origin.ts"
import { seoProblems } from "./seo-output.ts"
import type { SiteSeo } from "./seo-texts.ts"
import {
  inlineMapsIn,
  inspectSourceMaps,
  isSourceMapProblem,
  SOURCE_MAP_PROBLEM,
} from "./source-maps.ts"

export type FinalArtifact =
  | { kind: "html"; locale?: undefined; notFound?: true }
  | { kind: "html"; locale: Locale; route: RouteId }
  | { kind: "file"; discovery: DiscoveryFile; pages: SitePages }
  | { kind: "file" | "map"; discovery?: undefined }

type Inputs = {
  site: string
  texts: SiteSeo
  digests: readonly SeoDigests[]
  common: readonly string[]
  notFoundTitles: readonly string[]
  theme?: Readonly<Record<Locale, Parameters<typeof withoutThemeMetadata>[1]>>
}

const COMPLETE = "a complete SEO input"

/** The last check uses only values and digests already accepted by this build. */
export const finalSeoCheck = ({ site, texts, digests, common, notFoundTitles, theme }: Inputs) => {
  const hashes = new Set(digests.flatMap((record) => Object.values(record)))
  const fields = LOCALES.flatMap((locale) =>
    Object.entries(texts[locale].home).map(([key, text]) => ({
      key,
      text,
      place: `${locale} SEO ${key}`,
    }))
  )
  const words = soughtOf(
    [...fields, { place: "the mark of the test SEO", text: TEST_SEO_SENTINEL, mark: true }],
    common
  ).sought
  const sought = withWholeValues(words, fields, commonValues(common, site))
  const inSitemapLines = sitemapSearch(sought)

  const artifactProblems = (bytes: Buffer, artifact: FinalArtifact): string[] => {
    const problems = new Set<string>()
    const found = new Set<string>()
    let mapProblem = false
    let dataProblem = false
    const readUrl = inspectDataUrls()
    const inlineResidues = new Map<string, string>()
    const checkBytes = (source: Buffer | string) => {
      if (hashes.has(sha256(source))) problems.add(COMPLETE)
    }
    const checkText = (source: string) => {
      for (const { place } of inSitemapLines(source)) found.add(place)
      // NUL ends a text, so no escape goes through it, and each one around it is read.
      const forms = source.split("\0").flatMap(readings)
      for (const { place, finds } of sought) {
        if (!found.has(place) && forms.some(finds)) found.add(place)
      }
    }
    const checkData = (
      source: string,
      visit: (text: string) => void,
      wholeValue = false,
      place: UrlPlace & { urlContext?: UrlContext } = {}
    ) => {
      if (dataProblem) return
      try {
        for (const written of writtenDataUrlsIn(source, wholeValue, place.urlContext)) {
          for (const decoded of readUrl(written, place)) {
            checkBytes(decoded)
            visit(decoded.toString("utf8"))
          }
        }
      } catch (error) {
        if (!isDataUrlProblem(error)) throw error
        dataProblem = true
      }
    }
    const checkSource = (source: string, original?: Buffer) => {
      checkBytes(original ?? source)
      checkText(source)
    }
    const maps = inspectSourceMaps(checkSource, undefined, checkBytes, checkText)
    const checkMap = (inspect: () => void) => {
      if (mapProblem) return
      try {
        inspect()
      } catch (error) {
        if (!isSourceMapProblem(error)) throw error
        mapProblem = true
      }
    }
    const checkInlineMaps = (source: string) => {
      if (!source.includes("sourceMappingURL")) return source
      const checked = inlineResidues.get(source)
      if (checked !== undefined) return checked
      const inline = inlineMapsIn(source)
      inlineResidues.set(source, inline.residue)
      if (mapProblem) maps.inline(inline, false)
      else checkMap(() => maps.inline(inline))
      return inline.residue
    }
    /** The fragment of a URL has no directive, so it stays as the page shows it. */
    const checkValueMaps = (value: string, isAttribute = false) => {
      const end = isAttribute ? fragmentStartIn(value) : value.length
      return checkInlineMaps(value.slice(0, end)) + value.slice(end)
    }
    const checkDecoded = (text: string) => checkText(checkInlineMaps(text))
    const scanFile = (source: string) => {
      const residue = checkInlineMaps(source)
      checkText(residue)
      checkData(residue, checkDecoded)
    }
    const scanPage = (html: string) => {
      // Every map comes before the bytes that may write it again, and those before the URLs that they explain.
      const members = html.split("\0").map((member) => {
        const page = urlPage()
        const values = [...htmlSearchValues(member, page)]
        for (const { text: value, rawHtml, isAttribute } of values) {
          if (!rawHtml) checkText(checkValueMaps(value, isAttribute).trim())
        }
        return { member, page, values }
      })
      const residue = maps.withoutRepresentedMaps(html, "page")
      checkText(residue)
      // Each page only explains what it shows, and NUL ends it.
      for (const { member, page, values } of members) {
        const own = members.length === 1 ? residue : maps.withoutRepresentedMaps(member, "page")
        checkData(own, checkDecoded, false, { writes: page, urlContext: "page" })
        for (const { text: value, rawHtml, isAttribute, ...place } of values) {
          const rest = rawHtml
            ? maps.withoutRepresentedMaps(value, "page")
            : checkValueMaps(value, isAttribute)
          if (rawHtml) checkText(rest.trim())
          checkData(rest, checkDecoded, true, place)
        }
      }
    }

    checkBytes(bytes)
    let text = bytes.toString("utf8")
    if (artifact.kind === "map") {
      checkMap(() => maps.serialized(bytes))
      // Walk inline directives from decoded sources, not from their escaped JSON representation.
      const residue = maps.withoutRepresentedMaps(text)
      checkText(residue)
      if (!mapProblem) checkData(residue, checkText)
    } else {
      if (artifact.kind === "html") {
        let validUtf8 = true
        try {
          text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
        } catch {
          validUtf8 = false
          problems.add("page is not UTF-8")
        }
        if (validUtf8 && artifact.locale) {
          const { locale, route } = artifact
          for (const problem of seoProblems(text, texts[locale], route, site)) problems.add(problem)
          try {
            text = seoResidue(text, texts[locale], route, site)
            if (theme) text = withoutThemeMetadata(text, theme[locale])
          } catch {
            problems.add("the places of the SEO could not be safely checked")
          }
        } else if ("notFound" in artifact && artifact.notFound) {
          for (const problem of notFoundSeoProblems(text, notFoundTitles)) problems.add(problem)
        }
        scanPage(text)
      } else {
        if (artifact.discovery) {
          const { discovery, pages } = artifact
          text = withoutDiscoveryAddresses(discovery, bytes, site, pages) ?? text
        }
        scanFile(text)
      }
    }
    for (const { place } of sought) if (found.has(place)) problems.add(place)
    if (mapProblem) problems.add(SOURCE_MAP_PROBLEM)
    if (dataProblem) problems.add(DATA_URL_PROBLEM)
    return [...problems]
  }
  return { artifactProblems, pathProblems: (path: string) => filePathProblems(path, sought) }
}
