import { type Equivalents, LOCALES, ROUTE_IDS, type SitePages } from "../i18n/routes.ts"

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?>'
const SITEMAP_NAMESPACES =
  'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" ' +
  'xmlns:news="http://www.google.com/schemas/sitemap-news/0.9" ' +
  'xmlns:xhtml="http://www.w3.org/1999/xhtml" ' +
  'xmlns:image="http://www.google.com/schemas/sitemap-image/1.1" ' +
  'xmlns:video="http://www.google.com/schemas/sitemap-video/1.1"'

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")

export const sitemapIndex = (site: URL): string =>
  `${XML_HEADER}<sitemapindex ${SITEMAP_NAMESPACES}><sitemap><loc>${escapeXml(
    new URL("sitemap-0.xml", site).href
  )}</loc></sitemap></sitemapindex>`

const pageEntries = (site: URL, equivalents: Equivalents): string => {
  const versions = LOCALES.flatMap((locale) => {
    const path = equivalents[locale]
    return path === undefined ? [] : [{ locale, href: escapeXml(new URL(path, site).href) }]
  })
  const alternates =
    versions.length > 1
      ? versions
          .map(
            ({ locale, href }) =>
              `<xhtml:link rel="alternate" hreflang="${locale}" href="${href}"/>`
          )
          .join("")
      : ""
  return versions.map(({ href }) => `<url><loc>${href}</loc>${alternates}</url>`).join("")
}

export const sitemap = (site: URL, pages: SitePages): string =>
  `${XML_HEADER}<urlset ${SITEMAP_NAMESPACES}>${ROUTE_IDS.map((id) =>
    pageEntries(site, pages[id])
  ).join("")}</urlset>`
