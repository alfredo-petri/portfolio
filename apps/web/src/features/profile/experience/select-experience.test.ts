import { describe, expect, it } from "vitest"

import type { SiteContent } from "@/content/schema"

import { selectExperience } from "./select-experience"

type Item = SiteContent["experience"][number]

const textIn = (language: string) => ({
  organization: `Fictional organization (${language})`,
  role: `Fictional role (${language})`,
  summary: `Fictional summary (${language}).`,
  results: [`Fictional result (${language}).`],
})

const item = (id: string, start: string, end: string | null, text?: Item["text"]): Item => ({
  id,
  start,
  end,
  technologies: ["Fictional DB"],
  text: text ?? { en: textIn("en"), "pt-BR": textIn("pt-BR") },
})

const idsOf = (items: Item[]) => selectExperience(items, "en").map(({ id }) => id)

/** The order must come from the rule, never from the place of the items in the file. */
const expectOrder = (items: Item[], ids: string[]) => {
  expect(idsOf(items)).toEqual(ids)
  expect(idsOf(items.toReversed())).toEqual(ids)
}

const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(deepFreeze)
    Object.freeze(value)
  }
  return value
}

describe("order of the experience (RE1, CA-09)", () => {
  it("goes from the most recent end to the oldest", () => {
    expectOrder(
      [
        item("oldest", "2015-01", "2016-12"),
        item("newest", "2018-01", "2023-05"),
        item("middle", "2019-01", "2023-04"),
      ],
      ["newest", "middle", "oldest"]
    )
  })

  it("puts the current items before any date, the most recent start first", () => {
    expectOrder(
      [
        item("ended", "2025-01", "2026-06"),
        item("current-old", "2012", null),
        item("current-new", "2020-02", null),
      ],
      ["current-new", "current-old", "ended"]
    )
  })

  it("uses the start when the ends are equal", () => {
    expectOrder(
      [item("early", "2019-03", "2022-08"), item("late", "2019-11", "2022-08")],
      ["late", "early"]
    )
  })

  it("compares a year alone as its January, at the end and at the start", () => {
    expectOrder(
      [
        item("december", "2020", "2023-12"),
        item("year", "2020", "2024"),
        item("february", "2020", "2024-02"),
      ],
      ["february", "year", "december"]
    )
    expectOrder(
      [
        item("december", "2019-12", null),
        item("year", "2020", null),
        item("february", "2020-02", null),
      ],
      ["february", "year", "december"]
    )
  })

  it("treats a year and its January as equal and moves on to the next rule", () => {
    expectOrder(
      [item("a-early", "2020-05", "2024"), item("b-late", "2020-06", "2024-01")],
      ["b-late", "a-early"]
    )
    expectOrder(
      [item("b-year", "2020", "2024"), item("a-month", "2020-01", "2024-01")],
      ["a-month", "b-year"]
    )
  })

  it("breaks a full tie by the ascending ID, character by character", () => {
    expectOrder(
      [item("b", "2020", null), item("a-2", "2020", null), item("a-10", "2020", null)],
      ["a-10", "a-2", "b"]
    )
  })
})

describe("language of the experience (RE1, RG5)", () => {
  const items = [
    item("only-portuguese", "2024", null, { en: null, "pt-BR": textIn("pt-BR") }),
    item("both", "2020-03", "2023"),
    item("only-english", "2018", "2019-07", { en: textIn("en"), "pt-BR": null }),
  ]

  it("leaves out the items without a version in the language, without a fallback", () => {
    expect(selectExperience(items, "en").map(({ id }) => id)).toEqual(["both", "only-english"])
    expect(selectExperience(items, "pt-BR").map(({ id }) => id)).toEqual([
      "only-portuguese",
      "both",
    ])
    expect(selectExperience(items.slice(0, 1), "en")).toEqual([])
    expect(selectExperience([], "en")).toEqual([])
  })

  it("gives the text of the language with the ID and the dates exactly as in the file", () => {
    expect(selectExperience(items.slice(1, 2), "pt-BR")).toEqual([
      {
        id: "both",
        start: "2020-03",
        end: "2023",
        technologies: ["Fictional DB"],
        ...textIn("pt-BR"),
      },
    ])
  })
})

it("does not change the content that it receives", () => {
  const items = [item("old", "2010", "2012"), item("new", "2020", null)]
  const before = structuredClone(items)
  expect(idsOf(deepFreeze(items))).toEqual(["new", "old"])
  expect(items).toEqual(before)
})
