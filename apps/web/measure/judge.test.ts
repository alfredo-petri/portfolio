import { describe, expect, it } from "vitest"

import { sitePages } from "../src/content/pages.ts"
import { parseContent } from "../src/content/schema.ts"
import { emptyContent } from "../src/test/content.ts"
import { readTestContent } from "../src/test/test-content.ts"
import { problemsOf } from "./judge.ts"
import type { PageState } from "./page-state.ts"
import { planOf, RUNS, type Scenario } from "./plan.ts"
import type { ExternalScript, Rf1Sample, Rf2Sample } from "./samples.ts"

const BASES = {
  static: "http://127.0.0.1:4321",
  real: "https://127.0.0.1:8443",
  test: "https://127.0.0.1:8444",
}
const NOW = new Date("2026-12-29T12:00:00Z")
const plan = planOf({
  real: sitePages(parseContent(emptyContent(), NOW)),
  test: sitePages(readTestContent(NOW)),
})

const pageOf = ({ surface, path, theme, expected }: Scenario): PageState => ({
  url: `${BASES[surface]}${path}`,
  status: 200,
  redirects: 0,
  lang: expected.lang,
  title: expected.title,
  description: expected.description,
  canonical: expected.canonical,
  headings: [expected.heading],
  theme,
  islands: expected.islands.map((name) => ({ name, hydrated: true })),
  contentSource: expected.contentSource,
  rum: 1,
})

const rf1Of = (scenario: Scenario, run: number): Rf1Sample => ({
  id: scenario.id,
  run,
  lighthouse: "12.8.2",
  browser: "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/161.0.0.0 Safari/537.36",
  formFactor: "mobile",
  requestedUrl: `${BASES[scenario.surface]}${scenario.path}`,
  finalUrl: `${BASES[scenario.surface]}${scenario.path}`,
  error: null,
  performance: 0.95,
  accessibility: 0.95,
  cls: 0,
  page: pageOf(scenario),
})

const script = (name: string, gzip = 1000): ExternalScript => ({
  name,
  bytes: gzip * 3,
  gzip,
  sha256: name.padEnd(64, "0").slice(0, 64),
})
const RUM = script("/_astro/rum-client.0123456789.js")
const rf2Of = (scenario: Scenario): Rf2Sample => ({
  id: scenario.id,
  requestedUrl: `${BASES[scenario.surface]}${scenario.path}`,
  external: [script("/_astro/client.Ab12.js"), script("/_astro/theme.Cd34.js"), RUM],
  inline: [
    { position: 0, type: "classic", bytes: 300, gzip: 200, sha256: "a".repeat(64) },
    { position: 2, type: "module", bytes: 90, gzip: 80, sha256: "b".repeat(64) },
  ],
  inert: [
    { position: 1, type: "application/ld+json", bytes: 90, gzip: 80, sha256: "c".repeat(64) },
  ],
  missing: [],
  page: pageOf(scenario),
})

const everyRf1 = () =>
  plan.rf1.flatMap((scenario) =>
    Array.from({ length: RUNS }, (_, index) => rf1Of(scenario, index + 1))
  )
const everyRf2 = () => plan.rf2.map(rf2Of)
const judge = (rf1: readonly Rf1Sample[], rf2: readonly Rf2Sample[]) =>
  problemsOf({ plan, bases: BASES, rf1, rf2 })

/** The same samples with one of them changed. */
const withRf1 = (change: Partial<Rf1Sample>, index = 7) =>
  judge(
    everyRf1().map((sample, at) => (at === index ? { ...sample, ...change } : sample)),
    everyRf2()
  )
const withRf2 = (id: string, change: (sample: Rf2Sample) => Partial<Rf2Sample>) =>
  judge(
    everyRf1(),
    everyRf2().map((sample) => (sample.id === id ? { ...sample, ...change(sample) } : sample))
  )

