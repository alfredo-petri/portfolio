import type { SiteContent } from "@/content/schema"
import { type Locale, otherLocale } from "@/i18n/routes"

export type Project = SiteContent["projects"][number]
export type ProjectType = Project["type"]
export type ProjectLinkKind = keyof Project["links"]

type LabelsByKind = Readonly<Partial<Record<ProjectLinkKind, string>>>

/** Approved link texts of one language. The text of a project ID wins over the one of its link kind. */
export interface ProjectLinkLabels {
  readonly byKind: LabelsByKind
  readonly byProject?: Readonly<Record<string, LabelsByKind>>
}

export interface ProjectLink {
  readonly kind: ProjectLinkKind
  readonly href: string
  readonly label: string
}

/** A project in one language, ready for the card. */
export interface ProjectView {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly type: ProjectType
  readonly stack: readonly string[]
  readonly featured: boolean
  readonly links: readonly ProjectLink[]
}

export interface LocalizedProjects {
  readonly projects: readonly ProjectView[]
  /** How many projects exist only in the other language (RP4). */
  readonly exclusiveToOther: number
}

const LINK_KINDS = ["live", "github"] as const satisfies readonly ProjectLinkKind[]

/**
 * Only the languages that an item has get a view, in the order of the file. A link without an
 * approved text stops the build. The error gives the place of the item: its ID may hold a name.
 */
export const localizeProjects = (
  projects: readonly Project[],
  locale: Locale,
  linkLabels: ProjectLinkLabels
): LocalizedProjects => {
  const linksOf = ({ id, links }: Project, index: number): ProjectLink[] =>
    LINK_KINDS.flatMap((kind) => {
      const href = links[kind]
      if (href === undefined) return []
      const label = linkLabels.byProject?.[id]?.[kind] ?? linkLabels.byKind[kind]
      if (!label?.trim()) {
        const place = `projects item ${index + 1} of ${projects.length}`
        throw new Error(`${place}: the ${kind} link has no ${locale} label`)
      }
      return [{ kind, href, label }]
    })

  const other = otherLocale(locale)
  return {
    projects: projects.flatMap((project, index) => {
      const text = project.text[locale]
      if (text === null) return []
      const { id, type, stack, featured } = project
      const { title, description } = text
      return [{ id, title, description, type, stack, featured, links: linksOf(project, index) }]
    }),
    exclusiveToOther: projects.filter(({ text }) => text[locale] === null && text[other] !== null)
      .length,
  }
}

export const technologiesOf = (
  projects: readonly ProjectView[],
  locale: Locale
): readonly string[] =>
  [...new Set(projects.flatMap(({ stack }) => stack))].sort((one, two) =>
    one.localeCompare(two, locale)
  )
