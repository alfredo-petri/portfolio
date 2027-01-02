import { resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"

import type { Locale } from "../i18n/routes.ts"
import { onlyText, parsePage, shownElements } from "../site/html.ts"
import type { SiteSeo } from "../site/seo-texts.ts"

export { seoResidue, withoutParts } from "../site/seo-html.ts"

/** The files that only the image with test content is built from. */
export const TEST_SEO = resolve(import.meta.dirname, "../../test/seo")

const inventedHome = (source: string, locale: Locale) => ({
  heading: `Invented ${source} heading in ${locale}`,
  title: `Invented ${source} title in ${locale}`,
  description: `Invented ${source} description in ${locale}`,
})

/** Texts that say whose they are, so that one in the place of another is noticed. */
export const inventedSeo = (source = "site"): SiteSeo => ({
  en: { locale: "en", home: inventedHome(source, "en") },
  "pt-BR": { locale: "pt-BR", home: inventedHome(source, "pt-BR") },
})

export const seoFilesOf = (seo: SiteSeo): Record<Locale, string> => ({
  en: `${JSON.stringify(seo.en, null, 2)}\n`,
  "pt-BR": `${JSON.stringify(seo["pt-BR"], null, 2)}\n`,
})

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
/** The same bytes as another writer could give them: a browser ignores the bits that the last one leaves. */
export const withSpareBits = (encoded: string): string => {
  const changed = encoded.replace(
    /(.)(=+)$/,
    (_, last: string, padding: string) => `${BASE64.charAt(BASE64.indexOf(last) + 1)}${padding}`
  )
  if (changed === encoded) throw new Error("the last byte leaves no spare bits")
  return changed
}

const shownTexts = (html: string, tag: string): (string | undefined)[] =>
  shownElements(parsePage(html))
    .filter(({ tagName }) => tagName === tag)
    .map(onlyText)

/**
 * What each heading of a home is: its own or another. A failure that shows them never writes the text of the
 * page. Another kind of page may have the same words, so this does not say which page it is.
 */
export const headingsOf = (html: string, own: string): string[] => {
  // HTML has a single kind of line break.
  const shown = own.replaceAll(/\r\n?/g, "\n")
  return shownTexts(html, "h1").map((text) => (text === shown ? "its own" : "another one"))
}

/**
 * Whether a page is the one that is not found, which is only of the interface: its title and its headings are
 * the `titles` of the catalogs, in the order of the languages. No text of a content decides it.
 */
export const isNotFoundPage = (html: string, titles: readonly string[]): boolean =>
  isDeepStrictEqual(shownTexts(html, "title"), [titles.join(" · ")]) &&
  isDeepStrictEqual(
    shownTexts(html, "h1").map((text) => text?.trim()),
    titles
  )

/** Where a home has each of its texts: the head, the data block, the page and its footer. */
const DESTINATIONS = {
  heading: [["", "</h1>"]],
  title: [
    ["<title>", "</title>"],
    ['<meta property="og:site_name" content="', '">'],
    ['<meta property="og:title" content="', '">'],
    ['<meta name="twitter:title" content="', '">'],
    ['"@type":"WebSite","name":"', '",'],
    ["", "</p></footer>"],
  ],
  description: [
    ['<meta name="description" content="', '">'],
    ['<meta property="og:description" content="', '">'],
    ['<meta name="twitter:description" content="', '">'],
  ],
} as const

/**
 * The HTML of a home with a name in the place of each of its texts, to compare it with the one of the other
 * content. Nothing else changes, and a text that is not once in each of its places, or that is anywhere else,
 * is an error that does not say it. Only for texts that HTML does not escape.
 */
export const withoutSeo = (html: string, { home }: SiteSeo[Locale]): string => {
  let rest = html
  for (const field of ["heading", "title", "description"] as const) {
    for (const [start, end] of DESTINATIONS[field]) {
      const parts = rest.split(`${start}${home[field]}${end}`)
      if (parts.length !== 2) {
        throw new Error(`the ${field} is ${parts.length - 1} times in ${start || end}`)
      }
      rest = parts.join(`${start}{${field}}${end}`)
    }
    if (rest.includes(home[field])) throw new Error(`the ${field} is in another place too`)
  }
  return rest
}