describe("samples of RF1 (CA-35)", () => {
  it("accepts every planned sample at the limits", () => {
    expect(judge(everyRf1(), everyRf2())).toEqual([])
    expect(everyRf1()).toHaveLength(18)
  })

  it("fails with a single sample below a limit, whatever the others are", () => {
    for (const [change, problem] of [
      [{ performance: 0.9499 }, "performance is 0.9499, below 0.95"],
      [{ accessibility: 0.94 }, "accessibility is 0.94, below 0.95"],
      // Lighthouse shows it as 0, and it is not.
      [{ cls: 0.0001 }, "CLS is 0.0001, above 0"],
    ] as const) {
      for (const index of [0, 7, 17]) {
        const { id, run } = everyRf1()[index] ?? { id: "", run: 0 }
        expect(withRf1(change, index)).toEqual([`RF1 ${id} run ${run}: ${problem}`])
      }
    }
  })

  it("fails with a metric that is absent or is not a number", () => {
    for (const key of ["performance", "accessibility", "cls"] as const) {
      for (const value of [null, Number.NaN, Number.POSITIVE_INFINITY, -1, "1" as never]) {
        expect(withRf1({ [key]: value }), `${key} ${String(value)}`).toHaveLength(1)
      }
    }
    expect(withRf1({ performance: 95 })).toHaveLength(1)
  })

  it("fails with a run that is missing, repeated or not planned", () => {
    const samples = everyRf1()
    const [first] = samples
    if (!first) throw new Error("no samples")
    expect(judge(samples.slice(1), everyRf2())).toEqual([
      "RF1 static home en light: 0 samples of run 1 instead of 1",
    ])
    expect(judge([...samples, first], everyRf2())).toEqual([
      "RF1 static home en light: 2 samples of run 1 instead of 1",
    ])
    // The same run three times is not three runs.
    expect(
      judge(
        samples.map((sample) => ({ ...sample, run: 1 })),
        everyRf2()
      )
    ).toHaveLength(18)
    expect(judge([...samples, { ...first, run: 4 }], everyRf2())).toEqual([
      "RF1 static home en light run 4: was not planned",
    ])
    expect(judge([...samples, { ...first, id: "real blog en light" }], everyRf2())).toEqual([
      "RF1 real blog en light run 1: was not planned",
    ])
  })

  it("fails with another tool, browser or form factor, or with an error of the run", () => {
    for (const change of [
      { lighthouse: "12.8.1" },
      { browser: "Mozilla/5.0 Chrome/161.0.0.0" },
      { browser: "Mozilla/5.0 HeadlessChrome/160.0.0.0" },
      { formFactor: "desktop" },
      { error: "NO_FCP" },
    ]) {
      expect(withRf1(change), JSON.stringify(change)).toHaveLength(1)
    }
  })

  it("fails with a page that is not the planned one, even if it is fast and answers 200", () => {
    const scenario = plan.rf1[2]
    if (!scenario) throw new Error("no scenario")
    const good = pageOf(scenario)
    const pages: [string, Partial<PageState>][] = [
      ["a fast error", { status: 404 }],
      ["an unknown status", { status: 0 }],
      ["a redirect", { redirects: 1 }],
      ["another address", { url: `${BASES.real}/pt-br` }],
      ["another surface", { url: `${BASES.test}/` }],
      ["another language", { lang: "pt-BR" }],
      ["another title", { title: "Error" }],
      ["another description", { description: null }],
      ["another canonical", { canonical: "http://127.0.0.1/" }],
      ["no visible heading", { headings: [] }],
      ["another heading", { headings: ["Something went wrong"] }],
      ["a second heading", { headings: [...good.headings, "Another"] }],
      ["another theme", { theme: "dark" }],
      ["no island", { islands: [] }],
      ["an island that did not start", { islands: [{ name: "ThemeToggle", hydrated: false }] }],
      ["one more island", { islands: [...good.islands, { name: "Other", hydrated: true }] }],
      ["the mark of the test content", { contentSource: ["test"] }],
      ["no RUM, as in the default build", { rum: 0 }],
      ["the RUM twice", { rum: 2 }],
    ]
    for (const [name, change] of pages) {
      expect(withRf1({ page: { ...good, ...change } }), name).toHaveLength(1)
    }
    expect(withRf1({ page: null })).toHaveLength(1)
    expect(withRf1({ finalUrl: `${BASES.real}/other` })).toHaveLength(1)
    expect(withRf1({ requestedUrl: `${BASES.real}/other` })).toHaveLength(1)
  })

  it("requires the mark, once, in the image with test content", () => {
    const index = everyRf1().findIndex(({ id }) => id.startsWith("test"))
    const page = everyRf1()[index]?.page
    if (!page) throw new Error("no page")
    for (const contentSource of [[], ["test", "test"], ["site"]]) {
      expect(withRf1({ page: { ...page, contentSource } }, index)).toHaveLength(1)
    }
  })
})

