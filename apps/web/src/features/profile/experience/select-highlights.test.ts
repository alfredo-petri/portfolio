import { describe, expect, it } from "vitest"

import type { SiteContent } from "@/content/schema"
import type { Locale } from "@/i18n/routes"

import { type HighlightLink, type HighlightLinks, selectHighlights } from "./select-highlights"

type Item = SiteContent["experience"][number]

const PAGES = { en: "/experience", "pt-BR": "/pt-br/experiencia" } as const

/** Invented content. Each text says where it comes from, so a field that leaks is seen. */
const textOf = (id: string, language: Locale) => ({
  organization: `Fictional organization of ${id} (${language})`,
  role: `Fictional role of ${id} (${language})`,
  summary: `Fictional summary of ${id} (${language}).`,
  results: [`Fictional result of ${id} (${language}).`],
})

const item = (
  id: string,
  start: string,
  end: string | null,
  languages: readonly Locale[] = ["en", "pt-BR"]
): Item => ({
  id,
  start,
  end,
  technologies: ["Fictional DB"],
  text: {
    en: languages.includes("en") ? textOf(id, "en") : null,
    "pt-BR": languages.includes("pt-BR") ? textOf(id, "pt-BR") : null,
  },
})

const linkTo = (id: string, locale: Locale = "en"): HighlightLink => ({
  label: `Fictional label of ${id} (${locale})`,
  href: `${PAGES[locale]}#${id}`,
})

const linksTo = (ids: readonly string[], locale: Locale = "en"): HighlightLinks =>
  Object.fromEntries(ids.map((id) => [id, linkTo(id, locale)]))

const highlightOf = (id: string, locale: Locale = "en") => ({
  ...linkTo(id, locale),
  summary: textOf(id, locale).summary,
})

const select = (
  experience: readonly Item[],
  links: HighlightLinks,
  locale: Locale = "en",
  page: string | undefined = PAGES[locale]
) => selectHighlights({ experience, locale, links, page })

/** Out of order on purpose; from the most recent: first, second, third, fourth. */
const ITEMS = [
  item("third", "2018", "2020-05"),
  item("first", "2022-02", null),
  item("fourth", "2015-01", "2017-12"),
  item("second", "2020-06", "2022-01"),
]

const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(deepFreeze)
    Object.freeze(value)
  }
  return value
}

describe("highlights of the experience (RH1, RE1)", () => {
  it.each([
    { linked: [], expected: [] },
    { linked: ["second"], expected: ["second"] },
    { linked: ["second", "first"], expected: ["first", "second"] },
    { linked: ["third", "second", "first"], expected: ["first", "second", "third"] },
    { linked: ["fourth", "third", "second", "first"], expected: ["first", "second", "third"] },
  ])("shows at most three of the $linked.length linked items", ({ linked, expected }) => {
    const highlights = expected.map((id) => highlightOf(id))
    expect(select(ITEMS, linksTo(linked))).toEqual(highlights)
    expect(select(ITEMS.toReversed(), linksTo(linked))).toEqual(highlights)
  })

  it("shows nothing without experience", () => {
    expect(select([], linksTo(["first"]))).toEqual([])
  })

  it("never fills the place of an item without a link, even the most recent", () => {
    expect(select(ITEMS, linksTo(["fourth", "second"]))).toEqual([
      highlightOf("second"),
      highlightOf("fourth"),
    ])
  })

  it("leaves out the items without a text in the language before it counts to three", () => {
    const items = [item("only-english", "2023", null, ["en"]), ...ITEMS]
    const ids = ["only-english", "first", "second", "third"]
    expect(select(items, linksTo(ids, "pt-BR"), "pt-BR")).toEqual(
      ["first", "second", "third"].map((id) => highlightOf(id, "pt-BR"))
    )
    expect(select(items, linksTo(ids))).toEqual(
      ["only-english", "first", "second"].map((id) => highlightOf(id))
    )
  })

  it("keeps the order of the page for current items, years alone and ties", () => {
    const items = [
      item("year", "2020", "2024"),
      item("month", "2020", "2024-02"),
      item("b", "2020", null),
      item("a-2", "2020", null),
      item("a-10", "2020-01", null),
    ]
    const hrefsOf = (ids: string[]) => select(items, linksTo(ids)).map(({ href }) => href)
    expect(hrefsOf(["b", "a-2", "a-10"])).toEqual([
      "/experience#a-10",
      "/experience#a-2",
      "/experience#b",
    ])
    expect(hrefsOf(["year", "month", "b"])).toEqual([
      "/experience#b",
      "/experience#month",
      "/experience#year",
    ])
  })

  it("gives the whole summary and the label as written, and no other field", () => {
    const summary = `  Fictional <b>summary</b> & "quotes".\n${"Fictional ".repeat(200)}`
    const label = "  Fictional <i>label</i>  "
    const [source] = ITEMS
    if (!source) throw new Error("No item")
    const text = { en: { ...textOf("third", "en"), summary }, "pt-BR": null }
    const href = "/experience#third"
    const links = { third: { label, href, note: "Fictional note" } }
    expect(select([{ ...source, text }], links)).toStrictEqual([{ label, href, summary }])
  })
})

