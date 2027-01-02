import { describe, expect, it } from "vitest"

import type { ProjectCardLabels } from "@/features/projects/labels"
import type { ProjectView } from "@/features/projects/projects"
import { type RenderedPage, renderPage } from "@/test/render"

import HomeHighlights from "./HomeHighlights.astro"

const CARD_LABELS: ProjectCardLabels = {
  featured: "Featured",
  stack: "Technologies",
  types: { web: "Web", mobile: "Mobile", api: "API", library: "Library", other: "Other" },
}

const project = (id: string, overrides: Partial<ProjectView> = {}): ProjectView => ({
  id,
  title: `Title ${id}`,
  description: `About ${id}.`,
  type: "web",
  stack: ["Example DB"],
  featured: true,
  links: [{ kind: "github", href: `https://example.com/${id}`, label: "Source code" }],
  ...overrides,
})

const experience = (id: string) => ({
  label: `Example role at ${id}`,
  href: `/experience#${id}`,
  summary: `Fictional work at ${id}.`,
})

const SPECIALTIES = {
  heading: "Specialties",
  items: ["Example systems", "Accessible examples", "Example delivery"],
}
const PROJECTS = {
  heading: "Featured projects",
  items: [project("gamma"), project("alpha"), project("beta")],
  labels: CARD_LABELS,
  cta: { label: "See all projects", href: "/projects" },
}
const EXPERIENCES = {
  heading: "Recent experience",
  items: [experience("zeta"), experience("eta"), experience("theta")],
}
const ALL = { specialties: SPECIALTIES, projects: PROJECTS, experiences: EXPERIENCES }

const render = (props: Partial<typeof ALL> = {}) =>
  renderPage(HomeHighlights, "/", { ...ALL, ...props })

const textsOf = (document: RenderedPage, selector: string) =>
  [...document.querySelectorAll(selector)].map((element) => element.textContent?.trim())

const withoutSpaces = (text: string | null) => text?.replace(/\s/g, "")

describe("home highlights (RH1, RA1, CA-08)", () => {
  it("shows the three sections in order, each named by its own heading", async () => {
    const document = await render()
    const names = [...document.querySelectorAll("section")].map((section) => {
      const heading = section.querySelector("h2")
      expect(heading?.id).toBeTruthy()
      expect(section.getAttribute("aria-labelledby")).toBe(heading?.id)
      return heading?.textContent?.trim()
    })
    expect(names).toEqual(["Specialties", "Featured projects", "Recent experience"])
  })

  it("leaves the h1 to the page and skips no heading level", async () => {
    const document = await render()
    const levels = [...document.querySelectorAll("*")]
      .map(({ tagName }) => tagName.toLowerCase())
      .filter((name) => /^h[1-6]$/.test(name))
    expect(levels).toEqual(["h2", "h2", "h3", "h3", "h3", "h2", "h3", "h3", "h3"])
  })

  it("leaves out each empty section without changing the others", async () => {
    const cases = [
      [{ specialties: { ...SPECIALTIES, items: [] } }, ["Featured projects", "Recent experience"]],
      [{ projects: { ...PROJECTS, items: [] } }, ["Specialties", "Recent experience"]],
      [{ experiences: { ...EXPERIENCES, items: [] } }, ["Specialties", "Featured projects"]],
    ] as const
    for (const [props, headings] of cases) {
      const document = await renderPage(HomeHighlights, "/", { ...ALL, ...props })
      expect(textsOf(document, "h2")).toEqual(headings)
      expect(document.querySelectorAll("section")).toHaveLength(2)
    }
    const withoutProjects = await render({ projects: { ...PROJECTS, items: [] } })
    expect(withoutProjects.querySelector('a[href="/projects"]')).toBeNull()
  })

  it("renders nothing when every section is empty", async () => {
    const document = await render({
      specialties: { ...SPECIALTIES, items: [] },
      projects: { ...PROJECTS, items: [] },
      experiences: { ...EXPERIENCES, items: [] },
    })
    expect(document.body.children).toHaveLength(0)
    expect(document.body.textContent?.trim()).toBe("")
  })

  it("shows all that it receives, in the given order, without choosing", async () => {
    const ids = ["delta", "alpha", "echo", "bravo"]
    const document = await render({
      specialties: { ...SPECIALTIES, items: ids },
      projects: { ...PROJECTS, items: ids.map((id) => project(id, { featured: id === "echo" })) },
      experiences: { ...EXPERIENCES, items: ids.map(experience) },
    })
    const [specialties, projects, experiences] = document.querySelectorAll("section")
    const itemsOf = (section: typeof specialties, selector: string) =>
      [...(section?.querySelectorAll(selector) ?? [])].map((item) => item.textContent?.trim())
    expect(itemsOf(specialties, "li")).toEqual(ids)
    expect(itemsOf(projects, "article h3")).toEqual(ids.map((id) => `Title ${id}`))
    expect(itemsOf(experiences, "h3")).toEqual(ids.map((id) => `Example role at ${id}`))
  })
})

