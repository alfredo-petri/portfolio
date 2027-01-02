import { repeatedKeyPositions } from "../content/repeated-keys.ts"
import { alternates, type Locale, LOCALES, localizePath, type RouteId } from "../i18n/routes.ts"
import {
  allElements,
  attributeOf,
  childElements,
  type HtmlElement,
  onlyText,
  parsePage,
  shownElements,
} from "./html.ts"
import type { SeoTexts } from "./seo-texts.ts"

interface Page {
  /** What describes the page is only read directly in its head. */
  readonly head: readonly HtmlElement[]
  readonly all: readonly HtmlElement[]
  readonly shown: readonly HtmlElement[]
  readonly locale: SeoTexts["locale"]
  readonly site: string
  readonly duplicated: (element: HtmlElement) => boolean
}
/** Where a text is written in the page, counted after its mark of encoding. */
export type Span = readonly [start: number, end: number]
interface Found {
  readonly text: unknown
  /** The attribute, the text of the element or the whole data script. */
  readonly at?: Span | undefined
}
interface Place {
  readonly name: string
  readonly field: keyof SeoTexts["home"]
  /** What the page has there, each time that the place appears. */
  readonly found: (page: Page) => Found[]
  /** The name of the site, which is the title of its home, also in a page with another title. */
  readonly ofSite?: true
}

const tagged = (elements: readonly HtmlElement[], tag: string): HtmlElement[] =>
  elements.filter(({ tagName }) => tagName === tag)

const textOf = (element: HtmlElement): Found => {
  const [first, last] = [element.childNodes[0], element.childNodes.at(-1)].map(
    (node) => node?.sourceCodeLocation
  )
  return {
    text: onlyText(element),
    at: first && last ? [first.startOffset, last.endOffset] : undefined,
  }
}

/**
 * What a meta says, by the attribute that gives it its meaning: Open Graph has its own. The same name in the
 * other attribute describes nothing, but some readers would take it, so it counts as a place without a text.
 */
const meta = (name: string): Place["found"] => {
  const [own, other] = name.startsWith("og:") ? ["property", "name"] : ["name", "property"]
  const has = (element: HtmlElement, key: string) =>
    attributeOf(element, key)?.toLowerCase() === name
  return ({ head, all, duplicated }) =>
    tagged(all, "meta").flatMap((element): Found[] => {
      // Count the other spelling and misplaced metas even when their text is common.
      if (has(element, other)) return [{ text: undefined }]
      if (!has(element, own)) return []
      if (!head.includes(element) || duplicated(element)) return [{ text: undefined }]
      const { startOffset, endOffset } = element.sourceCodeLocation?.attrs?.content ?? {}
      const at: Span | undefined =
        startOffset === undefined || endOffset === undefined ? undefined : [startOffset, endOffset]
      return [{ text: attributeOf(element, "content"), at }]
    })
}

const isWebSite = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && "@type" in value && value["@type"] === "WebSite"

/**
 * A nested WebSite or one in a second script makes the authorized position ambiguous, also when its type is one
 * of a list. The authorized one only has the single type that the page writes.
 */
const containsWebSite = (pending: unknown[]): boolean => {
  while (pending.length > 0) {
    const value = pending.pop()
    if (isWebSite(value)) return true
    if (typeof value === "object" && value !== null) {
      const types: unknown = "@type" in value ? value["@type"] : undefined
      if (Array.isArray(types) && types.includes("WebSite")) return true
      for (const child of Object.values(value)) pending.push(child)
    }
  }
  return false
}
const dataOf = (script: HtmlElement): unknown => {
  try {
    const text = onlyText(script) ?? ""
    const parsed: unknown = JSON.parse(text)
    return repeatedKeyPositions(text).length === 0 ? parsed : undefined
  } catch {
    return undefined
  }
}

const linked = (all: readonly HtmlElement[], relation: string): HtmlElement[] =>
  tagged(all, "link").filter((link) =>
    attributeOf(link, "rel")
      ?.toLowerCase()
      .split(/[ \t\n\f\r]+/)
      .includes(relation)
  )

/** The absolute address of a home, only from the origin that the build or the image was given. */
const homeAddress = (locale: Locale, site: string): string | undefined => {
  const url = URL.parse(localizePath("home", locale), site)
  return url?.protocol === "https:" || url?.protocol === "http:" ? url.href : undefined
}

const webSite = ({ all, head, locale, site, duplicated }: Page): Found[] => {
  const [canonical, ...others] = linked(all, "canonical")
  const expected = homeAddress(locale, site)
  if (
    expected === undefined ||
    !canonical ||
    others.length > 0 ||
    !head.includes(canonical) ||
    duplicated(canonical) ||
    attributeOf(canonical, "href") !== expected
  ) {
    return []
  }
  return tagged(all, "script").flatMap((script): Found[] => {
    if (attributeOf(script, "type") !== "application/ld+json") return []
    const data = dataOf(script)
    // Another reader could take a WebSite from what is not JSON, or from a key that is there twice.
    if (data === undefined) return [{ text: undefined }]
    if (!isWebSite(data)) return containsWebSite([data]) ? [{ text: undefined }] : []
    if (
      containsWebSite(Object.values(data)) ||
      !head.includes(script) ||
      duplicated(script) ||
      attributeOf(script, "src") !== undefined ||
      data["@context"] !== "https://schema.org" ||
      data.inLanguage !== locale ||
      data.url !== expected
    ) {
      return [{ text: undefined }]
    }
    const { at } = textOf(script)
    return [{ text: data.name, at }]
  })
}

