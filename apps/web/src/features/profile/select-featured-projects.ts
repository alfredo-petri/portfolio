import {
  localizeProjects,
  type Project,
  type ProjectLinkLabels,
  type ProjectView,
} from "@/features/projects/projects"
import type { Locale } from "@/i18n/routes"

/** Featured projects of the Home: only the language, in catalog order, at most three. */
export const selectFeaturedProjects = (
  projects: readonly Project[],
  locale: Locale,
  linkLabels: ProjectLinkLabels
): readonly ProjectView[] =>
  localizeProjects(projects, locale, linkLabels)
    .projects.filter(({ featured }) => featured)
    .slice(0, 3)
