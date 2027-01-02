import { describe, expect, it } from "vitest"

import { parseContent } from "@/content/schema"
import type { ProjectLinkLabels } from "@/features/projects/projects"
import type { Locale } from "@/i18n/routes"
import { emptyContent, projectItem } from "@/test/content"

import { selectFeaturedProjects } from "./select-featured-projects"

const NOW = new Date("2026-01-01T00:00:00Z")

const LIVE_ALPHA = "https://example.com/live/sample-alpha"
const CODE_ALPHA = "https://example.com/code/sample-alpha"
const CODE_HIDDEN = "https://example.com/code/sample-hidden"

const bilingual = (
  id: string,
  enTitle: string,
  ptTitle: string,
  overrides: Record<string, unknown> = {}
) =>
  projectItem({
    id,
    text: {
      en: {
        slug: `${id}-en`,
        title: enTitle,
        description: `${enTitle} description.`,
      },
      "pt-BR": {
        slug: `${id}-pt`,
        title: ptTitle,
        description: `${ptTitle} em português.`,
      },
    },
    ...overrides,
  })

const onlyIn = (
  locale: Locale,
  id: string,
  title: string,
  overrides: Record<string, unknown> = {}
) =>
  projectItem({
    id,
    text: {
      en: null,
      "pt-BR": null,
      [locale]: {
        slug: `${id}-${locale === "en" ? "en" : "pt"}`,
        title,
        description: `${title} description.`,
      },
    },
    ...overrides,
  })

const parse = (...items: Record<string, unknown>[]) =>
  parseContent({ ...emptyContent(), projects: items }, NOW).projects

const LABELS: Readonly<Record<Locale, ProjectLinkLabels>> = {
  en: {
    byKind: { live: "Open live demo", github: "Read source code" },
    byProject: { "sample-alpha": { live: "Try sample alpha" } },
  },
  "pt-BR": {
    byKind: { live: "Abrir demonstração", github: "Ler código-fonte" },
    byProject: { "sample-alpha": { live: "Experimentar amostra alfa" } },
  },
}

describe("featured projects of the Home (RH1)", () => {
  it("shows the title, description, links and labels of the language", () => {
    const projects = parse(
      bilingual("sample-alpha", "Sample alpha", "Amostra alfa", {
        featured: true,
        links: { live: LIVE_ALPHA, github: CODE_ALPHA },
      })
    )

    expect(selectFeaturedProjects(projects, "en", LABELS.en)).toMatchObject([
      {
        id: "sample-alpha",
        title: "Sample alpha",
        description: "Sample alpha description.",
        links: [
          { kind: "live", href: LIVE_ALPHA, label: "Try sample alpha" },
          { kind: "github", href: CODE_ALPHA, label: "Read source code" },
        ],
      },
    ])
    expect(selectFeaturedProjects(projects, "pt-BR", LABELS["pt-BR"])).toMatchObject([
      {
        id: "sample-alpha",
        title: "Amostra alfa",
        description: "Amostra alfa em português.",
        links: [
          { kind: "live", href: LIVE_ALPHA, label: "Experimentar amostra alfa" },
          { kind: "github", href: CODE_ALPHA, label: "Ler código-fonte" },
        ],
      },
    ])
  })

  it("leaves out untranslated and non-featured items before the eligible ones", () => {
    const projects = parse(
      onlyIn("pt-BR", "sample-portuguese", "Amostra só em português", { featured: true }),
      bilingual("sample-hidden", "Hidden sample", "Amostra oculta"),
      bilingual("sample-first", "First sample", "Primeira amostra", { featured: true }),
      bilingual("sample-second", "Second sample", "Segunda amostra", { featured: true })
    )
    const ids = (locale: Locale) =>
      selectFeaturedProjects(projects, locale, { byKind: {} }).map(({ id }) => id)

    expect(ids("en")).toEqual(["sample-first", "sample-second"])
    expect(ids("pt-BR")).toEqual(["sample-portuguese", "sample-first", "sample-second"])
  })

  it("returns no projects when no featured project exists in the language", () => {
    const projects = parse(
      bilingual("sample-hidden", "Hidden sample", "Amostra oculta"),
      onlyIn("pt-BR", "sample-portuguese", "Amostra só em português", { featured: true })
    )

    expect(selectFeaturedProjects(projects, "en", { byKind: {} })).toEqual([])
    expect(selectFeaturedProjects(parse(), "pt-BR", { byKind: {} })).toEqual([])
  })

  it("returns the first three eligible projects in catalog order", () => {
    const projects = parse(
      bilingual("sample-zeta", "Sample zeta", "Amostra zeta", { featured: true }),
      bilingual("sample-delta", "Sample delta", "Amostra delta", { featured: true }),
      bilingual("sample-beta", "Sample beta", "Amostra beta", { featured: true }),
      bilingual("sample-alpha", "Sample alpha", "Amostra alfa", { featured: true })
    )
    const ids = selectFeaturedProjects(projects, "en", { byKind: {} }).map(({ id }) => id)

    expect(ids).toEqual(["sample-zeta", "sample-delta", "sample-beta"])
  })

  it("does not change the project catalog or the label catalogs", () => {
    const projects = parse(
      bilingual("sample-alpha", "Sample alpha", "Amostra alfa", {
        featured: true,
        links: { live: LIVE_ALPHA },
      }),
      bilingual("sample-hidden", "Hidden sample", "Amostra oculta", {
        links: { github: CODE_HIDDEN },
      })
    )
    const labels: ProjectLinkLabels = {
      byKind: { live: "Open live demo", github: "Read source code" },
      byProject: { "sample-alpha": { live: "Try sample alpha" } },
    }
    const beforeProjects = structuredClone(projects)
    const beforeLabels = structuredClone(labels)

    expect(selectFeaturedProjects(projects, "en", labels).map(({ id }) => id)).toEqual([
      "sample-alpha",
    ])
    expect(projects).toEqual(beforeProjects)
    expect(labels).toEqual(beforeLabels)
  })

  it("keeps the catalog check of localized links", () => {
    const projects = parse(
      bilingual("sample-alpha", "Sample alpha", "Amostra alfa", {
        featured: true,
        links: { live: LIVE_ALPHA },
      }),
      bilingual("sample-hidden", "Hidden sample", "Amostra oculta", {
        links: { github: CODE_HIDDEN },
      })
    )

    expect(() =>
      selectFeaturedProjects(projects, "en", { byKind: { live: "Open live demo" } })
    ).toThrow(new Error("projects item 2 of 2: the github link has no en label"))
  })
})
