import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { sitePages } from "../src/content/pages.ts"
import { parseContent } from "../src/content/schema.ts"
import { type Locale, ROUTE_IDS, type SitePages } from "../src/i18n/routes.ts"
import { openSeoFiles, seoDigestsOf } from "../src/site/seo-origin.ts"
import type { SiteSeo } from "../src/site/seo-texts.ts"
import { emptyContent, profileText } from "../src/test/content.ts"
import { inventedSeo, seoFilesOf } from "../src/test/seo.ts"
import { readTestContent } from "../src/test/test-content.ts"
import { currentPlan, readMessages } from "./current-plan.ts"
import { failureOf, MeasurementError } from "./failures.ts"
import { EXPECTATIONS, planOf, type PlanTexts, rumScenarios, RUNS, surfacePlan } from "./plan.ts"
import { HEADING_ONLY, proofOfText } from "./proofs.ts"

const NOW = new Date("2026-12-29T12:00:00Z")
const REAL = sitePages(parseContent(emptyContent(), NOW))
const TEST_CONTENT = readTestContent(NOW)
const TEST = sitePages(TEST_CONTENT)
const MESSAGES = readMessages()
const SEO = { real: inventedSeo("site"), test: inventedSeo("test") }
const TEXTS: PlanTexts = { seo: SEO, messages: MESSAGES }
/** A page whose heading is of the interface, as the one of a list, and with texts of its own. */
const ABOUT = {
  texts: () => ({ title: "About title", description: "About description" }),
  heading: "nav.about",
  islands: ["ThemeToggle"],
}
const NONE = Object.fromEntries(ROUTE_IDS.map((id) => [id, {}])) as unknown as SitePages

