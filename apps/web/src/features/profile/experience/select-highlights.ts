import type { SiteContent } from "@/content/schema"
import { type Locale, localizePath } from "@/i18n/routes"

import { selectExperience } from "./select-experience"

/** Written for one item and already in the language of the page. */
export interface HighlightLink {
  readonly label: string
  readonly href: string
}

/** By the ID of the item. One without a link of its own is never a highlight. */
export type HighlightLinks = Readonly<Partial<Record<string, HighlightLink>>>

export interface ExperienceHighlight extends HighlightLink {
  readonly summary: string
}

interface HighlightsInput {
  readonly experience: readonly SiteContent["experience"][number][]
  readonly locale: Locale
  readonly links: HighlightLinks
  /** Published path of the experience in the language, if there is one. */
  readonly page: string | undefined
}

const MAX_HIGHLIGHTS = 3

/**
 * The most recent items that were chosen for the home (RH1). Every link of an item with a text in
 * the language is checked, even beyond the limit. The errors never repeat what they refuse.
 */
export const selectHighlights = ({
  experience,
  locale,
  links,
  page,
}: HighlightsInput): ExperienceHighlight[] => {
  if (page === undefined) return []
  if (page !== localizePath("experience", locale)) {
    throw new Error("Invalid page of the experience")
  }
  return selectExperience(experience, locale)
    .flatMap(({ id, summary }) => {
      const link = Object.hasOwn(links, id) ? links[id] : undefined
      if (link === undefined) return []
      const { label, href } = link
      if (label.trim() === "" || href !== `${page}#${id}`) {
        throw new Error("Invalid link to an item of the experience")
      }
      return [{ label, href, summary }]
    })
    .slice(0, MAX_HIGHLIGHTS)
}
