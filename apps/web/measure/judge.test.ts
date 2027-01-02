import { describe, expect, it } from "vitest"

import { sitePages } from "../src/content/pages.ts"
import { parseContent } from "../src/content/schema.ts"
import { routeForPath } from "../src/rum/contract.ts"
import { emptyContent } from "../src/test/content.ts"
import { inventedSeo } from "../src/test/seo.ts"
import { readTestContent } from "../src/test/test-content.ts"
import { readMessages } from "./current-plan.ts"
import { problemsOf } from "./judge.ts"
import { OTHER, type PageEvidence } from "./evidence.ts"
import { EXPECTATIONS, planOf, rumScenarios, RUNS, type Scenario } from "./plan.ts"
import { HEADING_ONLY } from "./proofs.ts"
import type {
  AddedScript,
  AskedFile,
  DocumentScripts,
  ExternalScript,
  FileRun,
  Rf1Sample,
  Rf2Sample,
  RumProof,
} from "./samples.ts"
import { addressOf, NO_ADDRESS } from "./script-names.ts"

const BASES = {
  static: "http://127.0.0.1:4321",
  real: "https://127.0.0.1:8443",
  test: "https://127.0.0.1:8444",
}
// The images are not of the commit of the checkout, as in a pull request.
const IMAGES = `1.2.3+${"d".repeat(40)}`
const BUILDS = { static: `1.2.3+${"a".repeat(40)}`, real: IMAGES, test: IMAGES }
const NOW = new Date("2026-12-29T12:00:00Z")
/** Each content has its own texts, so that one in the place of another is noticed. */
const TEXTS = {
  seo: { real: inventedSeo("site"), test: inventedSeo("test") },
  messages: readMessages(),
}
const plan = planOf(
  {
    real: sitePages(parseContent(emptyContent(), NOW)),
    test: sitePages(readTestContent(NOW)),
  },
  TEXTS
)

const pageOf = ({ surface, path, theme, expected }: Scenario): PageEvidence => ({
  url: `${BASES[surface]}${path}`,
  status: 200,
  redirects: 0,
  lang: expected.lang,
  title: expected.title,
  description: expected.description,
  canonical: expected.canonical,
  headings: [expected.heading],
  body: expected.body,
  theme,
  islands: expected.islands.map((name) => ({ name, hydrated: true })),
  contentSource: expected.contentSource,
  build: BUILDS[surface],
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
  performance: { score: 0.95, points: 9_500, weight: 100 },
  accessibility: { score: 0.95, points: 13_300, weight: 140 },
  cls: 0,
  page: pageOf(scenario),
})