describe("samples of RF2 (CA-35, CA-40)", () => {
  const ID = "real home en light"

  it("adds what runs and not the data blocks, up to the budget of the page", () => {
    const fill = (total: number) =>
      withRf2("real home en light", ({ external }) => ({
        external: external.map((entry, index) =>
          index === 0 ? { ...entry, gzip: total - 2000 - 280 } : entry
        ),
      })).filter((problem) => problem.includes("budget"))
    expect(fill(105_624)).toEqual([])
    expect(fill(105_625)).toEqual([
      `RF2 ${ID}: 105625 bytes of JavaScript, above the budget of 105624`,
    ])
  })

  it("fails when a planned state is missing on both sides, or repeated", () => {
    const common = everyRf2().filter(({ id }) => !id.endsWith("home en dark"))
    expect(judge(everyRf1(), common)).toEqual([
      "RF2 real home en dark: 0 samples instead of 1",
      "RF2 test home en dark: 0 samples instead of 1",
    ])
    expect(judge(everyRf1(), [])).toHaveLength(plan.rf2.length)
    const [first] = everyRf2()
    if (!first) throw new Error("no samples")
    expect(judge(everyRf1(), [...everyRf2(), first])).toContain(
      `RF2 ${first.id}: 2 samples instead of 1`
    )
    expect(judge(everyRf1(), [...everyRf2(), { ...first, id: "real blog en light" }])).toContain(
      "RF2 real blog en light: was not planned"
    )
  })

  it("fails with any difference between the scripts of the two images", () => {
    const changes: [string, (sample: Rf2Sample) => Partial<Rf2Sample>][] = [
      [
        "another hash in the name",
        ({ external: [first, ...rest] }) => ({
          external: [...(first ? [{ ...first, name: "/_astro/client.Zz99.js" }] : []), ...rest],
        }),
      ],
      [
        "one byte of the same length",
        ({ external: [first, ...rest] }) => ({
          external: [...(first ? [{ ...first, sha256: "f".repeat(64) }] : []), ...rest],
        }),
      ],
      ["one more", ({ external }) => ({ external: [...external, script("/_astro/x.js")] })],
      ["one less", ({ external }) => ({ external: external.slice(1) })],
      ["one twice", ({ external }) => ({ external: [...external, ...external.slice(0, 1)] })],
      [
        "an inline one changed",
        ({ inline }) => ({ inline: inline.map((entry) => ({ ...entry, sha256: "e".repeat(64) })) }),
      ],
      [
        "an inline one moved",
        ({ inline }) => ({
          inline: inline.map((entry) => ({ ...entry, position: entry.position + 1 })),
        }),
      ],
      [
        "an inline one of another type",
        ({ inline }) => ({ inline: inline.map((entry) => ({ ...entry, type: "classic" })) }),
      ],
    ]
    for (const [name, change] of changes) {
      for (const side of ["real", "test"]) {
        const problems = withRf2(`${side} home pt-BR dark`, change)
        expect(problems.length, `${name} in ${side}`).toBeGreaterThan(0)
        for (const problem of problems) {
          expect(problem, name).toMatch(/^RF2 home pt-BR dark: .* only in the (?:real|test) image/)
        }
      }
    }
    // The order of the network is not a difference, and neither is what the data blocks say.
    const { external } = everyRf2()[0] ?? { external: [] }
    expect(withRf2(ID, () => ({ external: external.toReversed() }))).toEqual([])
    expect(withRf2(ID, () => ({ inert: [] }))).toEqual([])
  })

  it("compares the whole digest of each script, not only its start", () => {
    // Synthetic records: the only difference is the last digit of the field.
    const almost = (sha256: string) => sha256.slice(0, -1) + (sha256.endsWith("1") ? "2" : "1")
    const changes: Record<"external" | "inline", (sample: Rf2Sample) => Partial<Rf2Sample>> = {
      external: ({ external: [first, ...rest] }) => ({
        external: [...(first ? [{ ...first, sha256: almost(first.sha256) }] : []), ...rest],
      }),
      inline: ({ inline: [first, ...rest] }) => ({
        inline: [...(first ? [{ ...first, sha256: almost(first.sha256) }] : []), ...rest],
      }),
    }
    for (const [name, change] of Object.entries(changes)) {
      const problems = withRf2("test home en light", change)
      expect(problems, name).toHaveLength(2)
      expect(problems[0], name).toMatch(/^RF2 home en light: .* only in the real image$/)
      expect(problems[1], name).toMatch(/^RF2 home en light: .* only in the test image$/)
      // The same records on both sides are equal.
      const both = everyRf2().map((sample) => ({ ...sample, ...change(sample) }))
      expect(judge(everyRf1(), both), name).toEqual([])
    }
  })

  it("fails without the RUM, or with it twice, even when both images agree", () => {
    for (const change of [
      (sample: Rf2Sample) => ({ external: sample.external.filter((entry) => entry !== RUM) }),
      (sample: Rf2Sample) => ({ external: [...sample.external, RUM] }),
    ]) {
      const samples = everyRf2().map((sample) => ({ ...sample, ...change(sample) }))
      const problems = judge(everyRf1(), samples)
      expect(problems).toHaveLength(plan.rf2.length)
      expect(problems[0]).toMatch(/^RF2 real home en light: the RUM was loaded [02] times/)
    }
  })

  it("fails when the application did not load, even if both images agree", () => {
    const missing = ["/_astro/theme.Cd34.js"]
    const samples = everyRf2().map((sample) => ({
      ...sample,
      missing,
      external: sample.external.filter(({ name }) => !missing.includes(name)),
    }))
    const problems = judge(everyRf1(), samples)
    expect(problems).toHaveLength(plan.rf2.length)
    expect(problems[0]).toBe("RF2 real home en light: /_astro/theme.Cd34.js did not load")
  })

  it("fails with another state or page", () => {
    const [scenario] = plan.rf2
    if (!scenario) throw new Error("no scenario")
    const page = pageOf(scenario)
    for (const change of [{ theme: "dark" as const }, { status: 404 }, { islands: [] }]) {
      expect(withRf2(scenario.id, () => ({ page: { ...page, ...change } }))).toHaveLength(1)
    }
    expect(withRf2(scenario.id, () => ({ page: null }))).toHaveLength(1)
    expect(withRf2(scenario.id, () => ({ requestedUrl: BASES.test }))).toHaveLength(1)
  })
})
