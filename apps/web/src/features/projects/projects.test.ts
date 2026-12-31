import { describe, expect, it } from "vitest"

import { parseContent } from "@/content/schema"
import { emptyContent, projectItem } from "@/test/content"

import { localizeProjects, type ProjectLinkLabels, technologiesOf } from "./projects"

const GITHUB = "https://example.com/code"
const LIVE = "https://example.com/live"
const LABELS: ProjectLinkLabels = { byKind: { github: "Source code", live: "Open project" } }

const text = (slug: string) => ({ slug, title: `Title ${slug}`, description: `About ${slug}.` })

/** Goes through the real schema, so that the invented items keep the shape of the content files. */
const parse = (...items: Record<string, unknown>[]) =>
  parseContent({ ...emptyContent(), projects: items.map(projectItem) }, new Date("2026-01-01"))
    .projects

const both = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  text: { en: text(`${id}-en`), "pt-BR": text(`${id}-pt`) },
  ...overrides,
})
const onlyIn = (locale: "en" | "pt-BR", id: string) => ({
  id,
  text: { en: null, "pt-BR": null, [locale]: text(id) },
})

describe("projects of a language (RP1, RP4, CA-10)", () => {
  it("shows the text of the language with the shared fields", () => {
    const items = parse(both("alpha", { stack: ["Example DB", "Example UI"], type: "library" }))
    expect(localizeProjects(items, "pt-BR", LABELS).projects).toEqual([
      {
        id: "alpha",
        title: "Title alpha-pt",
        description: "About alpha-pt.",
        type: "library",
        stack: ["Example DB", "Example UI"],
        featured: false,
        links: [],
      },
    ])
  })

  it("keeps the order of the file, whatever is featured", () => {
    const items = parse(
      both("zeta"),
      onlyIn("pt-BR", "middle"),
      both("beta", { featured: true }),
      both("alpha")
    )
    const { projects } = localizeProjects(items, "en", LABELS)
    expect(projects.map(({ id, featured }) => [id, featured])).toEqual([
      ["zeta", false],
      ["beta", true],
      ["alpha", false],
    ])
  })

  it("counts what exists only in the other language, from each side", () => {
    const items = parse(
      onlyIn("en", "one"),
      onlyIn("pt-BR", "two"),
      onlyIn("pt-BR", "three"),
      both("four"),
      { id: "nowhere", text: { en: null, "pt-BR": null } }
    )
    const seen = (locale: "en" | "pt-BR") => {
      const { projects, exclusiveToOther } = localizeProjects(items, locale, LABELS)
      return [projects.map(({ id }) => id), exclusiveToOther]
    }
    expect(seen("en")).toEqual([["one", "four"], 2])
    expect(seen("pt-BR")).toEqual([["two", "three", "four"], 1])
  })

  it("has no project for a language without items, and still counts the others", () => {
    const items = parse(onlyIn("en", "one"))
    expect(localizeProjects(items, "pt-BR", LABELS)).toEqual({ projects: [], exclusiveToOther: 1 })
    expect(localizeProjects([], "en", LABELS)).toEqual({ projects: [], exclusiveToOther: 0 })
  })
})

describe("project links (RP1, CA-10)", () => {
  const linksOf = (links: Record<string, string>, labels = LABELS) =>
    localizeProjects(parse(both("alpha", { links })), "en", labels).projects[0]?.links

  it("has only the links of the file, the project itself first", () => {
    expect(linksOf({})).toEqual([])
    expect(linksOf({ github: GITHUB })).toEqual([
      { kind: "github", href: GITHUB, label: "Source code" },
    ])
    expect(linksOf({ live: LIVE })).toEqual([{ kind: "live", href: LIVE, label: "Open project" }])
    expect(linksOf({ github: GITHUB, live: LIVE })).toEqual([
      { kind: "live", href: LIVE, label: "Open project" },
      { kind: "github", href: GITHUB, label: "Source code" },
    ])
  })

  it("prefers the text of the project ID, which never creates a link", () => {
    const items = parse(
      both("alpha", { links: { live: LIVE } }),
      both("beta", { links: { live: LIVE } }),
      both("gamma", { links: { live: LIVE } }),
      both("delta")
    )
    const labelsWith = (first: string, second: string) =>
      localizeProjects(items, "en", {
        ...LABELS,
        byProject: { [first]: { live: "Demo" }, [second]: { live: "Store" }, delta: { live: "X" } },
      }).projects.map(({ links }) => links.map(({ label }) => label))
    expect(labelsWith("alpha", "beta")).toEqual([["Demo"], ["Store"], ["Open project"], []])
    expect(labelsWith("beta", "alpha")).toEqual([["Store"], ["Demo"], ["Open project"], []])
  })

  it("refuses a link without a text, giving only its place in the file", () => {
    const items = parse(both("alpha"), both("private-name", { links: { live: LIVE } }))
    const localize = (labels: ProjectLinkLabels) => () => localizeProjects(items, "pt-BR", labels)
    const message = "projects item 2 of 2: the live link has no pt-BR label"
    expect(localize({ byKind: { github: "Código" } })).toThrow(new Error(message))
    expect(localize({ byKind: { live: "  " } })).toThrow(new Error(message))
  })

  it("asks for no text of a project that the language does not have", () => {
    const items = parse({ ...onlyIn("en", "alpha"), links: { live: LIVE } })
    expect(localizeProjects(items, "pt-BR", { byKind: {} }).projects).toEqual([])
  })
})

describe("technologies of the filter (RP2)", () => {
  it("lists each one once, in the alphabetical order of the language", () => {
    const items = parse(
      both("alpha", { stack: ["Zod", "astro", "Éxemplo"] }),
      both("beta", { stack: ["Fastify", "Zod"] })
    )
    const { projects } = localizeProjects(items, "pt-BR", LABELS)
    expect(technologiesOf(projects, "pt-BR")).toEqual(["astro", "Éxemplo", "Fastify", "Zod"])
  })

  it("leaves out what only the other language uses", () => {
    const items = parse(both("alpha"), { ...onlyIn("pt-BR", "beta"), stack: ["Hidden"] })
    const { projects } = localizeProjects(items, "en", LABELS)
    expect(technologiesOf(projects, "en")).toEqual(["Example DB"])
    expect(technologiesOf([], "en")).toEqual([])
  })
})