const own = (path: string) => addressOf("http://own", `http://own${path}`)
const script = (
  name: string,
  sha256 = name.padEnd(64, "0").slice(0, 64),
  textSha256 = sha256,
  moduleTextSha256 = sha256
): ExternalScript => ({
  address: own(name),
  from: [],
  received: 1,
  bytes: 3000,
  gzip: 1000,
  sha256,
  textSha256,
  moduleTextSha256,
})
const refOf = ({ address, from, sha256, textSha256 }: ExternalScript) => ({
  ...{ address, from, sha256, textSha256 },
})
const runOf = (script: ExternalScript, classic = 0, module = 1): FileRun => ({
  ...{ address: script.address, file: refOf(script) },
  textSha256: module > 0 ? script.moduleTextSha256 : script.textSha256,
  ...{ classic, module },
})
/** The request of a file that did not move, once. */
const askOf = (script: ExternalScript): AskedFile => ({
  ...{ way: [script.address], file: refOf(script), times: 1, ahead: 0 },
})
/** Without the runs, and the tag, of a file that only changed in what arrived: each is a problem of its own. */
const withoutRuns = (problems: readonly string[]) =>
  problems.filter((problem) => !/: (?:the way of a run|script tag \d+) \(/.test(problem))
/** The page of a sample, with what a test changes in it, and the frames that it has. */
const documentsOf = (
  { documents: [page, ...frames] }: Pick<Rf2Sample, "documents">,
  change: (page: DocumentScripts) => Partial<DocumentScripts>
): Pick<Rf2Sample, "documents"> => ({
  documents: page ? [{ ...page, ...change(page) }, ...frames] : [],
})
const RUM = script("/_astro/rum-client.0123456789.js", "0123456789".padEnd(64, "a"))
const FILES = [script("/_astro/client.Ab12.js"), script("/_astro/theme.Cd34.js"), RUM]
const rf2Of = (scenario: Scenario): Rf2Sample => ({
  id: scenario.id,
  requestedUrl: `${BASES[scenario.surface]}${scenario.path}`,
  external: FILES,
  inline: [
    { position: 0, type: "classic", runs: 1, bytes: 300, gzip: 200, sha256: "a".repeat(64) },
    { position: 2, type: "module", runs: 1, bytes: 90, gzip: 80, sha256: "b".repeat(64) },
  ],
  declared: [{ position: 3, type: "module", address: RUM.address }],
  documents: [
    { frame: null, files: FILES.map((file) => runOf(file)), asked: FILES.map(askOf), added: [] },
  ],
  inert: [
    {
      position: 1,
      type: "application/ld+json",
      runs: 0,
      bytes: 90,
      gzip: 80,
      sha256: "c".repeat(64),
    },
  ],
  missing: [],
  unmeasured: [],
  page: pageOf(scenario),
})

const everyRf1 = () =>
  plan.rf1.flatMap((scenario) =>
    Array.from({ length: RUNS }, (_, index) => rf1Of(scenario, index + 1))
  )
const everyRf2 = () => plan.rf2.map(rf2Of)
const everyRum = (): RumProof[] =>
  rumScenarios(plan).map(({ id, surface, path, theme, profile }) => ({
    id,
    theme,
    profile,
    requestedUrl: `${BASES[surface]}${path}`,
    sent: 1,
    refused: 0,
    build: BUILDS[surface],
    route: routeForPath(path),
  }))
const judge = (
  rf1: readonly Rf1Sample[],
  rf2: readonly Rf2Sample[],
  rum: readonly RumProof[] = everyRum()
) => problemsOf({ plan, bases: BASES, builds: BUILDS, rf1, rf2, rum })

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
      [
        { performance: { score: 0.94, points: 9_400, weight: 100 } },
        "performance is 0.94, below 0.95",
      ],
      // Lighthouse shows both as 0.95.
      [
        { performance: { score: 0.95, points: 9_460, weight: 100 } },
        "performance is 0.946 (0.95 in Lighthouse), below 0.95",
      ],
      [
        { accessibility: { score: 0.95, points: 17_500, weight: 185 } },
        "accessibility is 0.9459 (0.95 in Lighthouse), below 0.95",
      ],
      // The nearest ones to the limit of each category, which no text rounds up to it.
      [
        { performance: { score: 0.95, points: 9_495, weight: 100 } },
        "performance is 0.9495 (0.95 in Lighthouse), below 0.95",
      ],
      [
        { accessibility: { score: 0.95, points: 34_100, weight: 359 } },
        "accessibility is 0.9498 (0.95 in Lighthouse), below 0.95",
      ],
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
    for (const key of ["performance", "accessibility"] as const) {
      for (const [value, problem] of [
        [null, "was not measured"],
        [0.95, "contradicts its audits"],
        [{ score: 95, points: 9_500, weight: 100 }, "contradicts its audits"],
        [{ score: 0.96, points: 9_500, weight: 100 }, "contradicts its audits"],
        // Good numbers do not make up for a score that Lighthouse shows below the limit.
        [{ score: 0.94, points: 9_500, weight: 100 }, "contradicts its audits"],
      ] as const) {
        const found = withRf1({ [key]: value })
        expect(found, JSON.stringify(value)).toHaveLength(1)
        expect(found[0]).toContain(`: ${key} ${problem}`)
      }
    }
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
      "RF1 static home en light: a run was not planned",
    ])
    expect(judge([...samples, { ...first, id: "real blog en light" }], everyRf2())).toEqual([
      "RF1: a sample was not planned",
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
    const pages: [string, Partial<Record<keyof PageEvidence, unknown>>][] = [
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
      ["the same heading twice", { headings: [...good.headings, ...good.headings] }],
      ["no word of its body", { body: null }],
      ["another body", { body: OTHER }],
      ["another theme", { theme: "dark" }],
      ["no island", { islands: [] }],
      ["an island that did not start", { islands: [{ name: "ThemeToggle", hydrated: false }] }],
      ["one more island", { islands: [...good.islands, { name: "Other", hydrated: true }] }],
      ["the mark of the test content", { contentSource: ["test"] }],
      ["no RUM, as in the default build", { rum: 0 }],
      ["the RUM twice", { rum: 2 }],
      // The tag is there, and with these the RUM does nothing.
      ["a build without a commit", { build: "1.2.3+local" }],
      ["no build", { build: null }],
      ["the build of the static pages", { build: BUILDS.static }],
    ]
    for (const [name, change] of pages) {
      expect(withRf1({ page: { ...good, ...change } as PageEvidence }), name).toHaveLength(1)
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

describe("proof of what the pages show (CA-35)", () => {
  it("is never a text as the browser read it, even when it is the right one", () => {
    const [title, description, heading] = ["A title", "A description", "A heading"]
    const home = { title, description, heading }
    const seo = { en: { locale: "en", home }, "pt-BR": { locale: "pt-BR", home } } as const
    const pages = sitePages(parseContent(emptyContent(), NOW))
    const own = planOf({ real: pages, test: pages }, { ...TEXTS, seo: { real: seo, test: seo } })
    // Their types already forbid it, but a file has no types.
    const asRead = <T extends { readonly page: PageEvidence | null }>(sample: T): T => ({
      ...sample,
      page: { ...sample.page, title, description, headings: [heading] },
    })
    const samples = { rf1: everyRf1().map(asRead), rf2: everyRf2().map(asRead) }
    const problems = problemsOf({
      ...{ plan: own, bases: BASES, builds: BUILDS, rum: everyRum() },
      ...samples,
    })
    const refused = (field: string) => problems.filter((problem) => problem.includes(field)).length
    const every = samples.rf1.length + samples.rf2.length
    expect([
      refused("the title is"),
      refused("the description is"),
      refused("headings are"),
    ]).toEqual([every, every, every])
  })

  it("has the body of any page but the home, however right its heading is", () => {
    const home = plan.rf1.find(({ id }) => id === "real home en light")
    if (!home) throw new Error("no scenario")
    const about: Scenario = {
      ...home,
      id: "real about en light",
      route: "about",
      path: "/about",
      expected: { ...home.expected, canonical: "https://alfredopetri.dev.br/about" },
    }
    const runs = Array.from({ length: RUNS }, (_, index) => index + 1)
    const problems = problemsOf({
      plan: { rf1: [about], rf2: [about], absences: [] },
      ...{ bases: BASES, builds: BUILDS },
      rf1: runs.map((run) => rf1Of(about, run)),
      rf2: [rf2Of(about)],
      rum: [],
    }).filter((problem) => !problem.startsWith("RUM "))
    // One for each sample, and nothing else is wrong with them. The plan of the home says that it has
    // nothing else, and is no word for another page.
    expect(problems.map((problem) => problem.split(": ")[0])).toEqual([
      ...runs.map((run) => `RF1 real about en light run ${run}`),
      "RF2 real about en light",
    ])
  })

  it("is of the content of its image, unless both have the same text (CA-48)", () => {
    const pages = sitePages(parseContent(emptyContent(), NOW))
    const problemsWith = (test: typeof TEXTS.seo.test) => {
      const own = planOf({ real: pages, test: pages }, { ...TEXTS, seo: { ...TEXTS.seo, test } })
      // The image with test content shows what the real one has to, in everything else as it should.
      const shown = new Map(own.rf2.map((scenario) => [scenario.id, scenario.expected]))
      const rf2 = own.rf2.map((scenario) => {
        const other = shown.get(scenario.id.replace("test ", "real ")) ?? scenario.expected
        const { title, description, heading } = other
        const page = { ...pageOf(scenario), title, description, headings: [heading] }
        return { ...rf2Of(scenario), page }
      })
      return problemsOf({
        ...{ plan: { ...own, rf1: [] }, bases: BASES, builds: BUILDS },
        ...{ rf1: [], rf2, rum: [] },
      }).filter((problem) => !problem.startsWith("RUM "))
    }
    const problems = problemsWith(TEXTS.seo.test)
    expect(problems).toHaveLength(12)
    expect(problems.every((problem) => problem.startsWith("RF2 test home "))).toBe(true)
    expect(problemsWith(TEXTS.seo.real)).toEqual([])
  })

  it("is enough with the body of the plan, and refuses any other one", () => {
    const pages = {
      ...sitePages(parseContent(emptyContent(), NOW)),
      about: { en: "/about", "pt-BR": "/pt-br/sobre" },
    }
    const own = planOf({ real: pages, test: pages }, TEXTS, {
      ...EXPECTATIONS,
      about: {
        ...{ heading: "nav.about", islands: ["ThemeToggle"] },
        texts: () => ({ title: "About title", description: "About description" }),
        body: (source, locale) => [["paragraph", `Invented ${source} text in ${locale}.`]],
      },
    })
    const about = own.rf2.filter(({ id }) => id.endsWith(" about en light"))
    const problemsWith = (change: (page: PageEvidence) => object) =>
      problemsOf({
        plan: { rf1: [], rf2: about, absences: [] },
        ...{ bases: BASES, builds: BUILDS },
        ...{ rf1: [], rum: [] },
        rf2: about.map((scenario) => {
          const page = pageOf(scenario)
          return { ...rf2Of(scenario), page: { ...page, ...change(page) } }
        }),
      }).filter((problem) => !problem.startsWith("RUM "))
    expect(about).toHaveLength(2)
    expect(problemsWith(() => ({}))).toEqual([])
    const [real, test] = about.map(({ expected }) => expected.body)
    // Each image has a content of its own.
    expect(real).not.toEqual(test)
    const others: Record<string, (page: PageEvidence) => object> = {
      absent: () => ({ body: undefined }),
      "not read": () => ({ body: null }),
      "another value": () => ({ body: OTHER }),
      "the word for the home": () => ({ body: HEADING_ONLY }),
      "the proof of the title": ({ title }) => ({ body: title }),
      "the body of the other image": ({ contentSource }) => ({
        body: contentSource.length > 0 ? real : test,
      }),
    }
    for (const [name, change] of Object.entries(others)) {
      expect(problemsWith(change), name).toEqual(
        about.map(({ id }) => `RF2 ${id}: the body is not the expected one`)
      )
    }
  })
})

describe("samples of RF2 (CA-35, CA-40)", () => {
  const ID = "real home en light"

  it("adds what runs and not the data blocks, up to the budget of the page", () => {
    // The same file has the same sizes in every page.
    const fill = (total: number) =>
      judge(
        everyRf1(),
        everyRf2().map((sample) => ({
          ...sample,
          external: sample.external.map((entry, index) =>
            index === 0 ? { ...entry, bytes: 300_000, gzip: total - 2000 - 280 } : entry
          ),
        }))
      )
    expect(fill(105_624)).toEqual([])
    expect(fill(105_625)).toEqual(
      plan.rf2.map(({ id }) => `RF2 ${id}: 105625 bytes of JavaScript, above the budget of 105624`)
    )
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
      "RF2: a sample was not planned"
    )
  })

  it("fails with any difference between the scripts of the two images", () => {
    const changes: [string, (sample: Rf2Sample) => Partial<Rf2Sample>][] = [
      [
        "another hash in the name",
        ({ external: [first, ...rest] }) => ({
          external: [
            ...(first ? [{ ...first, address: own("/_astro/client.Zz99.js") }] : []),
            ...rest,
          ],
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
        ({ inline }) => ({
          inline: inline.map((entry, index) => ({ ...entry, sha256: `${index}e`.repeat(32) })),
        }),
      ],
      ...(
        [
          ["a file that ran again", (file) => [runOf(file, 0, 2)]],
          ["a file that ran the other way", (file) => [runOf(file, 1, 0)]],
          ["a file that did not run", () => []],
          [
            "a file that had another address there",
            (file) => [{ ...runOf(file), address: own("/_astro/client.Ab12.js#x") }],
          ],
        ] as const satisfies readonly [string, (file: ExternalScript) => FileRun[]][]
      ).map(([name, change]): [string, (sample: Rf2Sample) => Partial<Rf2Sample>] => [
        name,
        (sample) =>
          documentsOf(sample, ({ files }) => ({
            files: [...sample.external.slice(0, 1).flatMap(change), ...files.slice(1)],
          })),
      ]),
      [
        "a file that ran in a frame",
        (sample) => {
          const [first, ...rest] = sample.documents[0]?.files ?? []
          return {
            documents: [
              { frame: null, files: rest, asked: [], added: [] },
              { frame: own("/frame"), files: first ? [first] : [], asked: [], added: [] },
            ],
          }
        },
      ],
      [
        "a tag of another address",
        () => ({
          declared: [{ position: 3, type: "module", address: own("/_astro/client.Ab12.js#x") }],
        }),
      ],
      [
        "a tag of another type",
        ({ declared }) => ({ declared: declared.map((tag) => ({ ...tag, type: "classic" })) }),
      ],
      [
        "a tag in another place",
        ({ declared }) => ({ declared: declared.map((tag) => ({ ...tag, position: 4 })) }),
      ],
      ["a tag twice", ({ declared }) => ({ declared: [...declared, ...declared] })],
      [
        "a file that came by another way",
        ({ external: [first, ...rest] }) => ({
          external: [...(first ? [{ ...first, from: [own("/moved.js")] }] : []), ...rest],
        }),
      ],
      [
        "a file of another server",
        ({ external: [first, ...rest] }) => ({
          external: [
            ...(first
              ? [{ ...first, address: addressOf("http://own", "http://x/_astro/client.Ab12.js") }]
              : []),
            ...rest,
          ],
        }),
      ],
      [
        "a file that arrived again",
        ({ external: [first, ...rest] }) => ({
          external: [...(first ? [{ ...first, received: 2 }] : []), ...rest],
        }),
      ],
      [
        "an inline one that did not run",
        ({ inline }) => ({ inline: inline.map((entry) => ({ ...entry, runs: 0 })) }),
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
        // A tag that no run is of any more, or a run that cannot be, is also a problem of its own sample.
        const own = new RegExp(`^RF2 ${side} home pt-BR dark: (?:script tag|the way of a run) `)
        const others = problems.filter((problem) => !own.test(problem))
        expect(others.length, `${name} in ${side}`).toBeGreaterThan(0)
        for (const problem of others) {
          expect(problem, name).toMatch(/^RF2 home pt-BR dark: .* only in the (?:real|test) image/)
        }
      }
    }
    // The order of the network is not a difference, and neither is what the data blocks say.
    const { external } = everyRf2()[0] ?? { external: [] }
    expect(withRf2(ID, () => ({ external: external.toReversed() }))).toEqual([])
    expect(
      withRf2(ID, (sample) => documentsOf(sample, ({ files }) => ({ files: files.toReversed() })))
    ).toEqual([])
    expect(withRf2(ID, () => ({ inert: [] }))).toEqual([])
  })

  it("takes the bytes of a file once, however many times it ran", () => {
    const again = everyRf2().map((sample) => ({
      ...sample,
      external: sample.external.map((entry) => ({
        ...entry,
        ...{ bytes: 90_000, gzip: 35_000 },
      })),
      ...documentsOf(sample, ({ files }) => ({
        files: files.map((run) => ({ ...run, classic: 9, module: 9 })),
      })),
    }))
    expect(judge(everyRf1(), again).filter((problem) => problem.includes("budget"))).toEqual([])
    // One that the browser had kept, and that came by another way, costs nothing more.
    const kept = again.map((sample) => ({
      ...sample,
      external: sample.external.flatMap((entry) => [
        entry,
        { ...entry, from: [own("/moved.js")], received: 0 },
      ]),
    }))
    expect(judge(everyRf1(), kept).filter((problem) => problem.includes("budget"))).toEqual([])
    // Each time that it arrived is JavaScript that was delivered.
    const twice = again.map((sample) => ({
      ...sample,
      external: sample.external.map((entry, index) =>
        index === 0 ? { ...entry, received: 2 } : entry
      ),
    }))
    const problems = judge(everyRf1(), twice).filter((problem) => problem.includes("budget"))
    expect(problems).toHaveLength(plan.rf2.length)
    expect(problems[0]).toContain(`${35_000 * 4 + 280} bytes`)
  })

  it("fails with any worker, even when both images have the same one", () => {
    const samples = everyRf2().map((sample) => ({
      ...sample,
      unmeasured: ["shared worker" as const],
    }))
    const problems = judge(everyRf1(), samples)
    expect(problems).toHaveLength(plan.rf2.length)
    expect(problems[0]).toBe(
      "RF2 real home en light: a shared worker started, and what it ran was not measured"
    )
  })

  it("fails with a script whose origin is not known, even in both images", () => {
    const samples = everyRf2().map((sample) => ({ ...sample, unmeasured: ["untraced" as const] }))
    const problems = judge(everyRf1(), samples)
    expect(problems).toHaveLength(plan.rf2.length)
    expect(problems[0]).toBe(
      "RF2 real home en light: a script ran or arrived, and its origin is not known"
    )
  })

  it("counts and compares what the page added while it started", () => {
    const added = (gzip: number, digit = "5"): AddedScript => ({
      type: "classic",
      address: NO_ADDRESS,
      bytes: gzip * 2,
      gzip,
      sha256: digit.repeat(64),
    })
    const name = (digit: string) =>
      `script added by the page (classic, 1000 bytes, 500 with gzip, ${digit.repeat(64)}, address none)`
    const inPage = (scripts: readonly AddedScript[]) => (sample: Rf2Sample) =>
      documentsOf(sample, () => ({ added: scripts }))
    // Only one of the images, another text and one time more.
    expect(withRf2("test home en light", inPage([added(500)]))).toEqual([
      `RF2 home en light: ${name("5")} only in the test image`,
    ])
    const both = (own: (surface: string) => AddedScript[]) =>
      judge(
        everyRf1(),
        everyRf2().map((sample) => ({
          ...sample,
          ...inPage(own(sample.id.split(" ")[0] ?? ""))(sample),
        }))
      )
    expect(both((surface) => [added(500, surface === "real" ? "5" : "6")])).toHaveLength(8)
    expect(
      both((surface) => (surface === "real" ? [added(500)] : [added(500), added(500)]))
    ).toHaveLength(4)
    // The same code from another address.
    const [data, base64, blob, named] = [
      { address: addressOf("http://own", "data:text/javascript,1") },
      { address: addressOf("http://own", "data:text/javascript;base64,MQ==") },
      { address: addressOf("http://own", "blob:http://own/1") },
      { address: addressOf("http://own", "blob:http://own/2#x") },
    ]
    for (const [left, right] of [
      [{}, blob],
      [{}, data],
      [data, base64],
      [data, blob],
      [blob, named],
    ]) {
      expect(
        both((surface) => [{ ...added(500), ...(surface === "real" ? left : right) }])
      ).toHaveLength(8)
    }
    // The same in both is not a difference, and still takes its part of the budget.
    expect(both(() => [added(500)])).toEqual([])
    const large = both(() => [added(105_624)])
    expect(large).toHaveLength(plan.rf2.length)
    expect(large[0]).toMatch(/^RF2 real home en light: \d+ bytes of JavaScript, above the budget/)
  })

  it("compares each way to a file, in its document and as many times as it was asked for", () => {
    const [first] = FILES
    if (!first) throw new Error("no files")
    const file = { address: first.address, from: [own("/a.js")], sha256: first.sha256 }
    const way = (part: string, times = 1) => ({
      ...{ way: [own(`/a.js${part}`), own("/b.js#z")], file, times, ahead: 0 },
    })
    const both = (left: readonly object[], right: readonly object[]) =>
      judge(
        everyRf1(),
        everyRf2().map((sample) => ({
          ...sample,
          ...documentsOf(sample, () => ({
            asked: (sample.id.startsWith("real") ? left : right) as DocumentScripts["asked"],
          })),
        }))
      )
    for (const [left, right] of [
      [[way("#x")], [way("#y")]],
      [[way("#x")], []],
      [[way("#x")], [way("#x", 2)]],
      [[way("#x")], [{ ...way("#x"), ahead: 1 }]],
      [[way("#x"), way("#y")], [way("#x")]],
      [[way("#x")], [{ ...way("#x"), file: { ...file, sha256: "f".repeat(64) } }]],
      [[way("#x")], [{ ...way("#x"), way: [own("/a.js#x"), own("/b.js#q")] }]],
    ]) {
      const problems = both(left ?? [], right ?? [])
      expect(problems.length).toBeGreaterThan(0)
      expect(problems[0]).toMatch(/way to a file \(own sha256:[0-9a-f]{64}, then own sha256:/)
      expect(both(left ?? [], left ?? [])).toEqual([])
    }
    expect(both([way("#x"), way("#y")], [way("#y"), way("#x")])).toEqual([])
    // It is no JavaScript of its own.
    expect(both([way("#x", 9)], [way("#x", 9)])).toEqual([])
    // One that did not move is only told to know who could have run it.
    expect(both([way("#x"), askOf(first)], [way("#x")])).toEqual([])
  })

  it("compares each document whole, with how many there are of each", () => {
    const [a, b, c] = ["/a.js", "/b.js", "/c.js"].map((path) => script(path))
    if (!a || !b || !c) throw new Error("no scripts")
    const added: AddedScript = {
      ...{ type: "classic", address: NO_ADDRESS, bytes: 2, gzip: 22, sha256: "5".repeat(64) },
    }
    const frame = (files: readonly ExternalScript[], scripts: readonly AddedScript[] = []) => ({
      ...{
        frame: own("/frame"),
        files: files.map((file) => runOf(file, 1, 0)),
        asked: [],
        added: scripts,
      },
    })
    const both = (left: readonly DocumentScripts[], right: readonly DocumentScripts[]) =>
      judge(
        everyRf1(),
        everyRf2().map((sample) => ({
          ...sample,
          external: [...sample.external, a, b, c],
          documents: [...sample.documents, ...(sample.id.startsWith("real") ? left : right)],
        }))
      )
    // The same files, as many times, of the same frames: only what ran together is not the same.
    for (const [left, right] of [
      [
        [frame([a, b]), frame([c])],
        [frame([a]), frame([b, c])],
      ],
      [
        [frame([a, b]), frame([a, b]), frame([c]), frame([c])],
        [frame([a, c]), frame([b, c]), frame([a, b])],
      ],
      [
        [frame([a], [added]), frame([b])],
        [frame([a]), frame([b], [added])],
      ],
      [[frame([], [added, added])], [frame([], [added]), frame([], [added])]],
      [[frame([a])], [frame([a]), frame([a])]],
    ]) {
      expect(both(left ?? [], right ?? []).length).toBeGreaterThan(0)
      expect(both(left ?? [], left ?? [])).toEqual([])
      // Neither the order of the frames nor the one of what each one ran is a difference.
      const other = (left ?? []).toReversed().map((each) => ({
        ...each,
        files: each.files.toReversed(),
      }))
      expect(both(left ?? [], other)).toEqual([])
    }
  })

  it("compares what the browser read of the same bytes, and the bytes of the same code", () => {
    const name = "/_astro/theme.Cd34.js"
    const plain = script(name)
    for (const [change, other] of [
      ["text", script(name, plain.sha256, "9".repeat(64))],
      ["module", script(name, plain.sha256, plain.textSha256, "9".repeat(64))],
      ["bytes", script(name, "9".repeat(64), plain.textSha256, plain.moduleTextSha256)],
    ] as const) {
      const files = FILES.map((file) =>
        file.address.sha256 === plain.address.sha256 ? other : file
      )
      const own = (sample: Rf2Sample) => ({
        external: files,
        ...documentsOf(sample, () => ({
          files: files.map((file) => runOf(file)),
          asked: files.map(askOf),
        })),
      })
      const problems = withRf2("test home en light", own)
      // The file and its run, in each of the two images.
      expect(problems, change).toHaveLength(4)
      expect(problems.filter((problem) => problem.endsWith("only in the real image"))).toHaveLength(
        2
      )
      // The same one in both is no difference.
      expect(
        judge(
          everyRf1(),
          everyRf2().map((sample) => ({ ...sample, ...own(sample) }))
        ),
        change
      ).toEqual([])
    }
  })

  it("looks for a run by the code that ran, and not by the file that it was given to", () => {
    // Both images say the same, and what ran is not the code of the file, nor of any other.
    const problems = judge(
      everyRf1(),
      everyRf2().map((sample) => ({
        ...sample,
        ...documentsOf(sample, ({ files: [first, ...files] }) => ({
          files: first ? [{ ...first, textSha256: "9".repeat(64) }, ...files] : [],
        })),
      }))
    )
    expect(problems).toHaveLength(plan.rf2.length)
    for (const problem of problems) expect(problem).toMatch(/: the way of a run .* is not known/)
  })

  it("has a single pair of sizes for the same bytes in every page of both images", () => {
    const [inline, other] = ["a".repeat(64), "b".repeat(64)]
    const same = (digest: string, sizes: number) =>
      `RF2: the same bytes (sha256:${digest}) have ${sizes} pairs of sizes, so both images have to be measured again`
    /** Each sample with another gzip for the first inline script, which a compressor could well have given. */
    const withGzip = (gzipOf: (id: string) => number, key: "inline" | "inert" = "inline") =>
      judge(
        everyRf1(),
        everyRf2().map((sample) => ({
          ...sample,
          [key]: sample[key].map((script, index) =>
            index === 0 ? { ...script, gzip: gzipOf(sample.id) } : script
          ),
        }))
      )
    const global = (problems: readonly string[]) =>
      problems.filter((problem) => problem.startsWith("RF2: "))

    expect(withGzip(() => 200)).toEqual([])
    // Alike in the two images, and not in every page of one of them.
    expect(withGzip((id) => (id.endsWith(" dark") ? 199 : 200))).toEqual([same(inline, 2)])
    expect(withGzip((id) => (id.includes(" en ") ? 199 : 200))).toEqual([same(inline, 2)])
    // Between the images, where it is also told by its place.
    const between = withGzip((id) => (id.startsWith("real") ? 199 : 200))
    expect(global(between)).toEqual([same(inline, 2)])
    expect(between).toHaveLength(1 + plan.rf2.length)
    expect(between.at(0)).toMatch(/inline script 0 \(classic, 300 bytes, 199 with gzip, /)
    let turn = 0
    expect(global(withGzip(() => 200 + turn++))).toEqual([same(inline, plan.rf2.length)])
    // The data blocks are not compared by their place, and one digest is still of the same bytes.
    expect(withGzip((id) => (id.startsWith("real") ? 79 : 80), "inert")).toEqual([
      same("c".repeat(64), 2),
    ])

    // One part and another one, in pages that are apart.
    const across = everyRf2().map((sample, index) => ({
      ...sample,
      ...(index === 0
        ? {
            inert: sample.inert.map((script) => ({
              ...script,
              bytes: 90,
              gzip: 81,
              sha256: other,
            })),
          }
        : {}),
    }))
    expect(judge(everyRf1(), across)).toEqual([same(other, 2)])
    // Another number of bytes for a digest is as impossible.
    const files = everyRf2().map((sample, index) => ({
      ...sample,
      external: sample.external.map((entry) =>
        index === 0 && entry === RUM ? { ...entry, bytes: entry.bytes + 1 } : entry
      ),
    }))
    expect(global(judge(everyRf1(), files))).toEqual([same(RUM.sha256, 2)])
    // What nobody can see from here: the same wrong number everywhere, which gzip could give.
    expect(withGzip(() => 199)).toEqual([])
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
      const problems = withoutRuns(withRf2("test home en light", change))
      expect(problems, name).toHaveLength(2)
      expect(problems[0], name).toMatch(/^RF2 home en light: .* only in the real image$/)
      expect(problems[1], name).toMatch(/^RF2 home en light: .* only in the test image$/)
      // The same records on both sides are equal.
      const both = everyRf2().map((sample) => ({ ...sample, ...change(sample) }))
      expect(withoutRuns(judge(everyRf1(), both)), name).toEqual([])
    }
  })

  it("fails without the RUM, or with it twice, even when both images agree", () => {
    for (const change of [
      (sample: Rf2Sample) => ({ external: sample.external.filter((entry) => entry !== RUM) }),
      (sample: Rf2Sample) => ({ external: [...sample.external, RUM] }),
    ]) {
      const samples = everyRf2().map((sample) => ({ ...sample, ...change(sample) }))
      const problems = withoutRuns(judge(everyRf1(), samples))
      expect(problems).toHaveLength(plan.rf2.length)
      expect(problems[0]).toMatch(/^RF2 real home en light: the RUM was loaded [02] times/)
    }
  })

  it("takes for the RUM only the file that the build names by its code", () => {
    const named = "/_astro/rum-client.0123456789.js"
    for (const other of [
      // Another code with its name, its code with another name, and its name in another server.
      { ...RUM, sha256: "f".repeat(64) },
      { ...RUM, address: own("/_astro/rum-client.0123456788.js") },
      { ...RUM, address: own(`${named}?x`) },
      { ...RUM, address: addressOf("http://own", `http://other${named}`) },
      { ...RUM, address: { ...RUM.address, kind: "other" as const } },
    ]) {
      const samples = everyRf2().map((sample) => ({
        ...sample,
        external: sample.external.map((entry) => (entry === RUM ? other : entry)),
      }))
      const problems = withoutRuns(judge(everyRf1(), samples))
      expect(problems).toHaveLength(plan.rf2.length)
      expect(problems[0]).toBe("RF2 real home en light: the RUM was loaded 0 times instead of 1")
    }
  })

  it("fails when the application did not load, even if both images agree", () => {
    const missing = [own("/_astro/theme.Cd34.js")]
    const samples = everyRf2().map((sample) => ({
      ...sample,
      missing,
      external: sample.external.filter(({ address }) => address.sha256 !== missing[0]?.sha256),
    }))
    const problems = withoutRuns(judge(everyRf1(), samples))
    expect(problems).toHaveLength(plan.rf2.length)
    expect(problems[0]).toBe(
      `RF2 real home en light: script (own sha256:${missing[0]?.sha256}) did not load or run`
    )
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

describe("RUM of the measured pages (CA-35)", () => {
  const ID = "static home pt-BR light mobile"
  const withRum = (change: Partial<RumProof>) =>
    judge(
      everyRf1(),
      everyRf2(),
      everyRum().map((proof) => (proof.id === ID ? { ...proof, ...change } : proof))
    )

  it("has to start in every page, with the build of its surface", () => {
    expect(everyRum()).toHaveLength(16)
    for (const [change, problem] of [
      [{ sent: 0, build: "+", route: "" }, "it did not start"],
      [{ build: IMAGES }, "the build is not the expected one"],
      [{ route: "home_en" }, "the route is not the expected one"],
      [{ requestedUrl: BASES.static }, "the address is not the expected one"],
      [{ theme: "dark" }, "the theme is not the expected one"],
      [{ theme: OTHER }, "the theme is not the expected one"],
      [{ profile: "desktop" }, "the profile is not the expected one"],
      [{ profile: OTHER }, "the profile is not the expected one"],
      // Also with a good one beside it.
      [{ refused: 1 }, "1 requests are neither a read nor a message that its endpoint accepts"],
    ] as const) {
      expect(withRum(change)).toEqual([`RUM ${ID}: ${problem}`])
    }
    const [first, ...rest] = everyRum()
    if (!first) throw new Error("no proof")
    expect(judge(everyRf1(), everyRf2(), rest)).toEqual([`RUM ${first.id}: 0 proofs instead of 1`])
    expect(judge(everyRf1(), everyRf2(), [first, first, ...rest])).toHaveLength(1)
    expect(judge(everyRf1(), everyRf2(), [...everyRum(), { ...first, id: "x" }])).toEqual([
      "RUM: a proof was not planned",
    ])
  })

  it("has to start on the phone of RF1 and on the screen of RF2, each by its own proof", () => {
    const of = (profile: string) => everyRum().filter((proof) => proof.profile === profile)
    expect([of("mobile").length, of("desktop").length]).toEqual([6, 10])
    for (const [profile, other] of [
      ["mobile", "desktop"],
      ["desktop", "mobile"],
    ] as const) {
      const names = of(profile).map(({ id }) => id)
      // The good ones of the other profile say nothing of these, also with their names.
      expect(judge(everyRf1(), everyRf2(), of(other))).toEqual(
        names.map((name) => `RUM ${name}: 0 proofs instead of 1`)
      )
      expect(
        judge(
          everyRf1(),
          everyRf2(),
          everyRum().map((proof) => ({ ...proof, profile: other }))
        )
      ).toEqual(names.map((name) => `RUM ${name}: the profile is not the expected one`))
      expect(
        judge(
          everyRf1(),
          everyRf2(),
          everyRum().map((proof) => (proof.profile === profile ? { ...proof, sent: 0 } : proof))
        )
      ).toEqual(names.map((name) => `RUM ${name}: it did not start`))
    }
  })

  it("cannot start with a build that has no whole commit, even if everything agrees on it", () => {
    for (const build of ["1.2.3+local", "1.2.3+a9ec26f", "1.2.3", ""]) {
      const own = <T extends { id: string }>(samples: T[], change: (sample: T) => T) =>
        samples.map((sample) => (sample.id.startsWith("static ") ? change(sample) : sample))
      const problems = problemsOf({
        plan,
        bases: BASES,
        builds: { ...BUILDS, static: build },
        rf1: own(everyRf1(), (sample) => ({
          ...sample,
          page: sample.page && { ...sample.page, build },
        })),
        rf2: everyRf2(),
        rum: own(everyRum(), (proof) => ({ ...proof, build })),
      })
      expect(problems).toEqual(["RUM static: its build does not start it"])
    }
  })
})
