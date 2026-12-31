import type { ProjectType } from "./projects"

/** Interface texts of one language. The page takes them from the message catalog. */
export interface ProjectCardLabels {
  readonly featured: string
  /** Names the list of technologies for a screen reader. */
  readonly stack: string
  readonly types: Readonly<Record<ProjectType, string>>
}

export interface ProjectShowcaseLabels {
  readonly card: ProjectCardLabels
  readonly filter: string
  readonly allTechnologies: string
  /** Has `{shown}` and `{total}`. */
  readonly count: string
  readonly noResults: string
  readonly clear: string
  /** Has `{count}`: projects that exist only in the other language. */
  readonly onlyInOther: string
  readonly seeOther: string
}
