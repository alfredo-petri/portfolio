export const LOCALES = ["en", "pt-BR"] as const

export type Locale = (typeof LOCALES)[number]

export const DEFAULT_LOCALE: Locale = "en"

export const LOCALE_PREFIX: Record<Locale, string> = { en: "", "pt-BR": "/pt-br" }

/** New pages extend this union in their own specification. */
export type RouteId = "home"

const ROUTE_PATHS: Record<RouteId, Record<Locale, string>> = {
  home: { en: "/", "pt-BR": "/pt-br" },
}

export interface Alternate {
  readonly hreflang: Locale | "x-default"
  readonly href: string
}

export const isLocale = (value: string): value is Locale =>
  (LOCALES as readonly string[]).includes(value)

export const localizePath = (id: RouteId, locale: Locale): string => ROUTE_PATHS[id][locale]

export const localeFromPath = (pathname: string): Locale =>
  LOCALES.find((locale) => {
    const prefix = LOCALE_PREFIX[locale]
    return prefix !== "" && (pathname === prefix || pathname.startsWith(`${prefix}/`))
  }) ?? DEFAULT_LOCALE

export const alternates = (id: RouteId, site: URL): Alternate[] => [
  ...LOCALES.map((locale) => ({
    hreflang: locale,
    href: new URL(localizePath(id, locale), site).href,
  })),
  { hreflang: "x-default", href: new URL(localizePath(id, DEFAULT_LOCALE), site).href },
]
