import { type Equivalents, type Locale, localizePath, otherLocale } from "./routes.ts"

/** Where the switcher leads without an equivalent: the blog list for a post, or the home. */
export type LanguageExit = "home" | "blog"

export interface LanguageTarget {
  readonly locale: Locale
  readonly href: string
  /** Set when the link leaves the current page, so that its text can name the destination. */
  readonly exit: LanguageExit | undefined
  /** The current page is published, but not in the other language. */
  readonly untranslated: boolean
}

/** The exit is only a way out: it is never an equivalent for `hreflang` or the sitemap (RG3). */
export const languageTarget = (
  current: Locale,
  equivalents: Equivalents,
  exit: LanguageExit = "home"
): LanguageTarget => {
  const locale = otherLocale(current)
  const equivalent = equivalents[locale]
  return equivalent === undefined
    ? {
        locale,
        href: localizePath(exit, locale),
        exit,
        untranslated: equivalents[current] !== undefined,
      }
    : { locale, href: equivalent, exit: undefined, untranslated: false }
}
