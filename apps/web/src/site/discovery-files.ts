import type { SitePages } from "../i18n/routes.ts"
import { sitemap } from "../server/sitemap.ts"

/** What a build writes at the root of its client for whoever looks for its pages. */
export const DISCOVERY_FILES = ["sitemap-0.xml", "sitemap-index.xml", "robots.txt"] as const
export type DiscoveryFile = (typeof DISCOVERY_FILES)[number]

const LOCATION = /<loc>([^<]*)/
const locationOf = (entry: string): string => LOCATION.exec(entry)?.[1] ?? ""

/** The server has the same entries, by page. @astrojs/sitemap orders all of them by address. */
const builtSitemap = (site: URL, pages: SitePages): string => {
  const [head = "", ...parts] = sitemap(site, pages).split(/(?=<url>|<\/urlset>)/)
  const entries = parts
    .slice(0, -1)
    .sort((one, other) => locationOf(one).localeCompare(locationOf(other), "en", { numeric: true }))
  return [head, ...entries, ...parts.slice(-1)].join("")
}

/** The whole text of each file, as an indexed build of this origin and of these pages writes it. */
export const discoveryFile = (
  name: DiscoveryFile,
  site: string,
  pages: SitePages
): string | undefined => {
  const origin = URL.parse(site)
  if (origin?.protocol !== "https:" && origin?.protocol !== "http:") return undefined
  if (name === "sitemap-0.xml") return builtSitemap(origin, pages)
  const address = (file: DiscoveryFile) => new URL(file, origin).href
  return name === "robots.txt"
    ? `User-agent: *\nAllow: /\n\nSitemap: ${address("sitemap-index.xml")}\n`
    : '<?xml version="1.0" encoding="UTF-8"?>' +
        '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
        `<sitemap><loc>${address("sitemap-0.xml")}</loc></sitemap></sitemapindex>`
}

// Only for a text that was written here, where each of these starts an address.
const ADDRESSES = /(?<=<loc>|href="|^Sitemap: )[^<"\n]+/gm

/**
 * A file of discovery without the addresses that it has to say, for the search of everything else in it. Its
 * name proves nothing: with any other byte, it is a file like the others, and there is no such text.
 */
export const withoutDiscoveryAddresses = (
  name: DiscoveryFile,
  bytes: Uint8Array,
  site: string,
  pages: SitePages
): string | undefined => {
  const written = discoveryFile(name, site, pages)
  if (written === undefined || !Buffer.from(written).equals(bytes)) return undefined
  return written.replaceAll(ADDRESSES, "")
}
