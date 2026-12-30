import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { sitePages } from "../src/content/pages.ts"
import { parseContent } from "../src/content/schema.ts"
import { ROUTE_IDS, type SitePages } from "../src/i18n/routes.ts"
import { emptyContent, profileText } from "../src/test/content.ts"
import { readTestContent } from "../src/test/test-content.ts"
import { currentPlan } from "./current-plan.ts"
import { failureOf, MeasurementError } from "./failures.ts"
import { EXPECTATIONS, planOf, rumScenarios, RUNS, surfacePlan } from "./plan.ts"

const NOW = new Date("2026-12-29T12:00:00Z")
const REAL = sitePages(parseContent(emptyContent(), NOW))
const TEST_CONTENT = readTestContent(NOW)
const TEST = sitePages(TEST_CONTENT)
const NONE = Object.fromEntries(ROUTE_IDS.map((id) => [id, {}])) as unknown as SitePages

describe("plan of the measurements (CA-35, CA-40)", () => {
  it("has today the two homes on the three surfaces, 18 samples of RF1", () => {
    const { rf1, rf2, absences } = planOf({ real: REAL, test: TEST })
    expect(rf1.map(({ id }) => id)).toEqual([
      "static home en light",
      "static home pt-BR light",
      "real home en light",
      "real home pt-BR light",
      "test home en light",
      "test home pt-BR light",
    ])
    expect(rf1.length * RUNS).toBe(18)
    // The static build is not an image: RF2 and its comparison are about the two images.
    expect(rf2.map(({ id }) => id)).toEqual(
      ["real", "test"].flatMap((surface) =>
        ["en", "pt-BR"].flatMap((locale) =>
          ["light", "dark"].map((theme) => `${surface} home ${locale} ${theme}`)
        )
      )
    )
    expect(absences).toEqual([])
  })

  it("reads the pages of this checkout, and each job measures its own surface", () => {
    const plan = currentPlan()
    expect(plan.rf1).toHaveLength(6)
    const parts = (["static", "real", "test"] as const).map((surface) => surfacePlan(plan, surface))
    expect(parts.map(({ rf1, rf2 }) => [rf1.length, rf2.length])).toEqual([
      [2, 0],
      [2, 4],
      [2, 4],
    ])
    expect(parts.flatMap(({ rf1 }) => rf1)).toEqual(plan.rf1)
  })

  it("proves the RUM once in each state that RF1 or RF2 measures", () => {
    const plan = currentPlan()
    const idsOf = (surface: "static" | "real" | "test") =>
      rumScenarios(surfacePlan(plan, surface)).map(({ id }) => id)
    expect(idsOf("static")).toEqual(["static home en light", "static home pt-BR light"])
    for (const surface of ["real", "test"] as const) {
      expect(idsOf(surface)).toEqual(
        ["en light", "pt-BR light", "en dark", "pt-BR dark"].map(
          (page) => `${surface} home ${page}`
        )
      )
    }
    expect(rumScenarios(plan)).toHaveLength(10)
    // One name is of one state, whatever the part that it comes from.
    const [first] = plan.rf1
    if (!first) throw new Error("no scenario")
    for (const change of [{ theme: "dark" }, { path: "/other" }, { surface: "test" }] as const) {
      expect(() => rumScenarios({ rf1: [first], rf2: [{ ...first, ...change }] })).toThrow(
        "the plan has another page with the name static home en light"
      )
    }
    expect(rumScenarios({ rf1: [first, first], rf2: [{ ...first }] })).toEqual([first])
  })

  it("says what each page must show, and only the image with test content has the mark", () => {
    const { rf1 } = planOf({ real: REAL, test: TEST })
    for (const { surface, locale, path, expected } of rf1) {
      expect(path).toBe(locale === "en" ? "/" : "/pt-br")
      expect(expected).toMatchObject({
        lang: locale,
        heading: "Alfredo - Portfolio",
        canonical: `https://alfredopetri.dev.br${path}`,
        islands: ["ThemeToggle"],
        contentSource: surface === "test" ? ["test"] : [],
      })
    }
    expect(new Set(rf1.map(({ expected }) => expected.description)).size).toBe(2)
  })

  it("records an absence from the content, for each surface and language", () => {
    const biography = profileText({ biography: ["A text."] })
    const routes = ["home", "about"] as const
    const pages = {
      real: sitePages(
        parseContent({ ...emptyContent(), profile: { en: biography, "pt-BR": null } }, NOW),
        routes
      ),
      test: sitePages(TEST_CONTENT, routes),
    }
    // A new page without an expectation is not left out in silence.
    expect(() => planOf(pages)).toThrow(/about has no expectation/)
    const { rf1, rf2, absences } = planOf(pages, {
      ...EXPECTATIONS,
      about: { heading: { en: "About", "pt-BR": "Sobre" }, islands: ["ThemeToggle"] },
    })
    const reason = "no content in this language"
    expect(absences).toEqual([
      { surface: "static", route: "about", locale: "pt-BR", reason },
      { surface: "real", route: "about", locale: "pt-BR", reason },
    ])
    expect(rf1.filter(({ route }) => route === "about").map(({ id }) => id)).toEqual([
      "static about en light",
      "real about en light",
      "test about en light",
      "test about pt-BR light",
    ])
    expect(rf2.filter(({ route }) => route === "about")).toHaveLength(6)
  })

  it("refuses a plan without pages, or test content that lacks one of the site", () => {
    expect(() => planOf({ real: NONE, test: NONE })).toThrow(/home en is missing/)
    expect(() => planOf({ real: REAL, test: { ...TEST, home: { en: "/" } } })).toThrow(
      /test content has no home in pt-BR/
    )
    expect(() => planOf({ real: { ...REAL, contact: { en: "/contact" } }, test: TEST })).toThrow(
      /test content has no contact in en/
    )
  })
})