describe("featured projects on the home (RP1, CA-10)", () => {
  it("shows the whole card, then one link to the page of projects", async () => {
    const view = project("alpha", { type: "api", stack: ["Example DB", "C++"] })
    const document = await render({ projects: { ...PROJECTS, items: [view] } })
    const card = document.querySelector("article")
    for (const text of ["Title alpha", "About alpha.", "API", "Featured", "Source code"]) {
      expect(card?.textContent).toContain(text)
    }
    expect(textsOf(document, 'ul[aria-label="Technologies"] > li')).toEqual(["Example DB", "C++"])

    const section = card?.closest("section")
    const links = [...(section?.querySelectorAll("a") ?? [])].map((link) => [
      link.getAttribute("href"),
      link.textContent?.trim(),
    ])
    expect(links).toEqual([
      ["https://example.com/alpha", "Source code"],
      ["/projects", "See all projects"],
    ])
  })

  it("keeps the filter and its script out of the home", async () => {
    const document = await render()
    expect(document.querySelectorAll("article")).toHaveLength(3)
    expect(document.querySelectorAll("script, select, button, astro-island")).toHaveLength(0)
  })
})

describe("experiences on the home (RH1)", () => {
  it("links each label to its address and adds only the summary", async () => {
    const document = await render()
    const section = [...document.querySelectorAll("section")].at(-1)
    const items = [...(section?.querySelectorAll("li") ?? [])]
    expect(
      items.map((item) => {
        const links = item.querySelectorAll("a")
        expect(links).toHaveLength(1)
        return {
          label: links[0]?.textContent?.trim(),
          href: links[0]?.getAttribute("href"),
          summary: item.querySelector("p")?.textContent?.trim(),
        }
      })
    ).toEqual(EXPERIENCES.items)
    expect(items.map((item) => withoutSpaces(item.textContent))).toEqual(
      EXPERIENCES.items.map(({ label, summary }) => withoutSpaces(label + summary))
    )
  })
})

