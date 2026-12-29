export const LOCALES = ["en", "pt-BR"] as const

export type Locale = (typeof LOCALES)[number]

export const DEFAULT_LOCALE: Locale = "en"

export const LOCALE_PREFIX: Record<Locale, string> = { en: "", "pt-BR": "/pt-br" }

export const ROUTE_IDS = ["home", "about", "experience", "projects", "blog", "contact"] as const

export type RouteId = (typeof ROUTE_IDS)[number]

/** Registering a path does not publish the page: `src/content/pages.ts` decides that. */
const ROUTE_PATHS: Record<RouteId, Record<Locale, string>> = {
  home: { en: "/", "pt-BR": "/pt-br" },
  about: { en: "/about", "pt-BR": "/pt-br/sobre" },
  experience: { en: "/experience", "pt-BR": "/pt-br/experiencia" },
  projects: { en: "/projects", "pt-BR": "/pt-br/projetos" },
  blog: { en: "/blog", "pt-BR": "/pt-br/blog" },
  contact: { en: "/contact", "pt-BR": "/pt-br/contato" },
}

/** Published paths of the same page, post or item; a language without a version is absent. */
export type Equivalents = Readonly<Partial<Record<Locale, string>>>

/** Published versions of each page: header, language switcher, SEO and sitemap all read it. */
export type SitePages = Readonly<Record<RouteId, Equivalents>>

/** A post is a route identified by its publication ID, with one slug per published language. */
export interface PostRoute {
  readonly id: string
  readonly slugs: Readonly<Partial<Record<Locale, string>>>
}

export interface Alternate {
  readonly hreflang: Locale | "x-default"
  readonly href: string
}

export const isLocale = (value: string): value is Locale =>
  (LOCALES as readonly string[]).includes(value)

export const otherLocale = (locale: Locale): Locale => (locale === "en" ? "pt-BR" : "en")

export const localizePath = (id: RouteId, locale: Locale): string => ROUTE_PATHS[id][locale]

export const localizePostPath = (slug: string, locale: Locale): string =>
  `${localizePath("blog", locale)}/${encodeURIComponent(slug)}`

export const localeFromPath = (pathname: string): Locale =>
  LOCALES.find((locale) => {
    const prefix = LOCALE_PREFIX[locale]
    return prefix !== "" && (pathname === prefix || pathname.startsWith(`${prefix}/`))
  }) ?? DEFAULT_LOCALE

export const postEquivalents = ({ slugs }: PostRoute): Equivalents =>
  Object.fromEntries(
    LOCALES.flatMap((locale) => {
      const slug = slugs[locale]
      return slug === undefined ? [] : [[locale, localizePostPath(slug, locale)]]
    })
  )

/** Absolute `hreflang` links of the published versions; `x-default` needs an English one. */
export const alternates = (equivalents: Equivalents, site: URL): ReadonlyArray<Alternate> => {
  const published = LOCALES.flatMap((locale) => {
    const path = equivalents[locale]
    return path === undefined ? [] : [{ hreflang: locale, href: new URL(path, site).href }]
  })
  const fallback = published.find(({ hreflang }) => hreflang === DEFAULT_LOCALE)
  return fallback ? [...published, { hreflang: "x-default", href: fallback.href }] : published
}
