import { describe, expect, it } from "vitest"

import { ROUTE_IDS } from "@/i18n/routes"
import { emptyContent, experienceItem, profileText, projectItem } from "@/test/content"

import { builtPagesProblems, missingContent, navigationLinks, sitePages } from "./pages"
import { parseContent } from "./schema"

const NOW = new Date("2026-06-15T12:00:00Z")
const HOME = { en: "/", "pt-BR": "/pt-br" }

const contentOf = (files: Partial<ReturnType<typeof emptyContent>> = {}) =>
  parseContent({ ...emptyContent(), ...files }, NOW)

const inLanguages = <T>(value: T, locales: readonly string[]) => ({
  en: locales.includes("en") ? value : null,
  "pt-BR": locales.includes("pt-BR") ? value : null,
})

const contentIn = (locales: readonly string[]) =>
  contentOf({
    profile: inLanguages(profileText({ biography: ["Example biography."] }), locales),
    experience: [experienceItem({ text: inLanguages(experienceItem().text.en, locales) })],
    projects: [projectItem({ text: inLanguages(projectItem().text.en, locales) })],
    site: {
      ...emptyContent().site,
      channels: inLanguages([{ kind: "email", url: "mailto:person@example.com" }], locales),
    },
  })

describe("pages published by the content (CA-01)", () => {
  it("publishes only the home without content", () => {
    expect(sitePages(contentOf(), ROUTE_IDS)).toEqual({
      home: HOME,
      about: {},
      experience: {},
      projects: {},
      blog: {},
      contact: {},
    })
  })

  it.each([
    ["both languages", ["en", "pt-BR"]],
    ["only English", ["en"]],
    ["only Portuguese", ["pt-BR"]],
  ])("publishes each page in %s when the content exists there", (_name, locales) => {
    const only = (en: string, ptBR: string) =>
      Object.fromEntries(
        [
          ["en", en],
          ["pt-BR", ptBR],
        ].filter(([locale]) => locales.includes(locale ?? ""))
      )
    expect(sitePages(contentIn(locales), ROUTE_IDS)).toEqual({
      home: HOME,
      about: only("/about", "/pt-br/sobre"),
      experience: only("/experience", "/pt-br/experiencia"),
      projects: only("/projects", "/pt-br/projetos"),
      blog: {},
      contact: only("/contact", "/pt-br/contato"),
    })
  })

  it("needs a biography for About and a channel for Contact", () => {
    const linkedin = { kind: "linkedin", url: "https://example.com/in/example" }
    const pages = sitePages(
      contentOf({
        profile: {
          en: profileText({ professionalLinks: [linkedin], biography: [] }),
          "pt-BR": null,
        },
        site: { ...emptyContent().site, channels: { en: [], "pt-BR": null } },
      }),
      ROUTE_IDS
    )
    expect(pages.about).toEqual({})
    expect(pages.contact).toEqual({})
  })

  it("publishes nothing for a route that has no page yet, even with content", () => {
    expect(sitePages(contentIn(["en", "pt-BR"]))).toEqual({
      home: HOME,
      about: {},
      experience: {},
      projects: {},
      blog: {},
      contact: {},
    })
  })

  it("does not publish the blog because of the navigation switch", () => {
    const site = { ...emptyContent().site, blogInNavigation: { en: true, "pt-BR": true } }
    expect(sitePages(contentOf({ site }), ROUTE_IDS).blog).toEqual({})
  })
})

describe("navigation links (RG2)", () => {
  it("lists the published pages of the language, without the home", () => {
    const pages = {
      ...sitePages(contentIn(["en"]), ROUTE_IDS),
      projects: { "pt-BR": "/pt-br/projetos" },
    }
    expect(navigationLinks(pages, "en")).toEqual([
      { id: "about", href: "/about" },
      { id: "experience", href: "/experience" },
      { id: "contact", href: "/contact" },
    ])
    expect(navigationLinks(pages, "pt-BR")).toEqual([{ id: "projects", href: "/pt-br/projetos" }])
  })
})

describe("missing content reported by the build (RG5)", () => {
  it("lists every surface without content in each language", () => {
    expect(missingContent(contentOf())).toEqual([
      "en: home introduction, about, experience, projects, contact",
      "pt-BR: home introduction, about, experience, projects, contact",
    ])
  })

  it("lists the items that exist only in the other language", () => {
    const content = contentOf({
      ...contentIn(["en", "pt-BR"]),
      projects: [
        projectItem({
          id: "both",
          text: { en: projectItem().text.en, "pt-BR": projectItem().text.en },
        }),
        projectItem({
          id: "only-english",
          text: { en: { ...projectItem().text.en, slug: "other" }, "pt-BR": null },
        }),
      ],
    })
    expect(missingContent(content)).toEqual(["pt-BR: projects item 2 of 2"])
  })

  it("gives the place of each item in its file and never its ID, which may hold a name", () => {
    const { en: experienceText } = experienceItem().text
    const { en: projectText } = projectItem().text
    const both = { en: experienceText, "pt-BR": experienceText }
    const content = contentOf({
      ...contentIn(["en", "pt-BR"]),
      experience: [
        experienceItem({ id: "private-one", text: both }),
        experienceItem({ id: "private-two" }),
        experienceItem({ id: "private-three", text: { en: null, "pt-BR": experienceText } }),
        experienceItem({ id: "private-four" }),
      ],
      projects: [
        projectItem({ id: "private-five", text: { en: null, "pt-BR": projectText } }),
        projectItem({ id: "private-six", text: { en: projectText, "pt-BR": null } }),
      ],
    })
    expect(missingContent(content)).toEqual([
      "en: experience item 3 of 4, projects item 1 of 2",
      "pt-BR: experience item 2 of 4, experience item 4 of 4, projects item 2 of 2",
    ])
  })

  it("lists nothing when both languages are complete", () => {
    expect(missingContent(contentIn(["en", "pt-BR"]))).toEqual([])
  })
})

describe("built pages against the registry", () => {
  const pages = { ...sitePages(contentOf()), about: { en: "/about" } }

  it("accepts exactly the published pages, plus the not-found page", () => {
    expect(builtPagesProblems(pages, ["", "pt-br/", "about/", "404/"])).toEqual([])
  })

  it("names a published page that was not built and a built page that is not published", () => {
    expect(builtPagesProblems(pages, ["", "pt-br/", "404/", "pt-br/sobre/"])).toEqual([
      "/about is published but was not built",
      "/pt-br/sobre was built but is not published",
    ])
  })
})