describe("content that the plan cannot read", () => {
  const SECRET = "SENTINEL-51d0aa"
  const FILES = ["profile", "experience", "projects", "site"] as const
  const SOURCES = [
    ["real", "content"],
    ["test", "test/content"],
  ] as const
  const roots: string[] = []
  const copyOf = () => {
    const app = mkdtempSync(join(tmpdir(), `portfolio-plan-${SECRET}-`))
    roots.push(app)
    for (const [, folder] of SOURCES) {
      cpSync(resolve(import.meta.dirname, "..", folder), join(app, folder), { recursive: true })
    }
    return app
  }
  const caught = (run: () => unknown): unknown => {
    try {
      run()
    } catch (error) {
      return error
    }
    return undefined
  }
  const saidOf = (source: string) => `the ${source} content cannot be read to plan the pages`

  afterEach(() => {
    vi.doUnmock("../src/content/pages.ts")
    vi.resetModules()
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it("is only told by where it is from, whatever the file and its failure are", () => {
    for (const [source, folder] of SOURCES) {
      for (const file of FILES) {
        const app = copyOf()
        const path = join(app, folder, `${file}.json`)
        expect(currentPlan(app)).toEqual(currentPlan())
        for (const [name, text] of [
          ["another token", `{ "${SECRET}": ${SECRET} }`],
          ["truncated", `{ "${SECRET}": "${SECRET}`],
          ["empty", ""],
          ["absent", undefined],
        ] as const) {
          if (text === undefined) rmSync(path)
          else writeFileSync(path, text)
          const error = caught(() => currentPlan(app))
          expect(error, `${path} ${name}`).toBeInstanceOf(MeasurementError)
          expect(failureOf(error), `${path} ${name}`).toBe(saidOf(source))
          expect((error as Error).cause, `${path} ${name}`).toBeUndefined()
        }
      }
    }
  })

  it("has only the pages that exist read, whatever else a valid file has", () => {
    const app = copyOf()
    for (const [, folder] of SOURCES) {
      for (const file of FILES) writeFileSync(join(app, folder, `${file}.json`), `"${SECRET}"`)
    }
    // Only the home exists, and it needs no content. The builds validate the rest.
    expect(currentPlan(app)).toEqual(currentPlan())
  })

  it("is told in the same way once a page reads a file of another form", async () => {
    vi.resetModules()
    vi.doMock("../src/content/pages.ts", async (original) => {
      const pages = await original<{ sitePages: typeof sitePages }>()
      return { ...pages, sitePages: (content: never) => pages.sitePages(content, ROUTE_IDS) }
    })
    const later = await import("./current-plan.ts")
    const failures = await import("./failures.ts")
    const shapes = {
      profile: null,
      experience: { some: SECRET },
      projects: [{ [SECRET]: SECRET }],
      site: { [SECRET]: SECRET },
    }
    for (const [source, folder] of SOURCES) {
      const app = copyOf()
      // The files are good, and what stops is that the plan does not know the other pages yet.
      expect(() => later.currentPlan(app)).toThrow("has no expectation in the plan")
      for (const file of FILES) {
        const path = join(app, folder, `${file}.json`)
        writeFileSync(path, JSON.stringify(shapes[file]))
        const error = caught(() => later.currentPlan(app))
        expect(failures.failureOf(error), `${source} ${file}`).toBe(saidOf(source))
        expect((error as Error).cause).toBeUndefined()
        cpSync(resolve(import.meta.dirname, "..", folder, `${file}.json`), path)
      }
    }
  })

  it("is not mixed with a plan that the pages themselves do not allow, which says what is missing", () => {
    const error = caught(() => planOf({ real: { ...REAL, home: {} }, test: TEST }))
    expect(failureOf(error)).toBe("home en is missing")
  })
})
