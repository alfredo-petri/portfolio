import { describe, expect, it, vi } from "vitest"

import { sitePages } from "@/content/pages"
import { parseContent } from "@/content/schema"
import { t } from "@/i18n/messages"
import { type Locale, LOCALES, localizePath, otherLocale, type SitePages } from "@/i18n/routes"
import { emptyContent, experienceItem } from "@/test/content"
import ExperiencePage from "@/test/ExperiencePage.astro"
import { type RenderedPage, renderPage } from "@/test/render"

import BaseLayout from "./BaseLayout.astro"

const site = vi.hoisted(() => ({ pages: {} }))
vi.mock("@/content", () => ({ pages: site.pages }))

const publish = (pages: SitePages) => Object.assign(site.pages, pages)

const NOW = new Date("2026-06-15T00:00:00Z")

/** Valid IDs of items, which the other pages use for the layout. */
const CONFLICTING = ["main", "language-warning"]

/** What the content accepts as the ID of an item. */
const ITEM_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const textIn = (language: Locale) => ({
  organization: `Fictional organization (${language})`,
  role: `Fictional role (${language})`,
  summary: `Fictional summary (${language}).`,
  results: [`Fictional result (${language}).`],
})

/** The schema reads the items, so an ID that it refuses cannot make these tests pass. */
const contentIn = (languages: readonly Locale[]) => {
  const text = Object.fromEntries(
    LOCALES.map((language) => [language, languages.includes(language) ? textIn(language) : null])
  )
  const items = CONFLICTING.map((id) => experienceItem({ id, text }))
  return parseContent({ ...emptyContent(), experience: items }, NOW)
}

const renderExperience = (locale: Locale, languages: readonly Locale[]) => {
  const content = contentIn(languages)
  publish(sitePages(content, ["home", "experience"]))
  return renderPage(ExperiencePage, localizePath("experience", locale), {
    locale,
    experience: content.experience,
  })
}

const withId = (document: RenderedPage, id: string | null | undefined) =>
  [...document.querySelectorAll("[id]")].filter((element) => element.id === id)

const skipTarget = (document: RenderedPage) =>
  document.body.querySelector("a")?.getAttribute("href")

const switcherOf = (document: RenderedPage) => document.querySelector("header a[hreflang]")

describe.each(LOCALES)("layout of the experience in %s (RE1, CA-09)", (locale) => {
  const other = otherLocale(locale)

  describe.each([
    { name: "with a pair", languages: LOCALES },
    { name: "without a pair", languages: [locale] },
  ])("$name", ({ languages }) => {
    it("gives each fragment of an item a single destination, its article", async () => {
      const document = await renderExperience(locale, languages)
      for (const id of CONFLICTING) {
        const targets = withId(document, id)
        expect(targets.map(({ tagName }) => tagName)).toEqual(["ARTICLE"])
      }
    })

    it("keeps its own IDs out of what an item can have", async () => {
      const document = await renderExperience(locale, languages)
      const own = [...document.querySelectorAll("[id]:not(article)")].map(({ id }) => id)
      expect(own).toContain("layout_main")
      expect(own.filter((id) => ITEM_ID.test(id))).toEqual([])
    })

    it("skips to the focusable main landmark, and not to an item (CA-02)", async () => {
      const document = await renderExperience(locale, languages)
      expect(skipTarget(document)).toBe("#layout_main")
      const targets = withId(document, "layout_main")
      expect(targets.map(({ tagName }) => tagName)).toEqual(["MAIN"])
      expect(targets[0]?.getAttribute("tabindex")).toBe("-1")
      expect(targets[0]?.querySelectorAll("article")).toHaveLength(CONFLICTING.length)
    })
  })

  it("describes the switcher with the warning, and not with an item (RG3, CA-02)", async () => {
    const document = await renderExperience(locale, [locale])
    const switcher = switcherOf(document)
    expect(switcher?.getAttribute("href")).toBe(localizePath("home", other))
    expect(switcher?.getAttribute("aria-describedby")).toBe("layout_language_warning")
    const descriptions = withId(document, switcher?.getAttribute("aria-describedby"))
    expect(descriptions.map(({ tagName }) => tagName)).toEqual(["P"])
    expect(descriptions[0]?.textContent?.trim()).toBe(t(locale, "language.untranslated"))
    expect(descriptions[0]?.closest("header")).not.toBeNull()
  })

  it("leaves the switcher without a description when there is a pair (RG3, CA-02)", async () => {
    const document = await renderExperience(locale, LOCALES)
    const switcher = switcherOf(document)
    expect(switcher?.getAttribute("href")).toBe(localizePath("experience", other))
    expect(switcher?.hasAttribute("aria-describedby")).toBe(false)
    expect(document.querySelector("header p")).toBeNull()
  })
})

describe.each(LOCALES)("layout of the other pages in %s (CA-02)", (locale) => {
  const home = sitePages(parseContent(emptyContent(), NOW), ["home"])

  it.each(["home", "about"] as const)("keeps #main as the skip target in %s", async (routeId) => {
    publish({ ...home, about: { [locale]: localizePath("about", locale) } })
    const document = await renderPage(BaseLayout, localizePath(routeId, locale), {
      locale,
      routeId,
    })
    expect(skipTarget(document)).toBe("#main")
    expect(withId(document, "main").map(({ tagName }) => tagName)).toEqual(["MAIN"])
  })

  it("keeps the ID of the warning that describes the switcher", async () => {
    publish({ ...home, about: { [locale]: localizePath("about", locale) } })
    const document = await renderPage(BaseLayout, localizePath("about", locale), {
      locale,
      routeId: "about",
    })
    expect(switcherOf(document)?.getAttribute("aria-describedby")).toBe("language-warning")
    const descriptions = withId(document, "language-warning")
    expect(descriptions.map(({ tagName }) => tagName)).toEqual(["P"])
    expect(descriptions[0]?.textContent?.trim()).toBe(t(locale, "language.untranslated"))
  })
})
