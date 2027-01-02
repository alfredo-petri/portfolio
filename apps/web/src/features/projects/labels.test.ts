import { describe, expect, it } from "vitest"

import { parseContent } from "@/content/schema"
import { MESSAGES } from "@/i18n/messages"
import { LOCALES, type Locale } from "@/i18n/routes"
import { emptyContent, projectItem } from "@/test/content"

import type { ProjectShowcaseLabels } from "./labels"
import { fillLabel } from "./project-filter"
import { localizeProjects, type ProjectLinkLabels } from "./projects"

const labelsOf = (locale: Locale) => {
  const { links, ...labels } = MESSAGES[locale].projects
  const showcase: ProjectShowcaseLabels = labels
  const linkLabels: ProjectLinkLabels = { byKind: links }
  return { showcase, linkLabels }
}

const text = (slug: string) => ({ slug, title: `Title ${slug}`, description: `About ${slug}.` })

const items = parseContent(
  {
    ...emptyContent(),
    projects: [
      projectItem({
        id: "alpha",
        links: { live: "https://example.com/live", github: "https://example.com/code" },
        text: { en: text("alpha-en"), "pt-BR": text("alpha-pt") },
      }),
      projectItem({
        id: "beta",
        links: { live: "https://example.com/live" },
        text: { en: text("beta-en"), "pt-BR": text("beta-pt") },
      }),
    ],
  },
  new Date("2026-01-01")
).projects

describe("project catalog labels (RG6, RP1-RP4, CA-10)", () => {
  it("fills the placeholders with numbers in both languages", () => {
    const expected = {
      en: ["Projects shown: 2 of 5", "Projects only in Portuguese: 3."],
      "pt-BR": ["Projetos exibidos: 2 de 5", "Projetos somente em inglês: 3."],
    } as const
    for (const locale of LOCALES) {
      const { count, onlyInOther } = labelsOf(locale).showcase
      expect(fillLabel(count, { shown: 2, total: 5 })).toBe(expected[locale][0])
      expect(fillLabel(onlyInOther, { count: 3 })).toBe(expected[locale][1])
    }
  })

  it("uses the localized generic labels and lets a project text replace only its kind", () => {
    const generic = {
      en: { live: "Open project", github: "Source code" },
      "pt-BR": { live: "Abrir projeto", github: "Código-fonte" },
    } as const
    const specific = "Alpha demo"
    const labelsFor = (locale: Locale, byProject?: ProjectLinkLabels["byProject"]) => {
      const { linkLabels } = labelsOf(locale)
      expect(linkLabels.byKind).toEqual(generic[locale])
      return localizeProjects(items, locale, { ...linkLabels, byProject }).projects.map(
        ({ links }) => links.map(({ kind, label }) => [kind, label])
      )
    }
    for (const locale of LOCALES) {
      expect(labelsFor(locale)).toEqual([
        [
          ["live", generic[locale].live],
          ["github", generic[locale].github],
        ],
        [["live", generic[locale].live]],
      ])
      expect(labelsFor(locale, { alpha: { live: specific } })).toEqual([
        [
          ["live", specific],
          ["github", generic[locale].github],
        ],
        [["live", generic[locale].live]],
      ])
    }
  })
})