describe("plan of the measurements (CA-35, CA-40)", () => {
  it("has today the two homes on the three surfaces, 18 samples of RF1", () => {
    const { rf1, rf2, absences } = planOf({ real: REAL, test: TEST }, TEXTS)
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
    const mobile = ["en light mobile", "pt-BR light mobile"]
    expect(idsOf("static")).toEqual(
      ["en light desktop", "pt-BR light desktop", ...mobile].map((page) => `static home ${page}`)
    )
    for (const surface of ["real", "test"] as const) {
      expect(idsOf(surface)).toEqual(
        [
          ...["en light", "pt-BR light", "en dark", "pt-BR dark"].map((page) => `${page} desktop`),
          ...mobile,
        ].map((page) => `${surface} home ${page}`)
      )
    }
    const visits = rumScenarios(plan)
    expect(visits).toHaveLength(16)
    expect(new Set(visits.map(({ id }) => id)).size).toBe(16)
    // One for each page of RF1, and not for each of its runs.
    expect(visits.filter(({ profile }) => profile === "mobile")).toHaveLength(plan.rf1.length)
    for (const { id, profile, theme, ...visit } of visits) {
      expect(id.endsWith(` ${theme} ${profile}`)).toBe(true)
      const state = id.slice(0, -profile.length - 1)
      expect([...plan.rf1, ...plan.rf2]).toContainEqual({ ...visit, theme, id: state })
    }
    // One name is of one state, whatever the part that it comes from.
    const [first] = plan.rf1
    if (!first) throw new Error("no scenario")
    for (const change of [{ theme: "dark" }, { path: "/other" }, { surface: "test" }] as const) {
      const other = { ...first, ...change }
      for (const [rf1, rf2] of [
        [[first], [other]],
        [[first, other], []],
        [[], [first, other]],
      ] as const) {
        expect(() => rumScenarios({ rf1, rf2 })).toThrow(
          "the plan has another page with the name static home en light"
        )
      }
    }
    const [desktop, mobile_] = ["desktop", "mobile"].map((profile) => ({
      ...{ ...first, profile, id: `${first.id} ${profile}` },
    }))
    expect(rumScenarios({ rf1: [first, first], rf2: [{ ...first }] })).toEqual([desktop, mobile_])
    // RF2 is never on a phone.
    expect(rumScenarios({ rf1: [], rf2: [first] })).toEqual([desktop])
  })

  it("says what each page must show, and only the image with test content has the mark", () => {
    const { rf1 } = planOf({ real: REAL, test: TEST }, TEXTS)
    for (const { surface, locale, path, expected } of rf1) {
      expect(path).toBe(locale === "en" ? "/" : "/pt-br")
      expect(expected).toMatchObject({
        lang: locale,
        heading: proofOfText(
          "heading",
          SEO[surface === "test" ? "test" : "real"][locale].home.heading
        ),
        body: HEADING_ONLY,
        canonical: `https://alfredopetri.dev.br${path}`,
        islands: ["ThemeToggle"],
        contentSource: surface === "test" ? ["test"] : [],
      })
    }
    // One of each content and language: the static build has the ones of the site.
    expect(new Set(rf1.map(({ expected }) => expected.description.sha256)).size).toBe(4)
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
    expect(() => planOf(pages, TEXTS)).toThrow(/about has no expectation/)
    const { rf1, rf2, absences } = planOf(pages, TEXTS, {
      ...EXPECTATIONS,
      about: {
        ...ABOUT,
        body: () => [["paragraph", "A text."]],
      },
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
    expect(() => planOf({ real: NONE, test: NONE }, TEXTS)).toThrow(/home en is missing/)
    expect(() => planOf({ real: REAL, test: { ...TEST, home: { en: "/" } } }, TEXTS)).toThrow(
      /test content has no home in pt-BR/
    )
    expect(() =>
      planOf({ real: { ...REAL, contact: { en: "/contact" } }, test: TEST }, TEXTS)
    ).toThrow(/test content has no contact in en/)
  })
})

describe("texts that the plan expects", () => {
  const SECRET = "SENTINEL-2f8c41"
  const LOCALES = ["en", "pt-BR"] as const
  const FIELDS = ["title", "description", "heading"] as const
  type Texts = Record<(typeof FIELDS)[number], string>
  const textsOf = (locale: string): Texts => ({
    title: `${SECRET} title in ${locale}`,
    description: `${SECRET} description in ${locale}`,
    heading: `${SECRET} heading in ${locale}`,
  })
  const seoOf = (texts: (locale: string) => Texts): SiteSeo => ({
    en: { locale: "en", home: texts("en") },
    "pt-BR": { locale: "pt-BR", home: texts("pt-BR") },
  })
  const planWith = (texts: (locale: string) => Texts) => {
    const seo = seoOf(texts)
    return planOf({ real: REAL, test: TEST }, { seo: { real: seo, test: seo }, messages: MESSAGES })
  }
  const scenariosWith = (texts: (locale: string) => Texts) => {
    const { rf1, rf2 } = planWith(texts)
    return [...rf1, ...rf2]
  }

  it("are not in it, because a rehearsal writes the whole plan", () => {
    // Only whether it has them, so that a failure here does not write them either.
    expect(JSON.stringify(planWith(textsOf)).includes(SECRET)).toBe(false)
  })

  it("are told by a digest of each one", () => {
    const digests = scenariosWith(textsOf).map(
      ({ expected }) => new Set(JSON.stringify(expected).match(/[0-9a-f]{64}/g)).size
    )
    expect(digests.filter((count) => count < FIELDS.length)).toEqual([])
  })

  it("change only the pages of their language, each of them", () => {
    const before = scenariosWith(textsOf)
    for (const locale of LOCALES) {
      for (const field of FIELDS) {
        const after = scenariosWith((own) =>
          own === locale ? { ...textsOf(own), [field]: "Another" } : textsOf(own)
        )
        for (const [index, scenario] of before.entries()) {
          if (scenario.locale === locale) expect(after[index]).not.toEqual(scenario)
          else expect(after[index]).toEqual(scenario)
        }
      }
    }
  })

  it("are told apart by their field, also when they are the same", () => {
    const same = { title: "Same", description: "Same", heading: "Same" }
    for (const { id, expected } of scenariosWith(() => same)) {
      const told = FIELDS.map((field) => JSON.stringify(expected[field]))
      expect(new Set(told).size, id).toBe(FIELDS.length)
    }
  })

  it("have the line breaks and the spaces that a page gives of them", () => {
    const home = (text: string) => ({ title: text, description: text, heading: text })
    const [first] = scenariosWith(() => home(" A\r\nb  c\rd "))
    // HTML has a single kind of line break, and changes nothing else.
    for (const field of FIELDS) {
      expect(first?.expected[field]).toEqual(proofOfText(field, " A\nb  c\nd "))
      expect(first?.expected[field]).not.toEqual(proofOfText(field, "A\nb c\nd"))
    }
  })

  it("cannot be blank, which would approve a page that shows nothing", () => {
    const told = LOCALES.flatMap((locale) =>
      FIELDS.flatMap((field) =>
        ["", " ", "\n\t"].map((blank) => {
          try {
            planWith((own) => (own === locale ? { ...textsOf(own), [field]: blank } : textsOf(own)))
          } catch (error) {
            return failureOf(error)
          }
          return `planned with a blank ${field} in ${locale}`
        })
      )
    )
    expect(told).toEqual(
      LOCALES.flatMap((locale) =>
        FIELDS.flatMap((field) => Array(3).fill(`the page home has no ${field} in ${locale}`))
      )
    )
  })

  const about = { en: "/about", "pt-BR": "/pt-br/sobre" }
  const planWithBody = (body: unknown) =>
    planOf({ real: { ...REAL, about }, test: { ...TEST, about } }, TEXTS, {
      ...EXPECTATIONS,
      about: { ...ABOUT, body: body as never },
    })

  it("are not enough for a page other than the home, which has to say its body too", () => {
    // Also with what the plan of the home says, or with a proof that nobody made from a content.
    for (const body of [undefined, HEADING_ONLY, { sha256: "0".repeat(64) }]) {
      expect(() => planWithBody(body)).toThrow(MeasurementError)
      expect(() => planWithBody(body)).toThrow(/^the page about has no body in the plan$/)
    }
    // One that shows nothing would be equal to the one of an empty page.
    for (const body of [null, [], [[]], [["paragraph"]], [["paragraph", " "]], [["a", "b"], []]]) {
      expect(() => planWithBody(() => body)).toThrow(/^the page about has no body in en$/)
    }
  })

  it("come with the body of each source and language, only as a digest", () => {
    const asked: string[] = []
    const { rf1, rf2 } = planWithBody((source: string, locale: string) => {
      asked.push(`${source} ${locale}`)
      return [["paragraph", `${SECRET} of ${source} in ${locale}`]]
    })
    expect(new Set(asked)).toEqual(new Set(["real en", "real pt-BR", "test en", "test pt-BR"]))
    expect(JSON.stringify([rf1, rf2]).includes(SECRET)).toBe(false)
    const bodies = new Map(
      [...rf1, ...rf2]
        .filter(({ route }) => route === "about")
        .map(({ surface, locale, expected }) => [`${surface} ${locale}`, expected.body])
    )
    expect(bodies.size).toBe(6)
    // The static build has the content of the site.
    for (const locale of LOCALES) {
      expect(bodies.get(`static ${locale}`)).toEqual(bodies.get(`real ${locale}`))
    }
    const digests = [...bodies.values()].map((body) => JSON.stringify(body))
    expect(new Set(digests).size).toBe(4)
  })
})

describe("content that the plan cannot read", () => {
  const SECRET = "SENTINEL-51d0aa"
  const FILES = ["profile", "experience", "projects", "site"] as const
  const SOURCES = [
    ["real", "content"],
    ["test", "test/content"],
  ] as const
  const CATALOGS = "src/i18n/messages"
  const LOCALES = ["en", "pt-BR"] as const
  const catalogOf = (app: string, locale: string) => join(app, CATALOGS, `${locale}.json`)
  /** A copy of a catalog with another value for one of its keys, or without it. */
  const withText = (app: string, locale: string, key: string, value?: unknown) => {
    const catalog = JSON.parse(readFileSync(catalogOf(app, locale), "utf8")) as Record<
      string,
      Record<string, unknown>
    >
    const [group = "", name = ""] = key.split(".")
    catalog[group] = { ...catalog[group], [name]: value }
    writeFileSync(catalogOf(app, locale), JSON.stringify(catalog))
  }
  const roots: string[] = []
  const RECORD = "src/site/test-seo-digests.json"
  const SEO_FOLDERS = { real: "seo", test: "test/seo" } as const
  const seoPath = (app: string, source: "real" | "test", locale: string) =>
    join(app, SEO_FOLDERS[source], `${locale}.json`)
  /** What `test-content:digests` does after somebody changes the invented texts. */
  const recordSeo = (app: string) => {
    const { en = "", "pt-BR": portuguese = "" } = openSeoFiles(join(app, SEO_FOLDERS.test))
    writeFileSync(join(app, RECORD), JSON.stringify(seoDigestsOf({ en, "pt-BR": portuguese })))
  }
  /** Only the texts of the site are not the ones of this checkout: these are invented. */
  const copyOf = () => {
    const app = mkdtempSync(join(tmpdir(), `portfolio-plan-${SECRET}-`))
    roots.push(app)
    for (const path of [
      ...SOURCES.map(([, source]) => source),
      ...[CATALOGS, SEO_FOLDERS.test, RECORD],
    ]) {
      mkdirSync(dirname(join(app, path)), { recursive: true })
      cpSync(resolve(import.meta.dirname, "..", path), join(app, path), { recursive: true })
    }
    mkdirSync(join(app, SEO_FOLDERS.real))
    for (const [locale, text] of Object.entries(seoFilesOf(inventedSeo()))) {
      writeFileSync(join(app, SEO_FOLDERS.real, `${locale}.json`), text)
    }
    return app
  }
  const planned = () => currentPlan(copyOf())
  /** Another text in one place of one file, with the record of the invented ones up to date. */
  const withHome = (app: string, source: "real" | "test", locale: Locale, home: object) => {
    const path = seoPath(app, source, locale)
    const file = JSON.parse(readFileSync(path, "utf8")) as { home: object }
    writeFileSync(path, JSON.stringify({ ...file, home: { ...file.home, ...home } }))
    if (source === "test") recordSeo(app)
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
        expect(currentPlan(app)).toEqual(planned())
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

  /** A field that each file knows, twice in one object: as it is, and then with an escape. */
  const KNOWN = {
    profile: [
      `{ "en": null, "en": null, "pt-BR": null }`,
      String.raw`{ "en": 1, "\u0065n": null }`,
    ],
    experience: [`[{ "id": "a", "id": "b" }]`, String.raw`[{ "id": "a", "\u0069d": "b" }]`],
    projects: [
      `[{ "links": { "live": "a", "live": "b" } }]`,
      String.raw`[{ "links": { "live": "a", "liv\u0065": "b" } }]`,
    ],
    site: [
      `{ "channels": { "en": null, "en": null } }`,
      String.raw`{ "channels": { "en": null, "e\u006E": null } }`,
    ],
  } as const
  const HOSTILE = JSON.stringify(`\u001b[31m${SECRET}\n::error::${SECRET}`)

  it.each(
    SOURCES.flatMap(([source, folder]) => FILES.map((file) => [source, file, folder] as const))
  )(
    "is refused when the %s %s has a key twice in one object, and told in the same way",
    (source, file, folder) => {
      const app = copyOf()
      const path = join(app, folder, `${file}.json`)
      const good = readFileSync(path, "utf8")
      const [literal, escaped] = KNOWN[file]
      const texts = {
        "a known key": literal,
        "a known key with an escape": escaped,
        "an unknown key": `{ "${SECRET}": 1, "${SECRET}": 2 }`,
        "a hostile key and value": `{ ${HOSTILE}: ${HOSTILE}, ${HOSTILE}: ${HOSTILE} }`,
        "the prototype": String.raw`{ "__proto__": 1, "\u005f_proto__": 2 }`,
        "a key of a nested object": `[[{ "a": [{ "b": {} }, { "b": { "c": 1, "d": [], "c": 2 } }] }]]`,
        "a key after nested objects": `{ "a": { "b": [{ "a": 1 }] }, "b": "}", "a": 2 }`,
      }
      const told = Object.entries(texts).map(([name, text]) => {
        writeFileSync(path, text)
        const error = caught(() => currentPlan(app))
        if (error === undefined) return [name, "planned in silence"]
        return [name, failureOf(error), error instanceof MeasurementError, (error as Error).cause]
      })
      expect(told).toEqual(
        Object.keys(texts).map((name) => [name, saidOf(source), true, undefined])
      )
      // A failure does not stay for the next plan.
      writeFileSync(path, good)
      expect(currentPlan(app)).toEqual(planned())
    }
  )

  it("can have the same key in objects apart, and values that look like keys", () => {
    const app = copyOf()
    const text = String.raw`{
      "a": { "id": 1, "b": { "id": 1 } },
      "b": [{ "id": 1 }, { "id": "id" }, "id", "id"],
      "c": "{ \"id\": 1, \"id\": 2 }",
      "id": "\\",
      "ID": ":"
    }`
    for (const [, folder] of SOURCES) {
      for (const file of FILES) {
        writeFileSync(join(app, folder, `${file}.json`), text)
        expect(currentPlan(app), `${folder} ${file}`).toEqual(planned())
      }
    }
  })

  it("has only the pages that exist read, whatever else a valid file has", () => {
    const app = copyOf()
    for (const [, folder] of SOURCES) {
      for (const file of FILES) writeFileSync(join(app, folder, `${file}.json`), `"${SECRET}"`)
    }
    // Only the home exists, and it needs no content. The builds validate the rest.
    expect(currentPlan(app)).toEqual(planned())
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

  it("are only told by the language when they are the messages of the interface", () => {
    for (const locale of LOCALES) {
      const app = copyOf()
      const path = catalogOf(app, locale)
      for (const [name, text] of [
        ["another token", `{ "${SECRET}": ${SECRET} }`],
        ["truncated", `{ "${SECRET}": "${SECRET}`],
        ["empty", ""],
        ["absent", undefined],
      ] as const) {
        if (text === undefined) rmSync(path)
        else writeFileSync(path, text)
        const error = caught(() => currentPlan(app))
        expect(error, `${locale} ${name}`).toBeInstanceOf(MeasurementError)
        expect(failureOf(error), `${locale} ${name}`).toBe(
          `the messages in ${locale} cannot be read to plan the pages`
        )
        expect((error as Error).cause, `${locale} ${name}`).toBeUndefined()
      }
    }
  })

  it("name the text that a page needs and has not, and never what is in its place", () => {
    const about = { en: "/about", "pt-BR": "/pt-br/sobre" }
    const planOfApp = (app: string) =>
      planOf(
        { real: { ...REAL, about }, test: { ...TEST, about } },
        { seo: SEO, messages: readMessages(app) },
        { ...EXPECTATIONS, about: { ...ABOUT, body: () => [["paragraph", "A text."]] } }
      )
    for (const locale of LOCALES) {
      expect(() => planOfApp(copyOf())).not.toThrow()
      for (const value of [undefined, null, 7, " ", [SECRET], { [SECRET]: SECRET }]) {
        const app = copyOf()
        withText(app, locale, "nav.about", value)
        const error = caught(() => planOfApp(app))
        expect(error).toBeInstanceOf(MeasurementError)
        expect(failureOf(error)).toBe(`no message nav.about in ${locale}`)
        expect((error as Error).cause).toBeUndefined()
      }
      // A catalog of another form has none of them.
      for (const text of ["null", `"${SECRET}"`, `["${SECRET}"]`, `{ "nav": "${SECRET}" }`]) {
        const app = copyOf()
        writeFileSync(catalogOf(app, locale), text)
        expect(failureOf(caught(() => planOfApp(app)))).toBe(`no message nav.about in ${locale}`)
      }
      // Any other text of a catalog is of the types and of the build of the site.
      const app = copyOf()
      withText(app, locale, "nav.blog", 7)
      expect(currentPlan(app)).toEqual(planned())
    }
  })

  /** What each surface and language has to show: with one index for both, one would hide another. */
  const headingsOf = (app: string) =>
    Object.fromEntries(
      currentPlan(app).rf1.map(({ surface, locale, expected }) => [
        `${surface} ${locale}`,
        expected.heading,
      ])
    )

  it("are read again for each plan, and only from its own folder", () => {
    const [one, two] = [copyOf(), copyOf()]
    const headingOf = (text: string) => proofOfText("heading", text)
    const before = headingsOf(copyOf())
    expect(Object.keys(before)).toHaveLength(6)
    expect([headingsOf(one), headingsOf(two)]).toEqual([before, before])
    withHome(one, "real", "en", { heading: "One" })
    withHome(two, "test", "pt-BR", { heading: "Dois" })
    const own = { "static en": headingOf("One"), "real en": headingOf("One") }
    // In turns, so that what one of them read is not what the next one has.
    for (let turn = 0; turn < 2; turn++) {
      expect(headingsOf(one)).toEqual({ ...before, ...own })
      expect(headingsOf(two)).toEqual({ ...before, "test pt-BR": headingOf("Dois") })
      expect(headingsOf(copyOf())).toEqual(before)
    }
    withHome(one, "real", "en", { heading: "Another" })
    expect(headingsOf(one)["static en"]).toEqual(headingOf("Another"))
    // A failure stays neither.
    withHome(one, "real", "en", { heading: undefined })
    expect(() => currentPlan(one)).toThrow("the real SEO texts in en cannot be read")
    withHome(one, "real", "en", { heading: "One" })
    expect(headingsOf(one)).toEqual({ ...before, ...own })
  })

  it("change only what they are of, for each content, language and field (CA-48)", () => {
    const before = planned()
    const every = [...before.rf1, ...before.rf2]
    for (const source of ["real", "test"] as const) {
      for (const locale of LOCALES) {
        for (const field of ["title", "description", "heading"] as const) {
          const app = copyOf()
          withHome(app, source, locale, { [field]: "Another" })
          const { rf1, rf2 } = currentPlan(app)
          for (const [index, scenario] of [...rf1, ...rf2].entries()) {
            const { surface } = scenario
            const isIts = (surface === "test") === (source === "test") && scenario.locale === locale
            const expected = { ...every[index]?.expected }
            if (isIts) Object.assign(expected, { [field]: proofOfText(field, "Another") })
            expect(scenario, `${source} ${locale} ${field}`).toEqual({ ...every[index], expected })
          }
        }
      }
    }
    // The same text in both contents is no mistake, and has the same proof.
    const app = copyOf()
    for (const source of ["real", "test"] as const) withHome(app, source, "en", { heading: "Same" })
    expect(
      new Set(["static en", "real en", "test en"].map((name) => headingsOf(app)[name]?.sha256)).size
    ).toBe(1)
  })

  it("are only told by the content and the language when they are of the SEO", () => {
    const home = { heading: "a", title: "b", description: "c" }
    const defects = (locale: string): Record<string, string | Buffer | undefined> => ({
      "bytes that are not a text": Buffer.concat([
        Buffer.from(`{"locale":"${locale}","home":{"heading":"${SECRET}`),
        Buffer.from([0xff]),
        Buffer.from('","title":"b","description":"c"}}'),
      ]),
      absent: undefined,
      empty: "",
      "a syntax with a command": `{ "${SECRET}\n::error::${SECRET}": ${SECRET}`,
      "a repeated text": `{ "locale": "${locale}", "home": { "title": "${SECRET}", "title": "b", "heading": "a", "description": "c" } }`,
      "a repeated text with an escape": String.raw`{ "locale": "LOCALE", "locale": "x", "\u0068ome": {}, "home": {} }`,
      "a repeated language": `{ "locale": "${SECRET}", "locale": "${locale}", "home": ${JSON.stringify(home)} }`,
      "the other language": JSON.stringify({ locale: locale === "en" ? "pt-BR" : "en", home }),
      "an unknown key": JSON.stringify({ locale, home, [SECRET]: SECRET }),
      "a blank text": JSON.stringify({ locale, home: { ...home, title: " " } }),
      "a null character": JSON.stringify({ locale, home: { ...home, title: `${SECRET}\0` } }),
      "half of a pair": JSON.stringify({ locale, home: { ...home, title: `${SECRET}\ud800` } }),
      "another value": JSON.stringify({ locale, home: { ...home, title: [SECRET] } }),
    })
    for (const source of ["real", "test"] as const) {
      for (const locale of LOCALES) {
        for (const [name, text] of Object.entries(defects(locale))) {
          const app = copyOf()
          if (text === undefined) rmSync(seoPath(app, source, locale))
          else writeFileSync(seoPath(app, source, locale), text)
          // The record is of what is there, so only the texts are wrong.
          recordSeo(app)
          const error = caught(() => currentPlan(app))
          expect(error, `${source} ${locale} ${name}`).toBeInstanceOf(MeasurementError)
          expect(failureOf(error), `${source} ${locale} ${name}`).toBe(
            `the ${source} SEO texts in ${locale} cannot be read to plan the pages`
          )
          expect((error as Error).cause).toBeUndefined()
        }
      }
    }
  })

  it("are refused when they are of the other content, in one language or in both", () => {
    const said = (source: string, locale: string) =>
      `the ${source} SEO texts in ${locale} are not of that content`
    for (const locale of LOCALES) {
      const [marked, changed] = [copyOf(), copyOf()]
      cpSync(seoPath(marked, "test", locale), seoPath(marked, "real", locale))
      expect(failureOf(caught(() => currentPlan(marked)))).toBe(said("real", locale))
      cpSync(seoPath(changed, "real", locale), seoPath(changed, "test", locale))
      expect(failureOf(caught(() => currentPlan(changed)))).toBe(said("test", locale))
    }
    // Without a record that says which ones they are, none is of the test content.
    for (const text of [undefined, "", "null", `{ "en": "${SECRET}" }`]) {
      const app = copyOf()
      if (text === undefined) rmSync(join(app, RECORD))
      else writeFileSync(join(app, RECORD), text)
      expect(failureOf(caught(() => currentPlan(app)))).toBe(said("test", "en"))
    }
  })

  it("is not mixed with a plan that the pages themselves do not allow, which says what is missing", () => {
    const error = caught(() => planOf({ real: { ...REAL, home: {} }, test: TEST }, TEXTS))
    expect(failureOf(error)).toBe("home en is missing")
  })
})
