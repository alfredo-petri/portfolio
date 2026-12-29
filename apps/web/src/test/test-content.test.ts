import { readdirSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { missingContent, navigationLinks, sitePages } from "../content/pages.ts"
import { LOCALES, ROUTE_IDS } from "../i18n/routes.ts"
import { INVENTED, readTestContent, TEST_CONTENT } from "./test-content.ts"

// The files never change by themselves, so neither does the month that validates them.
const content = readTestContent(new Date("2026-12-29T12:00:00Z"))

const textsOf = (value: unknown): string[] => {
  if (typeof value === "string") return [value]
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(textsOf) : []
}

describe("test content (RG8)", () => {
  it("has the four files and every page in both languages, with 12 projects", () => {
    expect(readdirSync(TEST_CONTENT).sort()).toEqual([
      "experience.json",
      "profile.json",
      "projects.json",
      "site.json",
    ])
    expect(content.projects).toHaveLength(12)
    expect(missingContent(content)).toEqual([])
    const published = sitePages(content, ROUTE_IDS)
    for (const locale of LOCALES) {
      expect(navigationLinks(published, locale).map(({ id }) => id)).toEqual([
        "about",
        "experience",
        "projects",
        "contact",
      ])
      const slugs = content.projects.map(({ text }) => text[locale]?.slug)
      expect(new Set(slugs).size).toBe(12)
    }
  })

  it("covers the cases of the lists: optional links, highlights, types and a current job", () => {
    const { projects, experience } = content
    const links = projects.map((item) => Object.keys(item.links).sort().join())
    expect(new Set(links)).toEqual(new Set(["", "github", "live", "github,live"]))
    expect(new Set(projects.map(({ type }) => type)).size).toBe(5)
    expect(new Set(projects.map(({ featured }) => featured))).toEqual(new Set([true, false]))
    expect(experience.length).toBeGreaterThan(2)
    expect(experience.filter(({ end }) => end === null)).toHaveLength(1)
  })

  it("is visibly invented in every text and only leads to reserved addresses", () => {
    const { profile, experience, projects, site } = content
    const texts = textsOf([
      profile,
      site.privacyNotice,
      experience.map(({ text, technologies }) => [text, technologies]),
      projects.map(({ text, stack }) => [text, stack]),
    ]).filter((text) => !["linkedin", "github"].includes(text))
    expect(texts.length).toBeGreaterThan(100)
    for (const text of texts) expect(text).toMatch(INVENTED)
    const addresses = textsOf([site.channels, projects.map(({ links }) => links)]).filter((text) =>
      text.includes(":")
    )
    expect(addresses.length).toBeGreaterThan(12)
    for (const address of addresses) {
      expect(address).toMatch(/^(?:https:\/\/example\.(?:com|org)\/|mailto:[a-z.]+@example\.com$)/)
    }
  })
})