describe("home highlights for every reader (RA2, RA4, RA5, CA-34)", () => {
  it("gives each link a name of its own, and each ID to one element", async () => {
    const document = await render()
    const ids = [...document.querySelectorAll("[id]")].map(({ id }) => id)
    expect(new Set(ids).size).toBe(ids.length)

    const names = [...document.querySelectorAll("a")].map((link) => {
      const parts = link.getAttribute("aria-labelledby")?.split(" ")
      const texts = parts?.map((id) => document.getElementById(id)?.textContent?.trim())
      return texts?.join(" ") ?? link.textContent?.trim()
    })
    expect(names).toEqual([
      "Source code Title gamma",
      "Source code Title alpha",
      "Source code Title beta",
      "See all projects",
      "Example role at zeta",
      "Example role at eta",
      "Example role at theta",
    ])
  })

  it("shows markup in a text as text", async () => {
    const markup = '<img src="x" onerror="alert(1)"> & <b>bold</b>'
    const document = await render({
      specialties: { heading: markup, items: [markup] },
      projects: {
        ...PROJECTS,
        heading: markup,
        items: [project("alpha", { title: markup, description: markup })],
        cta: { label: markup, href: "/projects" },
      },
      experiences: {
        heading: markup,
        items: [{ label: markup, href: "/experience#alpha", summary: markup }],
      },
    })
    expect(document.querySelectorAll("img, b")).toHaveLength(0)
    expect(textsOf(document, "h2")).toEqual([markup, markup, markup])
    expect(textsOf(document, "h3")).toEqual([markup, markup])
    expect(textsOf(document, "section:first-of-type li")).toEqual([markup])
    expect(textsOf(document, 'a[href="/projects"]')).toEqual([markup])
    expect(textsOf(document, "section:last-of-type p")).toEqual([markup])
  })

  // Happy DOM has no layout: only the classes tell how the page wraps, focuses and takes the theme.
  it("keeps a long text whole and lets it break inside the page", async () => {
    const long = "W".repeat(200)
    const document = await render({
      specialties: { heading: long, items: [long] },
      projects: { ...PROJECTS, heading: long, cta: { label: long, href: "/projects" } },
      experiences: {
        heading: long,
        items: [{ label: long, href: "/experience#alpha", summary: long }],
      },
    })
    expect(textsOf(document, "h2")).toEqual([long, long, long])
    expect(textsOf(document, "section:first-of-type li")).toEqual([long])
    expect(textsOf(document, 'a[href="/projects"]')).toEqual([long])
    expect(textsOf(document, "section:last-of-type h3")).toEqual([long])
    expect(textsOf(document, "section:last-of-type p")).toEqual([long])
    for (const section of document.querySelectorAll("section")) {
      expect([...section.classList.values()]).toEqual(
        expect.arrayContaining(["min-w-0", "grid-cols-1", "wrap-anywhere"])
      )
    }
    expect(document.body.innerHTML).not.toMatch(/\b(truncate|line-clamp-|whitespace-nowrap)/)
  })

  it("gives every link a visible focus, an underline and a target of 24 px", async () => {
    const links = [...(await render()).querySelectorAll("a")]
    expect(links).toHaveLength(7)
    for (const link of links) {
      expect([...link.classList.values()]).toEqual(
        expect.arrayContaining([
          "min-h-6",
          "underline",
          "text-foreground",
          "focus-visible:outline-2",
          "focus-visible:outline-offset-2",
          "focus-visible:outline-foreground",
        ])
      )
    }
  })

  it("keeps the target of a very short label at 24 px in both directions", async () => {
    const document = await render({
      projects: { ...PROJECTS, cta: { label: "Ir", href: "/projects" } },
      experiences: {
        ...EXPERIENCES,
        items: [{ label: "Ir", href: "/experience#alpha", summary: "Fictional work." }],
      },
    })
    for (const href of ["/projects", "/experience#alpha"]) {
      const link = document.querySelector(`a[href="${href}"]`)
      expect(link?.textContent?.trim()).toBe("Ir")
      // The minimum sizes have no effect on an inline link.
      expect([...(link?.classList.values() ?? [])], href).toEqual(
        expect.arrayContaining(["inline-block", "min-h-6", "min-w-6"])
      )
    }
  })

  it("takes its colours from the tokens of the theme and adds no art", async () => {
    const document = await render()
    expect(document.querySelectorAll("section")).toHaveLength(3)
    expect(document.body.innerHTML).not.toMatch(/\bdark:|\b(zinc|cyan|gray|white|black)\b|style=/)
    expect(document.querySelectorAll("svg, img, canvas, video")).toHaveLength(0)
  })
})
