import { describe, expect, it } from "vitest"

import type { SiteContent } from "@/content/schema"
import type { Locale } from "@/i18n/routes"
import { type RenderedPage, renderPage } from "@/test/render"

import ExperienceContent from "./ExperienceContent.astro"

const LABELS = {
  period: "Label of the period",
  current: "Label of the current item",
  results: "Label of the results",
  technologies: "Label of the technologies",
}

const LONG_WORD = "Fictional".repeat(30)

/** Out of order on purpose. Every name, date and result is invented. */
const EXPERIENCE: SiteContent["experience"] = [
  {
    id: "fictional-harbor",
    start: "2016",
    end: "2019-08",
    technologies: ["Fictional Queue"],
    text: {
      en: {
        organization: "Fictional Harbor",
        role: "Fictional builder",
        summary: "Fictional summary of the harbor.",
        results: ["Fictional result of the harbor."],
      },
      "pt-BR": {
        organization: "Porto Fictício",
        role: "Construtor fictício",
        summary: "Resumo fictício do porto.",
        results: ["Resultado fictício do porto."],
      },
    },
  },
  {
    id: "fictional-summit",
    start: "2021-03",
    end: null,
    technologies: ["Fictional DB", "Fictional <Script> & Co"],
    text: {
      en: {
        organization: "Fictional Summit",
        role: "Fictional lead",
        summary: `Fictional summary with <b>markup</b> & a long word: ${LONG_WORD}`,
        results: ["First fictional result.", "Second fictional result."],
      },
      "pt-BR": null,
    },
  },
  {
    id: "vale-ficticio",
    start: "2019-09",
    end: "2021",
    technologies: ["Fictional Cache"],
    text: {
      en: null,
      "pt-BR": {
        organization: "Vale Fictício",
        role: "Guia fictício",
        summary: "Resumo fictício do vale.",
        results: ["Resultado fictício do vale."],
      },
    },
  },
]

const render = (locale: Locale, experience = EXPERIENCE) =>
  renderPage(ExperienceContent, "/", { experience, locale, labels: LABELS })

type Parent = Pick<RenderedPage, "querySelector" | "querySelectorAll">

const textOf = (element: { textContent: string | null } | null) =>
  element?.textContent?.replace(/\s+/g, " ").trim()

const textsOf = (parent: Parent, selector: string) =>
  [...parent.querySelectorAll(selector)].map(textOf)

const articleOf = (document: RenderedPage, id: string) => {
  const article = document.querySelector(`article[id="${id}"]`)
  if (!article) throw new Error(`No article with the ID ${id}`)
  return article
}

const idsIn = (document: RenderedPage) =>
  [...document.querySelectorAll("[id]")].map((element) => element.id)

describe("items of the experience (RE1, CA-09)", () => {
  it("lists one article per item of the language, the most recent first", async () => {
    const english = await render("en")
    expect(english.querySelectorAll("ol > li > article")).toHaveLength(2)
    expect(textsOf(english, "article h2")).toEqual(["Fictional lead", "Fictional builder"])
    const portuguese = await render("pt-BR")
    expect(textsOf(portuguese, "article h2")).toEqual(["Guia fictício", "Construtor fictício"])
  })

  it("uses only the ID of the item as an anchor, equal in both languages", async () => {
    expect(idsIn(await render("en"))).toEqual(["fictional-summit", "fictional-harbor"])
    expect(idsIn(await render("pt-BR"))).toEqual(["vale-ficticio", "fictional-harbor"])
  })

  it("shows the organization, role, summary, results and technologies", async () => {
    const article = articleOf(await render("en"), "fictional-summit")
    const text = textOf(article)
    expect(text).toContain("Fictional Summit")
    expect(text).toContain(`Fictional summary with <b>markup</b> & a long word: ${LONG_WORD}`)
    expect(textsOf(article, "h2")).toEqual(["Fictional lead"])
    expect(textsOf(article, "h3")).toEqual([LABELS.results, LABELS.technologies])
    expect(textsOf(article, "h3 + ul > li")).toEqual([
      "First fictional result.",
      "Second fictional result.",
      "Fictional DB",
      "Fictional <Script> & Co",
    ])
  })

  it("keeps the lists without markers announced as lists", async () => {
    const document = await render("en")
    const unmarked = [...document.querySelectorAll("ol, ul:not(.list-disc)")]
    expect(unmarked.map((list) => list.getAttribute("role"))).toEqual(["list", "list", "list"])
  })

  it("leaves the title of the page to who uses it", async () => {
    expect((await render("en")).querySelector("h1")).toBeNull()
  })

  it("renders nothing without an item in the language", async () => {
    const onlyEnglish = EXPERIENCE.filter(({ text }) => text["pt-BR"] === null)
    const document = await render("pt-BR", onlyEnglish)
    expect(document.body.children).toHaveLength(0)
    expect(textOf(document.body)).toBe("")
  })
})

describe("period (RE2, CA-09)", () => {
  const periodOf = async (locale: Locale, id: string) => {
    const article = articleOf(await render(locale), id)
    return {
      name: textOf(article.querySelector("dt")),
      text: textOf(article.querySelector("dd")),
      times: [...article.querySelectorAll("time")].map((time) => [
        time.getAttribute("datetime"),
        textOf(time),
      ]),
    }
  }

  it("gives each date exactly as in the file, with the year alone or with the month", async () => {
    expect(await periodOf("en", "fictional-harbor")).toEqual({
      name: LABELS.period,
      text: "2016 – 2019-08",
      times: [
        ["2016", "2016"],
        ["2019-08", "2019-08"],
      ],
    })
    expect(await periodOf("pt-BR", "vale-ficticio")).toEqual({
      name: LABELS.period,
      text: "2019-09 – 2021",
      times: [
        ["2019-09", "2019-09"],
        ["2021", "2021"],
      ],
    })
  })

  it("shows the label of the current item outside of a time element", async () => {
    expect(await periodOf("en", "fictional-summit")).toEqual({
      name: LABELS.period,
      text: `2021-03 – ${LABELS.current}`,
      times: [["2021-03", "2021-03"]],
    })
  })
})

describe("trail (RA7)", () => {
  it("is decoration without text, focus or script", async () => {
    const document = await render("en")
    const trail = [...document.querySelectorAll('[aria-hidden="true"]')]
    expect(trail).toHaveLength(2)
    expect(trail.map(textOf)).toEqual(["", ""])
    for (const mark of trail) expect(mark.closest("article")).toBeNull()
    expect(document.querySelectorAll("a, button, [tabindex]")).toHaveLength(0)
    expect(document.querySelectorAll("script, astro-island, [style]")).toHaveLength(0)
  })

  it("reaches the summit only at the most recent item", async () => {
    const items = [...(await render("en")).querySelectorAll("ol > li")]
    expect(items.map((item) => item.querySelectorAll("svg").length)).toEqual([1, 0])
  })
})