describe("highlights without a published page or an own link (RG5)", () => {
  it("shows nothing without the page in the language, whatever the links say", () => {
    for (const links of [linksTo(["first"]), { first: { label: "", href: "/elsewhere" } }]) {
      const input = { experience: ITEMS, locale: "en", links, page: undefined } as const
      expect(selectHighlights(input)).toEqual([])
    }
  })

  it("does not take a link that the map inherits", () => {
    const inherited: HighlightLinks = Object.create(linksTo(["first"]))
    expect(select(ITEMS, inherited)).toEqual([])
    expect(select([item("constructor", "2020", null)], {})).toEqual([])
  })

  it("treats an undefined link as no link", () => {
    expect(select(ITEMS, { first: undefined, ...linksTo(["second"]) })).toEqual([
      highlightOf("second"),
    ])
  })
})

describe("highlights with something wrong (RG3, RG5)", () => {
  const SENTINEL = "sentinel-4b1f"

  const refusalOf = (run: () => unknown): Error => {
    try {
      run()
    } catch (error) {
      if (error instanceof Error) return error
    }
    throw new Error("It was not refused")
  }

  it.each([
    ["of another item", "/experience#second"],
    ["in the other language", "/pt-br/experiencia#first"],
    ["of another page", "/about#first"],
    ["without a fragment", "/experience"],
    ["with an empty fragment", "/experience#"],
    ["with a fragment in another case", "/experience#First"],
    ["with more after the fragment", "/experience#first-item"],
    ["with a final slash", "/experience/#first"],
    ["with a query", "/experience?from=home#first"],
    ["with only the fragment", "#first"],
    ["with an origin", "https://example.com/experience#first"],
    ["with a space", " /experience#first"],
    ["that is empty", ""],
  ])("refuses an address %s", (_name, href) => {
    expect(() => select(ITEMS, { first: { ...linkTo("first"), href } })).toThrow(
      "Invalid link to an item of the experience"
    )
  })

  it.each(["", " \n"])("refuses a blank label (%j)", (label) => {
    expect(() => select(ITEMS, { first: { ...linkTo("first"), label } })).toThrow(
      "Invalid link to an item of the experience"
    )
  })

  it("refuses a wrong link of an eligible item that is not among the three", () => {
    const links = { ...linksTo(["first", "second", "third"]), fourth: linkTo("first") }
    expect(() => select(ITEMS, links)).toThrow("Invalid link to an item of the experience")
  })

  it("does not look at the link of an item without a text in the language", () => {
    const items = [item("only-portuguese", "2023", null, ["pt-BR"]), ...ITEMS]
    const links = { ...linksTo(["first"]), "only-portuguese": linkTo("first") }
    expect(select(items, links)).toEqual([highlightOf("first")])
  })

  it.each(["/pt-br/experiencia", "/about", "/experience/", ""])(
    "refuses a page that is not the experience in the language (%j)",
    (page) => {
      for (const links of [linksTo(["first"]), {}]) {
        expect(() => select(ITEMS, links, "en", page)).toThrow("Invalid page of the experience")
      }
    }
  )

  it("says nothing of what it refuses", () => {
    const id = `${SENTINEL}-id`
    const items = [item(id, "2020", null)]
    const wrong = { label: `${SENTINEL} label`, href: `/${SENTINEL}#${id}` }
    for (const error of [
      refusalOf(() => select(items, { [id]: wrong })),
      refusalOf(() => select(items, linksTo([id]), "en", `/${SENTINEL}`)),
    ]) {
      expect(error.message).not.toContain(SENTINEL)
      expect(error.cause).toBeUndefined()
    }
  })
})

it("does not change what it receives", () => {
  const items = structuredClone(ITEMS)
  const links = linksTo(["fourth", "first"])
  const before = structuredClone({ items, links })
  expect(select(deepFreeze(items), deepFreeze(links))).toEqual([
    highlightOf("first"),
    highlightOf("fourth"),
  ])
  expect({ items, links }).toEqual(before)
})
