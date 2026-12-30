import {
  type Equivalents,
  type Locale,
  LOCALES,
  localizePath,
  ROUTE_IDS,
  type RouteId,
  type SitePages,
} from "../i18n/routes.ts"
import type { SiteContent } from "./schema.ts"

/** Routes with a page in `src/pages`. Without one, content alone must not create a link. */
const BUILT_ROUTES: readonly RouteId[] = ["home"]

const hasContent: Record<RouteId, (content: SiteContent, locale: Locale) => boolean> = {
  home: () => true,
  about: ({ profile }, locale) => Boolean(profile[locale]?.biography?.length),
  experience: ({ experience }, locale) => experience.some(({ text }) => text[locale] !== null),
  projects: ({ projects }, locale) => projects.some(({ text }) => text[locale] !== null),
  // Posts are not files of the build: the static site has no blog.
  blog: () => false,
  contact: ({ site }, locale) => Boolean(site.channels[locale]?.length),
}

export const sitePages = (
  content: SiteContent,
  routes: readonly RouteId[] = BUILT_ROUTES
): SitePages => {
  const versions = (id: RouteId): Equivalents =>
    Object.fromEntries(
      LOCALES.filter((locale) => routes.includes(id) && hasContent[id](content, locale)).map(
        (locale) => [locale, localizePath(id, locale)]
      )
    )
  return {
    home: versions("home"),
    about: versions("about"),
    experience: versions("experience"),
    projects: versions("projects"),
    blog: versions("blog"),
    contact: versions("contact"),
  }
}

export interface NavigationLink {
  readonly id: RouteId
  readonly href: string
}

/** Published pages of the language, in registry order. The home link is always there. */
export const navigationLinks = (pages: SitePages, locale: Locale): NavigationLink[] =>
  ROUTE_IDS.flatMap((id) => {
    const href = pages[id][locale]
    return id === "home" || href === undefined ? [] : [{ id, href }]
  })

/**
 * One line per language, for the build log. Absence is not an error (RG5). Items are given by their
 * place in the file: an ID may hold a name, and the log is public.
 */
export const missingContent = (content: SiteContent): string[] =>
  LOCALES.flatMap((locale) => {
    const surfaces = (["about", "experience", "projects", "contact"] as const).filter(
      (id) => !hasContent[id](content, locale)
    )
    const items = (["experience", "projects"] as const).flatMap((file) =>
      content[file].flatMap(({ text }, index, { length }) =>
        text[locale] === null ? [`${file} item ${index + 1} of ${length}`] : []
      )
    )
    const introduction = content.profile[locale] === null ? ["home introduction"] : []
    const missing = [...introduction, ...surfaces, ...items]
    return missing.length > 0 ? [`${locale}: ${missing.join(", ")}`] : []
  })

/** Compares the pages written by the build (`about/`, with `""` for the home) with the registry. */
export const builtPagesProblems = (pages: SitePages, pathnames: readonly string[]): string[] => {
  const published = ROUTE_IDS.flatMap((id) => Object.values(pages[id]))
  const built = pathnames
    .map((pathname) => `/${pathname.replace(/^\/|\/$/g, "")}`)
    .filter((path) => path !== "/404")
  return [
    ...published
      .filter((path) => !built.includes(path))
      .map((path) => `${path} is published but was not built`),
    ...built
      .filter((path) => !published.includes(path))
      .map((path) => `${path} was built but is not published`),
  ]
}
