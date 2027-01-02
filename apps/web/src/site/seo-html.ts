import { isDeepStrictEqual } from "node:util"

import { repeatedKeyPositions } from "../content/repeated-keys.ts"
import type { RouteId } from "../i18n/routes.ts"
import {
  allElements,
  attributeOf,
  locatedTags,
  onlyText,
  parsePage,
  shownElements,
} from "./html.ts"
import { homeAddressSpans, seoPlaces, type Span } from "./seo-output.ts"
import type { SeoTexts } from "./seo-texts.ts"

const WEB_SITE_FIELDS: readonly unknown[] = ["@context", "@type", "name", "url"]
/** The caller has validated a single JSON object without duplicate keys. Keep all other bytes. */
const withoutWebSiteFields = (script: string): string => {
  const parts: { at: Span; left: () => string }[] = []
  const tokens = /("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*")|"(?:[^"\\]|\\.)*"|[{}[\]]/gs
  let depth = 0
  for (const match of script.matchAll(tokens)) {
    const [token = "", key, value] = match
    if (token === "{" || token === "[") depth += 1
    else if (token === "}" || token === "]") depth -= 1
    else if (depth === 1 && key && value) {
      if (!WEB_SITE_FIELDS.includes(JSON.parse(key))) continue
      const end = match.index + token.length - 1
      parts.push({ at: [end - value.length + 2, end], left: () => "" })
    }
  }
  return withoutParts(script, parts)
}

/** Remove each proven position once. Partial overlaps cannot prove an exemption. */
export const withoutParts = (
  text: string,
  parts: readonly { readonly at: Span; readonly left: (written: string) => string }[]
): string => {
  let rest = ""
  let end = 0
  let last: Span = [0, 0]
  for (const { at, left } of parts.toSorted((one, other) => one.at[0] - other.at[0])) {
    const [start, stop] = at
    if (start === last[0] && stop === last[1]) continue
    if (start < end || stop < start) throw new Error("the places of the SEO overlap")
    rest += text.slice(end, start) + left(text.slice(start, stop))
    end = stop
    last = at
  }
  return rest + text.slice(end)
}

/** Leave the rest of the page available for both byte and interpreted searches. */
export const seoResidue = (html: string, seo: SeoTexts, route: RouteId, site: string): string =>
  withoutParts(html.replace(/^\uFEFF/, ""), [
    ...seoPlaces(html, seo, route, site).flatMap(({ name, isRight, at }) => {
      if (!isRight || !at) return []
      return [{ at, left: name === "WebSite" ? withoutWebSiteFields : () => "" }]
    }),
    ...(route === "home" ? homeAddressSpans(html, seo.locale, site) : []).map((at) => ({
      at,
      left: () => "",
    })),
  ])

const THEME_EXPORT = "ThemeToggle"
const THEME_ASSET = /^\/_astro\/ThemeToggle\.[\w-]+\.js$/
const RENDERER_ASSET = /^\/_astro\/client\.[\w-]+\.js$/
const THEME_FIELDS = ["label", "light", "dark", "system"] as const
type ThemeLabels = Readonly<Record<(typeof THEME_FIELDS)[number], string>>
const THEME_OPTS_NAME = 'opts="{&quot;name&quot;:&quot;'
const THEME_OPTS = `${THEME_OPTS_NAME}${THEME_EXPORT}&quot;,&quot;value&quot;:true}"`

/** Only the proven theme island's export and its exact directive options are interface metadata. */
export const withoutThemeMetadata = (html: string, theme: ThemeLabels): string => {
  if (!html.includes("astro-island")) return html
  const [found, ...others] = locatedTags(html, "astro-island")
  if (!found || found.duplicateAttributes || others.length > 0) return html
  const island = found.element
  if (attributeOf(island, "component-export") !== THEME_EXPORT) return html
  if (attributeOf(island, "client") !== "load" || attributeOf(island, "ssr") !== "") return html
  if (!THEME_ASSET.test(attributeOf(island, "component-url") ?? "")) return html
  if (!RENDERER_ASSET.test(attributeOf(island, "renderer-url") ?? "")) return html
  if (!/^[\w-]+$/.test(attributeOf(island, "uid") ?? "")) return html

  let parent = island.parentNode
  while (parent && "tagName" in parent && parent.tagName !== "header") parent = parent.parentNode
  if (!parent || !("tagName" in parent) || parent.parentNode?.nodeName !== "body") return html

  const labels = Object.fromEntries(THEME_FIELDS.map((field) => [field, [0, theme[field]]]))
  const props = attributeOf(island, "props") ?? ""
  try {
    if (!isDeepStrictEqual(JSON.parse(props), { labels: [0, labels] })) return html
    if (repeatedKeyPositions(props).length > 0) return html
  } catch {
    return html
  }
  const button = shownElements(island).find(({ tagName }) => tagName === "button")
  if (!button || attributeOf(button, "aria-label") !== theme.label) return html
  const location = island.sourceCodeLocation
  const exported = location?.attrs?.["component-export"]
  if (!location?.startTag || !exported) return html

  const parts = [{ at: [exported.startOffset, exported.endOffset] as const, left: () => "" }]
  const opts = location?.attrs?.["opts"]
  if (opts && html.slice(opts.startOffset, opts.endOffset) === THEME_OPTS) {
    const name = opts.startOffset + THEME_OPTS_NAME.length
    parts.push({ at: [name, name + THEME_EXPORT.length], left: () => "" })
  }
  return withoutParts(html, parts)
}

export const notFoundSeoProblems = (html: string, titles: readonly string[]): string[] => {
  const elements = allElements(parsePage(html))
  const textsOf = (tag: string) => elements.filter(({ tagName }) => tagName === tag).map(onlyText)
  const describes = elements.some(
    (element) =>
      (element.tagName === "meta" &&
        ["name", "property"].some((name) =>
          /^(?:description$|og:|twitter:)/i.test(attributeOf(element, name) ?? "")
        )) ||
      (element.tagName === "script" && attributeOf(element, "type") === "application/ld+json")
  )
  return [
    ...(isDeepStrictEqual(textsOf("title"), [titles.join(" · ")])
      ? []
      : ["the title of the interface"]),
    ...(isDeepStrictEqual(
      textsOf("h1").map((text) => text?.trim()),
      titles
    )
      ? []
      : ["the headings of the interface"]),
    ...(describes ? ["a description of another page"] : []),
  ]
}