/** The line of the footer, which has nothing else. */
const footerText = (footer: HtmlElement): Found => {
  const [line, ...others] = shownElements(footer)
  const loose = footer.childNodes.some((node) => "value" in node && node.value.trim() !== "")
  return line?.tagName === "p" && others.length === 0 && !loose ? textOf(line) : { text: undefined }
}

const PLACES: readonly Place[] = [
  { name: "h1", field: "heading", found: ({ shown }) => tagged(shown, "h1").map(textOf) },
  { name: "title", field: "title", found: ({ head }) => tagged(head, "title").map(textOf) },
  { name: "og:site_name", field: "title", found: meta("og:site_name"), ofSite: true },
  { name: "og:title", field: "title", found: meta("og:title") },
  { name: "twitter:title", field: "title", found: meta("twitter:title") },
  {
    name: "WebSite",
    field: "title",
    found: webSite,
  },
  {
    name: "the footer",
    field: "title",
    found: ({ shown }) => tagged(shown, "footer").map(footerText),
    ofSite: true,
  },
  { name: "description", field: "description", found: meta("description") },
  { name: "og:description", field: "description", found: meta("og:description") },
  { name: "twitter:description", field: "description", found: meta("twitter:description") },
]

/** HTML has a single kind of line break. A data script keeps the ones of its texts. */
const asRead = (text: string, name: string): string =>
  name === "WebSite" ? text : text.replaceAll(/\r\n?/g, "\n")

export interface SeoPlace {
  readonly name: string
  readonly field: keyof SeoTexts["home"]
  /** It has, once and alone, the text that it should. */
  readonly isRight: boolean
  readonly at: Span | undefined
}

const readPage = (html: string, locale: Locale, site: string): Page => {
  const duplicates: number[] = []
  const document = parsePage(html, (offset) => duplicates.push(offset))
  const all = allElements(document)
  const head = tagged(all, "head").flatMap(childElements)
  const duplicated = (element: HtmlElement) => {
    const tag = element.sourceCodeLocation?.startTag
    return tag !== undefined && duplicates.some((at) => at >= tag.startOffset && at < tag.endOffset)
  }
  return { head, all, shown: shownElements(document), locale, site, duplicated }
}

/** Each place of a generated page that has a text of the SEO, and whether it is the one of its content. */
export const seoPlaces = (
  html: string,
  { home, locale }: SeoTexts,
  route: RouteId,
  site: string
): SeoPlace[] => {
  const page = readPage(html, locale, site)
  return PLACES.filter(({ ofSite }) => route === "home" || ofSite).map(({ name, field, found }) => {
    const [first, ...more] = found(page)
    const isRight = more.length === 0 && first?.text === asRead(home[field], name)
    return { name, field, isRight, at: first?.at }
  })
}

/**
 * The attributes with the addresses that the head of a home has to say, each by its meaning and its value. One
 * that is twice, misplaced or ambiguous is no such place. None is required here, and nothing else is exempt.
 */
export const homeAddressSpans = (html: string, locale: Locale, site: string): Span[] => {
  const own = homeAddress(locale, site)
  if (own === undefined) return []
  const { all, head, duplicated } = readPage(html, locale, site)
  const only = (
    [element, ...others]: readonly HtmlElement[],
    attribute: string,
    address: string,
    isPlain: (element: HtmlElement) => boolean
  ): Span[] => {
    if (!element || others.length > 0 || !head.includes(element) || duplicated(element)) return []
    if (!isPlain(element) || attributeOf(element, attribute) !== address) return []
    const at = element.sourceCodeLocation?.attrs?.[attribute]
    return at ? [[at.startOffset, at.endOffset]] : []
  }
  const says = (element: HtmlElement, name: string, value: string) =>
    attributeOf(element, name)?.toLowerCase() === value
  const homes = Object.fromEntries(LOCALES.map((one) => [one, localizePath("home", one)]))
  const translations = alternates(homes, new URL(site)).flatMap(({ hreflang, href }) =>
    only(
      linked(all, "alternate").filter((link) => says(link, "hreflang", hreflang.toLowerCase())),
      "href",
      href,
      (link) => says(link, "rel", "alternate") && attributeOf(link, "hreflang") === hreflang
    )
  )
  const openGraph = tagged(all, "meta").filter((element) =>
    ["property", "name"].some((name) => says(element, name, "og:url"))
  )
  return [
    ...only(linked(all, "canonical"), "href", own, (link) => says(link, "rel", "canonical")),
    ...translations,
    ...only(openGraph, "content", own, (element) => attributeOf(element, "name") === undefined),
  ]
}

/**
 * The places of a generated page that do not have, once and alone, the text that they should. A page may import
 * the right files and show another text of them, and only its HTML tells. No text is said.
 */
export const seoProblems = (html: string, seo: SeoTexts, route: RouteId, site: string): string[] =>
  seoPlaces(html, seo, route, site)
    .filter(({ isRight }) => !isRight)
    .map(({ name, field }) => `the ${field} in ${name}`)
