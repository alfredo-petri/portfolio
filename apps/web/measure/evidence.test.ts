import { createHash, randomBytes } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { crc32, gunzipSync, gzipSync, inflateRawSync } from "node:zlib"

import { describe, expect, it } from "vitest"

import type { SitePages } from "../src/i18n/routes.ts"
import {
  knownPage,
  knownRf1,
  knownRf2,
  OTHER,
  type PageEvidence,
  publicEnvironment,
  publicPage,
  publicRf1,
  publicRf2,
  publicRum,
} from "./evidence.ts"
import { problemsOf } from "./judge.ts"
import type { PageBody, PageState } from "./page-state.ts"
import { EXPECTATIONS, planOf, type Scenario } from "./plan.ts"
import { HEADING_ONLY, proofOfBody, proofOfText } from "./proofs.ts"
import type {
  Rf1Capture,
  Rf1Sample,
  Rf2Capture,
  Rf2Sample,
  Rf2Scripts,
  RumProof,
  ScriptAddress,
} from "./samples.ts"
import { addressOf, NO_ADDRESS } from "./script-names.ts"

const SECRET = "SENTINEL-7c1e90"
const BUILD = `1.2.3+${"d".repeat(40)}`
const URL_OF = "http://127.0.0.1:1/"
/** What the browser reads in the right page. */
const SHOWN = { title: "A title", description: "A description", heading: "A heading" }
const textsOf = (home: typeof SHOWN) => {
  const seo = { en: { locale: "en", home }, "pt-BR": { locale: "pt-BR", home } } as const
  return { seo: { real: seo, test: seo }, messages: { en: {}, "pt-BR": {} } }
}
const PAGES: SitePages = {
  home: { en: "/", "pt-BR": "/pt-br" },
  ...{ about: {}, experience: {}, projects: {}, blog: {}, contact: {} },
}
const plan = planOf({ real: PAGES, test: PAGES }, textsOf(SHOWN))
const scenarioOf = (id: string): Scenario => {
  const found = [...plan.rf1, ...plan.rf2].find((scenario) => scenario.id === id)
  if (!found) throw new Error("no scenario")
  return found
}
const scenario = scenarioOf("real home en light")
const { expected } = scenario

const page: PageState = {
  url: URL_OF,
  status: 200,
  redirects: 0,
  lang: expected.lang,
  title: SHOWN.title,
  description: SHOWN.description,
  canonical: expected.canonical,
  headings: [SHOWN.heading],
  body: null,
  theme: "light",
  islands: expected.islands.map((name) => ({ name, hydrated: true })),
  contentSource: expected.contentSource,
  build: BUILD,
  rum: 1,
}
/** The same page once it left. */
const proven: PageEvidence = {
  ...page,
  title: expected.title,
  description: expected.description,
  headings: [expected.heading],
  body: expected.body,
}
const rf1: Rf1Capture = {
  id: scenario.id,
  run: 1,
  lighthouse: "12.8.2",
  browser: "HeadlessChrome/161.0.0.0",
  formFactor: "mobile",
  requestedUrl: URL_OF,
  finalUrl: URL_OF,
  error: null,
  performance: { score: 0.95, points: 9_460, weight: 100 },
  accessibility: { score: 1, points: 18_500, weight: 185 },
  cls: 0,
  page,
}
const size = { bytes: 9, gzip: 29, sha256: "a".repeat(64) }
const told = (address: string) => addressOf("http://own", address)
const own = (path: string) => told(`http://own${path}`)
const arrived = {
  ...{ address: own("/a.js"), from: [], sha256: size.sha256 },
  // Not the one of its bytes, as in a file that starts with a mark.
  textSha256: "b".repeat(64),
}
const moved = { ...arrived, from: [own("/b.js")] }
// A module reads the same bytes in another way.
const read = { ...arrived, moduleTextSha256: "c".repeat(64) }
const run = {
  ...{ address: own("/a.js#x"), file: arrived, textSha256: arrived.textSha256 },
  ...{ classic: 1, module: 0 },
}
const asModule = { ...run, textSha256: read.moduleTextSha256, classic: 0, module: 1 }
const way = { way: [own("/b.js#y"), own("/a.js#x")], file: moved, times: 2, ahead: 1 }
const straight = { way: [own("/a.js#x")], file: arrived, times: 0, ahead: 1 }
const rf2: Rf2Capture = {
  id: scenario.id,
  requestedUrl: URL_OF,
  external: [
    { ...read, received: 1, ...size },
    // The browser had kept it, and it came by another way.
    { ...read, ...moved, received: 0, ...size },
  ],
  inline: [{ position: 0, type: "classic", runs: 1, ...size }],
  declared: [
    { position: 2, type: "module", address: own("/a.js#x") },
    { position: 3, type: "classic", address: told("bare") },
  ],
  documents: [
    {
      frame: null,
      files: [run, asModule, { ...run, address: own("/a.js") }, { ...asModule, file: moved }],
      asked: [straight, way, { ...way, way: [own("/b.js#q"), own("/a.js")] }],
      added: [{ type: "module", address: NO_ADDRESS, ...size }],
    },
    {
      frame: own("/frame#x"),
      files: [run],
      asked: [],
      added: [
        { type: "classic", address: told("data:,1"), ...size },
        { type: "classic", address: own("/frame"), ...size },
      ],
    },
    {
      frame: told("about:srcdoc"),
      files: [],
      asked: [way],
      added: [{ type: "classic", address: told("blob:http://x/1#y"), ...size }],
    },
  ],
  inert: [{ position: 1, type: "application/ld+json", runs: 0, ...size }],
  missing: ["http://x/a.js", "bare", "data:,1", "blob:http://x/1", "about:x"].map(told),
  unmeasured: ["idle"],
  page,
}
const toldRf1: Rf1Sample = { ...rf1, page: proven }
const toldRf2: Rf2Sample = { ...rf2, page: proven }
const rum: RumProof = {
  id: scenario.id,
  requestedUrl: URL_OF,
  sent: 1,
  refused: 0,
  build: BUILD,
  route: "home_en",
  theme: "light",
  profile: "mobile",
}

describe("evidence that leaves the measurement", () => {
  it("is what the plan expects, as it was read, and does not change a second time", () => {
    expect(publicPage(page, scenario, URL_OF)).toEqual(proven)
    expect(publicRf1(rf1, scenario, URL_OF)).toEqual(toldRf1)
    expect(publicRf2(rf2, scenario, URL_OF)).toEqual(toldRf2)
    expect(publicRum(rum, scenario, URL_OF)).toEqual(rum)
    expect(knownPage(proven, scenario, URL_OF)).toEqual(proven)
    expect(knownRf1(toldRf1, scenario, URL_OF)).toEqual(toldRf1)
    expect(knownRf2(toldRf2, scenario, URL_OF)).toEqual(toldRf2)
    // The product and its version, and not the rest of what the browser says of the machine.
    const long = `Mozilla/5.0 (X11; ${SECRET}) HeadlessChrome/161.0.0.0 Safari/537.36`
    expect(publicRf1({ ...rf1, browser: long }, scenario, URL_OF)).toEqual(toldRf1)
    expect(publicRf1({ ...rf1, error: "NO_FCP" }, scenario, URL_OF).error).toBe("NO_FCP")
    for (const build of ["1.2.3+local", null]) {
      expect(publicPage({ ...page, build }, scenario, URL_OF).build).toBe(build)
    }
  })

  it("never has a text that is not expected, in any field", () => {
    const pages: Partial<PageState>[] = [
      { url: `${URL_OF}?key=${SECRET}` },
      { url: `${URL_OF}#${SECRET}` },
      { lang: SECRET },
      { title: `${SHOWN.title} ${SECRET}` },
      { description: SECRET },
      { canonical: `${expected.canonical}?key=${SECRET}` },
      { headings: [SHOWN.heading, SECRET] },
      { body: [["paragraph", SECRET]] },
      { theme: SECRET as never },
      { islands: [{ name: SECRET, hydrated: true }] },
      { contentSource: [SECRET] },
      { build: `1.2.3+${SECRET}` },
      { build: `${BUILD}\n${SECRET}` },
      { [SECRET]: SECRET } as never,
    ]
    const samples: [string, unknown][] = [
      ...pages.flatMap((change): [string, unknown][] => {
        const other = { ...page, ...change }
        const [name = ""] = Object.keys(change)
        return [
          [`RF1 ${name}`, publicRf1({ ...rf1, page: other }, scenario, URL_OF)],
          [`RF2 ${name}`, publicRf2({ ...rf2, page: other }, scenario, URL_OF)],
          // Nor when somebody writes it in a file of the measurement.
          [`told ${name}`, knownPage({ ...proven, ...change } as PageEvidence, scenario, URL_OF)],
        ]
      }),
      ...Object.keys(rf1)
        // These end the sample instead, with a text of their own.
        .filter((name) => !["page", "run", "performance", "accessibility"].includes(name))
        .map((name): [string, unknown] => [
          `RF1 ${name}`,
          publicRf1({ ...rf1, [name]: SECRET }, scenario, URL_OF),
        ]),
      ["RF2 address", publicRf2({ ...rf2, requestedUrl: URL_OF + SECRET }, scenario, URL_OF)],
      ...["id", "requestedUrl", "build", "route", "theme", "profile"].map(
        (name): [string, unknown] => [
          `RUM ${name}`,
          publicRum({ ...rum, [name]: SECRET }, scenario, URL_OF),
        ]
      ),
    ]
    for (const [name, sample] of samples) {
      expect(JSON.stringify(sample), name).not.toContain("SENTINEL")
    }
    for (const status of [SECRET, -1, 0.5, null]) {
      const act = () => publicPage({ ...page, status: status as never }, scenario, URL_OF)
      expect(act).toThrow(/^a count is not a number$/)
    }
    const inPage = (change: object) => ({
      documents: rf2.documents.map((each, index) => (index === 0 ? { ...each, ...change } : each)),
    })
    // A script that has another form ends the sample, with an error that does not say it.
    for (const change of [
      ...[
        { kind: "own", sha256: SECRET },
        { kind: SECRET, sha256: "a".repeat(64) },
        { kind: "own", sha256: `${"a".repeat(64)}\n${SECRET}` },
        { kind: "own", sha256: null },
        { kind: "none", sha256: null },
        { kind: "blob", sha256: SECRET },
        { kind: "blob", sha256: null },
        { kind: "data", sha256: "a".repeat(64) },
        SECRET,
        null,
      ].map((value) => {
        const address = value as unknown as ScriptAddress
        return [
          { external: rf2.external.map((entry) => ({ ...entry, address })) },
          { external: rf2.external.map((entry) => ({ ...entry, from: [address] })) },
        ]
      }),
      ...[SECRET, { kind: "blob", sha256: SECRET }, { kind: "none", sha256: null }].map((value) => {
        const address = value as unknown as ScriptAddress
        return [
          { missing: [address] },
          { declared: [{ position: 0, type: "module", address }] },
          inPage({ files: [{ ...run, address }] }),
          inPage({ files: [{ ...run, file: { ...arrived, address } }] }),
          { documents: [...rf2.documents, { ...rf2.documents[1], frame: address }] },
        ]
      }),
      // A file is never code that the page itself added.
      inPage({ added: [{ type: "classic", address: own("/a.js"), ...size }] }),
      inPage({ added: [{ type: SECRET, address: NO_ADDRESS, ...size }] }),
      { declared: [{ position: 0, type: SECRET, address: own("/a.js") }] },
      { declared: [{ position: SECRET, type: "module", address: own("/a.js") }] },
      // Each run is of a single file that arrived.
      inPage({ files: [{ ...run, file: { ...arrived, sha256: "b".repeat(64) } }] }),
      inPage({ files: [{ ...run, file: { ...arrived, address: own("/c.js") } }] }),
      inPage({ files: [{ ...run, file: { ...arrived, from: [own("/c.js")] } }] }),
      inPage({ files: [{ ...run, file: { ...arrived, sha256: SECRET } }] }),
      { external: [...rf2.external, ...rf2.external] },
      inPage({ files: [run, run] }),
      ...[{ classic: 0, module: 0 }, { classic: -1 }, { module: 0.5 }, { module: SECRET }].map(
        (times) => inPage({ files: [{ ...run, ...times }] })
      ),
      // Each way ends in a file that came by it, and a run of that file has one that ends where it ran.
      inPage({ asked: [] }),
      inPage({ asked: [], files: [{ ...run, file: moved, module: 0 }] }),
      inPage({ asked: [{ ...way, way: [own("/b.js#y"), own("/a.js#z")] }] }),
      inPage({ asked: [straight, way, way] }),
      inPage({ asked: [{ ...way, way: way.way.slice(1) }] }),
      inPage({ asked: [{ ...way, way: [...way.way, own("/a.js")] }] }),
      inPage({ asked: [straight, straight, way] }),
      inPage({ asked: [way] }),
      inPage({ asked: [{ ...straight, way: [own("/c.js")] }, way] }),
      inPage({ asked: [way, { ...way, file: { ...moved, from: [own("/c.js")] } }] }),
      inPage({ asked: [{ ...way, file: { ...moved, sha256: "b".repeat(64) } }] }),
      inPage({ asked: [{ ...way, way: [SECRET, own("/a.js#x")] }] }),
      ...[0, -1, 0.5, SECRET, null].map((times) =>
        inPage({ asked: [straight, { ...way, times, ahead: 0 }] })
      ),
      ...[-1, 0.5, SECRET, null].map((ahead) => inPage({ asked: [straight, { ...way, ahead }] })),
      // A body that came by a way that nobody tells.
      {
        external: [...rf2.external, { ...moved, from: [own("/d.js")], received: 1, ...size }],
      },
      {
        external: rf2.external.map((entry) => ({ ...entry, received: 9 })),
      },
      // There is a single page, and a frame that ran nothing is not told.
      { documents: [] },
      { documents: rf2.documents.slice(1) },
      { documents: [...rf2.documents, ...rf2.documents.slice(0, 1)] },
      { documents: [...rf2.documents, { frame: own("/frame"), files: [], asked: [], added: [] }] },
      { external: rf2.external.map((entry) => ({ ...entry, received: 0 })) },
      { external: rf2.external.map((entry) => ({ ...entry, sha256: SECRET })) },
      { unmeasured: [SECRET as never] },
      { inert: rf2.inert.map((entry) => ({ ...entry, type: SECRET })) },
    ].flat(2)) {
      const act = () => publicRf2({ ...rf2, ...(change as Partial<Rf2Scripts>) }, scenario, URL_OF)
      expect(act, JSON.stringify(change)).toThrow()
      expect(act).not.toThrow(SECRET)
    }
    // Neither what somebody adds to an address, nor to what ran.
    const named = <T extends object>(value: T): T => ({ ...value, [SECRET]: SECRET })
    const more = {
      external: rf2.external.map((entry) => named({ ...entry, address: named(entry.address) })),
      declared: rf2.declared.map((tag) => named({ ...tag, address: named(tag.address) })),
      documents: rf2.documents.map((each) =>
        named({
          ...each,
          files: each.files.map((one) => named({ ...one, file: named(one.file) })),
          asked: each.asked.map((one) => named({ ...one, file: named(one.file) })),
          added: each.added.map((one) => named(one)),
        })
      ),
    }
    expect(publicRf2({ ...rf2, ...more }, scenario, URL_OF)).toEqual(toldRf2)
  })

  it("has the integers of each score, and ends a sample whose score they contradict", () => {
    const told = (name: "performance" | "accessibility", value: unknown) =>
      publicRf1({ ...rf1, [name]: value } as Rf1Capture, scenario, URL_OF)[name]
    for (const name of ["performance", "accessibility"] as const) {
      expect(told(name, null)).toBeNull()
      expect(told(name, { score: 1, points: 10_000, weight: 100, more: SECRET })).toEqual({
        ...{ score: 1, points: 10_000, weight: 100 },
      })
    }
    // Lighthouse rounds an exact half to either side, as its floating point says.
    for (const score of [0.94, 0.95]) {
      const half = { score, points: 9_450, weight: 100 }
      expect(told("performance", half)).toEqual(half)
      expect(told("accessibility", { ...half, points: 18_900, weight: 200 })).toBeTruthy()
    }
    for (const [name, value] of [
      ["performance", 1],
      ["performance", undefined],
      ["performance", { score: 1 }],
      ["performance", SECRET],
      ["performance", { score: SECRET, points: SECRET, weight: SECRET }],
      ["performance", { score: 0.95, points: 9_445, weight: 100 }],
      ["performance", { score: 0.94, points: 9_455, weight: 100 }],
      ["performance", { score: 0.93, points: 9_450, weight: 100 }],
      ["performance", { score: 0.946, points: 9_460, weight: 100 }],
      ["performance", { score: 0.95, points: 9_460.5, weight: 100 }],
      // Every weight is a multiple of 5.
      ["performance", { score: 0.95, points: 9_499, weight: 100 }],
      ["performance", { score: 1.01, points: 10_100, weight: 100 }],
      ["performance", { score: 0, points: -1, weight: 100 }],
      ["performance", { score: 0, points: 0, weight: 0 }],
      ["performance", { score: 1, points: 10_000, weight: "100" }],
      // Without one of the five metrics, or with more audits than there are.
      ["performance", { score: 1, points: 7_000, weight: 70 }],
      ["accessibility", { score: 1, points: 36_800, weight: 368 }],
      // An audit of accessibility passes or fails, and has nothing in between.
      ["accessibility", { score: 0.95, points: 13_350, weight: 140 }],
      ["accessibility", { score: 1, points: 0, weight: 0 }],
    ] as const) {
      expect(() => told(name, value), JSON.stringify([name, value])).toThrow(
        /^a score contradicts its audits$/
      )
    }
  })

  it("says of the device of a proof only which of the two profiles it was", () => {
    const told = (profile: unknown) =>
      publicRum({ ...rum, profile } as RumProof, scenario, URL_OF).profile
    expect(["mobile", "desktop"].map(told)).toEqual(["mobile", "desktop"])
    for (const other of [undefined, null, "", "Mobile", "mobile ", true, 412, ["mobile"], SECRET]) {
      expect(told(other), JSON.stringify(other)).toEqual(OTHER)
    }
    // Nothing else of what the browser says of itself goes out.
    const more = { ...rum, userAgent: SECRET, screen: [412, 823] } as RumProof
    expect(publicRum(more, scenario, URL_OF)).toEqual(rum)
  })

  const measured = (body: Buffer) => ({
    ...{ bytes: body.byteLength, gzip: gzipSync(body).byteLength },
    sha256: createHash("sha256").update(body).digest("hex"),
  })
  type Size = Partial<ReturnType<typeof measured>>
  /** One more script in each of the places that a sample has for them. */
  const PLACES: Record<string, (one: ReturnType<typeof measured>) => Rf2Sample> = {
    external: (one) => {
      const codes = { textSha256: one.sha256, moduleTextSha256: one.sha256 }
      const file = { address: own("/new.js"), from: [], sha256: one.sha256, textSha256: one.sha256 }
      const asked = { way: [file.address], file, times: 1, ahead: 0 }
      const [first, ...frames] = rf2.documents
      if (!first) throw new Error("no page")
      return {
        ...toldRf2,
        external: [...rf2.external, { ...file, ...one, ...codes, received: 1 }],
        documents: [{ ...first, asked: [...first.asked, asked] }, ...frames],
      }
    },
    inline: (one) => ({
      ...toldRf2,
      inline: [...rf2.inline, { position: 9, type: "module", runs: 1, ...one }],
    }),
    inert: (one) => ({
      ...toldRf2,
      inert: [...rf2.inert, { position: 9, type: "importmap", runs: 0, ...one }],
    }),
    "added to the page": (one) => withAdded(0, one),
    "added to a frame": (one) => withAdded(1, one),
  }
  const withAdded = (index: number, one: ReturnType<typeof measured>): Rf2Sample => ({
    ...toldRf2,
    documents: rf2.documents.map((document, at) =>
      at === index
        ? {
            ...document,
            added: [...document.added, { type: "classic", address: told("data:,9"), ...one }],
          }
        : document
    ),
  })
  /** The scripts leave the measurement and pass the last job in the same way. */
  const tell = (sample: Rf2Sample) => {
    const again = knownRf2(sample, scenario, URL_OF)
    expect(publicRf2({ ...sample, page }, scenario, URL_OF)).toEqual(again)
    return again
  }
  const refusal = /^a script has a form that is not one$/

  it("has only sizes that gzip can give, wherever a script is", () => {
    const small = Array.from({ length: 40 }, (_, length) => Buffer.alloc(length, "abcdefghij"))
    const bodies = [
      ...small,
      // Small ones grow, and one that repeats itself is close to the least size.
      ...[1, 9, 300].map((length) => randomBytes(length)),
      ...[258, 259, 3_095, 3_096, 3_097, 318_340, 5_000_000].map((length) => Buffer.alloc(length)),
      Buffer.from("const a = 1;\n".repeat(20_000)),
    ]
    for (const [name, place] of Object.entries(PLACES)) {
      for (const body of bodies) {
        const one = measured(body)
        const sample = place(one)
        expect(tell(sample), `${name} ${one.bytes}`).toEqual(sample)
      }
      const nine = measured(Buffer.from("something"))
      for (const change of [
        ...[undefined, null, "29", 28.5, -1, 0, 3, 20].map((gzip) => ({ gzip })),
        { bytes: undefined },
      ] as Size[]) {
        const sample = place({ ...nine, ...change } as typeof nine)
        expect(() => tell(sample), `${name} ${JSON.stringify(change)}`).toThrow(refusal)
      }
    }
  })

  it("has the least size that the format allows for so many bytes, and not one less", () => {
    const place = PLACES.inline
    if (!place) throw new Error("no place")
    // Written here one by one, and not taken from the rule. The next test has a stream of each one.
    for (const [bytes, least] of [
      ...[1, 2, 3, 4, 9, 258, 259].map((length, at) => [length, [21, 22, 23, 22, 22, 23, 22][at]]),
      // One byte after the tenth copy takes another octet, here as a letter.
      [2_581, 34],
      ...[2_582, 3_097].map((length) => [length, 35]),
    ] as [number, number][]) {
      const one = { bytes, sha256: "d".repeat(64) }
      expect(tell(place({ ...one, gzip: least })).inline, String(bytes)).toHaveLength(2)
      expect(() => tell(place({ ...one, gzip: least - 1 })), String(bytes)).toThrow(refusal)
    }
    // What a rule that forgets the start of the block, the first letter and the end would take.
    for (const [name, anywhere] of Object.entries(PLACES)) {
      for (const gzip of [21, 26, 34]) {
        const sample = anywhere({ bytes: 3_096, gzip, sha256: "d".repeat(64) })
        expect(() => tell(sample), `${name} ${gzip}`).toThrow(refusal)
      }
    }
    // More than it has takes from the budget and hides nothing, so there is no limit for it here.
    expect(tell(place({ bytes: 9, gzip: 9_000, sha256: "d".repeat(64) })).inline).toHaveLength(2)
  })

  it("has a floor for any other size, whether or not a stream reaches it", () => {
    const place = PLACES.inline
    if (!place) throw new Error("no place")
    // Only the arithmetic of the rule: nothing here shows a stream of these sizes.
    for (const [bytes, floor] of [
      [3_096, 35],
      [318_340, 340],
      // Far above 32 bits, and the largest number that is still exact.
      [1_032 * 2 ** 40, 2 ** 40 + 32],
      [Number.MAX_SAFE_INTEGER, 8_727_906_254_626],
    ] as [number, number][]) {
      const one = { bytes, sha256: "d".repeat(64) }
      expect(tell(place({ ...one, gzip: floor })).inline, String(bytes)).toHaveLength(2)
      expect(() => tell(place({ ...one, gzip: floor - 1 })), String(bytes)).toThrow(refusal)
    }
  })

  it("takes the smallest streams that are known, made bit by bit without a compressor", () => {
    // The codes of RFC 1951: a letter, copies of the byte before, and the end of the block.
    const [letter, end] = ["10010001", "0000000"]
    const fixed = (...tokens: (string | undefined)[]) => `110${letter}${tokens.join("")}${end}`
    const number = (value: number, width: number) =>
      Array.from({ length: width }, (_, at) => (value >> at) & 1).join("")
    // Up to 257 bytes, four codes in a row have the same number of bits of the length after them.
    const copyOf = (length: number) => {
      const more = Math.max(0, Math.floor(Math.log2(length - 3)) - 2)
      const code = length === 258 ? 285 : 257 + 4 * more + ((length - 3) >> more)
      const bits = code < 280 ? (code - 256).toString(2).padStart(7, "0") : (code - 88).toString(2)
      return `${bits}${length === 258 ? "" : number(length - 3, more)}00000`
    }
    const copy258 = copyOf(258)
    expect([copyOf(3), copyOf(8), copy258]).toEqual(
      ["0000001", "0000110", "11000101"].map((code) => `${code}00000`)
    )
    // The two sides of each length where a copy takes one more bit, after as many whole copies as make of
    // that bit one more octet, and the longest rest.
    const rests = [
      [2, 10, 25],
      [2, 11, 26],
      [5, 18, 30],
      [5, 19, 31],
      [0, 34, 22],
      [0, 35, 23],
      [3, 66, 27],
      [3, 67, 28],
      [6, 114, 32],
      [6, 115, 33],
      [1, 130, 24],
      [1, 131, 25],
      [0, 257, 23],
    ].map(([whole = 0, rest = 0, least = 0]): [number, number, string] => [
      1 + 258 * whole + rest,
      least,
      fixed(copy258.repeat(whole), copyOf(rest)),
    ])
    // Its tables have only the letter 255, the end, the copy of 258 bytes and the distance of one.
    const dynamic = (copies: number, letters = 0) =>
      [
        ...["101", number(29, 5), number(0, 5), number(14, 4)],
        ...[0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 2].map((width) => number(width, 3)),
        ...["0", number(127, 7), "0", number(106, 7), "11", "11", "0", number(17, 7), "10", "10"],
        ...["10", "00".repeat(copies), "10".repeat(letters), "11"],
      ].join("")
    expect([dynamic(10), dynamic(10, 1)].map((bits) => bits.length)).toEqual([127, 129])
    const gzipOf = (bits: string) => {
      const octets = bits.match(/.{1,8}/g) ?? []
      const deflate = Buffer.from(
        octets.map((octet) => parseInt([...octet.padEnd(8, "0")].reverse().join(""), 2))
      )
      const body = inflateRawSync(deflate)
      const trailer = Buffer.alloc(8)
      trailer.writeUInt32LE(crc32(body), 0)
      trailer.writeUInt32LE(body.byteLength, 4)
      return Buffer.concat([Buffer.from("1f8b08000000000000ff", "hex"), deflate, trailer])
    }
    for (const [bytes, least, bits] of [
      [1, 21, fixed()],
      [2, 22, fixed(letter)],
      [3, 23, fixed(letter, letter)],
      // Not in order: a copy of three bytes is smaller than two letters.
      [4, 22, fixed(copyOf(3))],
      [9, 22, fixed(copyOf(8))],
      [259, 22, fixed(copy258)],
      ...rests,
      [1 + 258 * 6, 30, fixed(...Array<typeof copy258>(6).fill(copy258))],
      // From here on it pays to send the tables.
      [1 + 258 * 8, 34, fixed(...Array<typeof copy258>(8).fill(copy258))],
      [1 + 258 * 8, 34, dynamic(8)],
      [1 + 258 * 9, 34, dynamic(9)],
      [2_581, 34, dynamic(10)],
      [2_582, 35, dynamic(10, 1)],
      [3_097, 35, dynamic(12)],
      [1 + 258 * 1_000, 282, dynamic(1_000)],
    ] as const) {
      const made = gzipOf(bits)
      const body = gunzipSync(made)
      expect([body.byteLength, made.byteLength]).toEqual([bytes, least])
      const one = { bytes, sha256: createHash("sha256").update(body).digest("hex") }
      for (const [name, place] of Object.entries(PLACES)) {
        const sample = place({ ...one, gzip: least })
        expect(tell(sample), `${name} ${bytes}`).toEqual(sample)
        const less = place({ ...one, gzip: least - 1 })
        expect(() => tell(less), `${name} ${bytes}`).toThrow(refusal)
      }
    }
  })

  it("has the empty script only with its own digest, and with the size of nothing", () => {
    const empty = measured(Buffer.alloc(0))
    expect(empty).toMatchObject({ bytes: 0, gzip: 20 })
    for (const [name, place] of Object.entries(PLACES)) {
      expect(tell(place(empty)), name).toEqual(place(empty))
      for (const change of [
        ...[19, 21, 0].map((gzip) => ({ gzip })),
        { sha256: "d".repeat(64) },
        { bytes: 1, gzip: 21 },
      ]) {
        expect(
          () => tell(place({ ...empty, ...change })),
          `${name} ${JSON.stringify(change)}`
        ).toThrow(refusal)
      }
    }
  })

  it("has a single pair of sizes for the same bytes, in whatever part each one is", () => {
    // The digest that every script of the sample has already.
    for (const [name, place] of Object.entries(PLACES)) {
      if (name === "external") continue
      expect(tell(place(size)), name).toEqual(place(size))
      for (const change of [{ gzip: 30 }, { gzip: 28 }, { bytes: 8 }, { bytes: 10 }]) {
        expect(
          () => tell(place({ ...size, ...change })),
          `${name} ${JSON.stringify(change)}`
        ).toThrow(refusal)
      }
    }
    // Received at another address, by another way and by the one that the browser had.
    for (const index of rf2.external.keys()) {
      for (const change of [{ gzip: 30 }, { bytes: 10 }]) {
        const external = rf2.external.map((entry, at) =>
          at === index ? { ...entry, ...change } : entry
        )
        expect(() => tell({ ...toldRf2, external }), `${index}`).toThrow(refusal)
      }
    }
    // Another digest may have any other pair.
    for (const place of Object.values(PLACES)) {
      const other = { bytes: 9, gzip: 28, sha256: "d".repeat(64) }
      expect(tell(place(other))).toEqual(place(other))
    }
  })

  it("does not take a refused value for an expected one that looks like it", () => {
    for (const title of ["other", "[object Object]", JSON.stringify(OTHER), ""]) {
      const named = { ...scenario, expected: { ...expected, title: proofOfText("title", title) } }
      const judge = (shown: unknown) =>
        problemsOf({
          plan: { rf1: [], rf2: [named], absences: [] },
          bases: { static: "", real: "http://127.0.0.1:1", test: "" },
          builds: { static: "", real: BUILD, test: "" },
          rf1: [],
          rf2: [
            publicRf2(
              { ...rf2, missing: [], unmeasured: [], page: { ...page, title: shown as string } },
              named,
              URL_OF
            ),
          ],
          rum: [],
        }).filter((problem) => problem.includes("title"))
      expect(judge(title), title).toEqual([])
      expect(judge(`${title}${SECRET}`), title).toEqual([
        "RF2 real home en light: the title is not the expected one",
      ])
      expect(judge(OTHER), title).toHaveLength(1)
    }
  })

  it("says the machine only by known names", () => {
    const known = {
      Lighthouse: "12.8.2",
      Chromium: "161.0.0.0",
      Method: "mobile, simulated network, a new browser for each run",
      Machine: "linux x64, 4 × AMD EPYC, 16 GiB, Node v26.15.1",
    }
    expect(publicEnvironment(known)).toEqual(known)
    for (const name of Object.keys(known)) {
      expect(publicEnvironment({ ...known, [name]: SECRET })).toEqual({ ...known, [name]: OTHER })
    }
    expect(publicEnvironment({ ...known, [SECRET]: SECRET })).toEqual(known)
  })
})

describe("texts that the plan expects, once they leave the measurement", () => {
  const TEXTS = {
    title: `${SECRET} title`,
    description: `${SECRET} description`,
    heading: `${SECRET} heading`,
  }
  const { title, description, heading } = TEXTS
  const synthetic = planOf({ real: PAGES, test: PAGES }, textsOf(TEXTS))
  const own = synthetic.rf2.find(({ id }) => id === scenario.id)
  if (!own) throw new Error("no scenario")
  /** What a browser reads in the right page. */
  const right: PageState = { ...page, title, description, headings: [heading] }
  const problemsWith = (change: Partial<PageState> = {}) => {
    const captured = { ...rf2, missing: [], unmeasured: [], page: { ...right, ...change } }
    return problemsOf({
      plan: { rf1: [], rf2: [own], absences: [] },
      bases: { static: "", real: "http://127.0.0.1:1", test: "" },
      builds: { static: "", real: BUILD, test: "" },
      rf1: [],
      rf2: [publicRf2(captured, own, URL_OF)],
      rum: [],
    }).filter((problem) => /title|description|heading/.test(problem))
  }

  it("are not in a sample that has the right ones", () => {
    const samples = {
      RF1: publicRf1({ ...rf1, page: right }, own, URL_OF),
      RF2: publicRf2({ ...rf2, page: right }, own, URL_OF),
    }
    // Only whether each one has them, so that a failure here does not write them either.
    const written = Object.entries(samples).filter(([, sample]) =>
      JSON.stringify(sample).includes("SENTINEL")
    )
    expect(written.map(([name]) => name)).toEqual([])
  })

  it("are approved when they are right, and each other one is refused by its field", () => {
    expect(problemsWith()).toEqual([])
    const wrong: [Partial<PageState>, string][] = [
      ...[description, heading, title.slice(0, -1), `${title} `, title.toLowerCase(), ""].map(
        (other): [Partial<PageState>, string] => [{ title: other }, "title is"]
      ),
      ...[title, heading, description.slice(1), null].map((other): [Partial<PageState>, string] => [
        { description: other },
        "description is",
      ]),
      // The same text as one heading, as two of them and in other parts.
      ...[
        [],
        [heading, heading],
        [heading, ""],
        // One that was not shown as it was built.
        [null],
        [heading, null],
        [heading.slice(0, 9), heading.slice(9)],
        [title],
      ].map((headings): [Partial<PageState>, string] => [{ headings }, "visible headings are"]),
    ]
    for (const [change, field] of wrong) {
      const end = field.endsWith("are") ? "ones" : "one"
      expect(problemsWith(change), JSON.stringify(change)).toEqual([
        `RF2 real home en light: the ${field} not the expected ${end}`,
      ])
    }
  })

  it("are not proven by a page that shows their digest, in any form", () => {
    const planned = new Set(JSON.stringify(own.expected).match(/[0-9a-f]{64}/g))
    const plain = Object.values(TEXTS).map((text) =>
      createHash("sha256").update(text).digest("hex")
    )
    for (const sha256 of [...planned, ...plain]) {
      for (const shown of [
        sha256,
        `sha256:${sha256}`,
        JSON.stringify({ sha256 }),
        JSON.stringify(OTHER),
        // What only the measurement itself may write.
        { sha256 } as never,
      ]) {
        const said = publicPage(
          { ...right, title: shown, description: shown, headings: [shown] },
          own,
          URL_OF
        )
        expect([said.title, said.description, ...said.headings]).toEqual([OTHER, OTHER, OTHER])
      }
    }
    // There is one of each text, so the ones of the plan were really shown.
    expect(planned.size).toBeGreaterThanOrEqual(3)
  })
})

describe("body of a page that has one", () => {
  const RESULT = `${SECRET} result`
  const BODY: PageBody = [
    ["paragraph", "Summary."],
    ["item", "one", "2024-03", "", RESULT],
    ["item", "two", "2023", "2024", "Another result."],
  ]
  const [summary = [], one = [], two = []] = BODY
  const about = { en: "/about", "pt-BR": "/pt-br/sobre" }
  const pages: SitePages = { ...PAGES, about }
  const { rf2: scenarios } = planOf({ real: pages, test: pages }, textsOf(SHOWN), {
    ...EXPECTATIONS,
    about: { texts: () => SHOWN, islands: ["ThemeToggle"], body: () => BODY },
  })
  const own = scenarios.find(({ id }) => id === "real about en light")
  if (!own) throw new Error("no scenario")
  const url = "http://127.0.0.1:1/about"
  /** The right page, with whatever a browser, or somebody else, gives as its body. */
  const captured = (body: unknown): PageState => ({
    ...{ ...page, url, canonical: own.expected.canonical, body: body as PageBody },
  })
  const problemsOfPage = (told: PageEvidence) =>
    problemsOf({
      plan: { rf1: [], rf2: [own], absences: [] },
      bases: { static: "", real: "http://127.0.0.1:1", test: "" },
      builds: { static: "", real: BUILD, test: "" },
      rf1: [],
      rf2: [{ ...toldRf2, id: own.id, missing: [], unmeasured: [], page: told }],
      rum: [],
    }).filter((problem) => /: the (?!RUM|way)/.test(problem))
  const refused = ["RF2 real about en light: the body is not the expected one"]
  const right = publicPage(captured(BODY), own, url)

  it("is proven by what was read, and does not leave", () => {
    expect(right.body).toEqual(proofOfBody(BODY))
    expect(problemsOfPage(right)).toEqual([])
    expect(JSON.stringify([own, right]).includes("SENTINEL")).toBe(false)
    expect(knownPage(right, own, url)).toEqual(right)
  })

  it("is refused when it is absent or another one, however right the heading is", () => {
    const { sha256 } = proofOfBody(BODY)
    const wrong: Record<string, unknown> = {
      "not read": null,
      absent: undefined,
      empty: [],
      "an empty part": [...BODY, []],
      blank: [["paragraph", " "]],
      "without a part": [summary, one],
      "with one more part": [...BODY, ["paragraph", "More."]],
      "a part twice": [summary, one, one, two],
      "in another order": [summary, two, one],
      "with the texts in another order": [summary, one.toReversed(), two],
      "cut short": [summary, [...one.slice(0, -1), RESULT.slice(0, -1)], two],
      "with two texts in one": [summary, ["item", "one2024-03", "", RESULT], two],
      "with a text in two": [["paragraph", "Sum", "mary."], one, two],
      "with a text of another part": [["paragraph", "Summary.", "item"], one.slice(1), two],
      "of another kind": [["quote", "Summary."], one, two],
      "in a single part": [BODY.flat()],
      "one text": JSON.stringify(BODY),
      // What only the plan or the measurement may write, sent by the page.
      "its proof": { sha256 },
      "its digest": [["paragraph", sha256]],
      "the word of the plan for the home": HEADING_ONLY,
      "the mark of another value": OTHER,
    }
    for (const [name, body] of Object.entries(wrong)) {
      const told = publicPage(captured(body), own, url)
      expect(told.body, name).toEqual(body === null || body === undefined ? null : OTHER)
      expect(told.headings, name).toEqual([own.expected.heading])
      expect(problemsOfPage(told), name).toEqual(refused)
      // The last job takes it as it is, and refuses it for the same reason.
      expect(knownPage(told, own, url), name).toEqual(told)
    }
  })

  it("is only taken by the last job with the proof of its own plan", () => {
    const { title } = own.expected
    const without = Object.fromEntries(Object.entries(right).filter(([name]) => name !== "body"))
    const files: Record<string, unknown> = {
      "the word of the plan for the home": { ...right, body: HEADING_ONLY },
      "another digest": { ...right, body: { sha256: "0".repeat(64) } },
      "the proof of another field": { ...right, body: title },
      "the digest alone": { ...right, body: proofOfBody(BODY).sha256 },
      "one more field": { ...right, body: { ...proofOfBody(BODY), more: SECRET } },
      "the body itself": { ...right, body: BODY },
      absent: without,
    }
    for (const [name, file] of Object.entries(files)) {
      const again = knownPage(file as PageEvidence, own, url)
      expect(again, name).not.toEqual(right)
      expect(isDeepStrictEqual(again, file), name).toBe(false)
      expect(problemsOfPage(file as PageEvidence), name).toEqual(refused)
    }
  })

  it("is not asked of the home, whatever the page sends", () => {
    for (const body of [null, BODY, HEADING_ONLY, { sha256: "0".repeat(64) }]) {
      const told = publicPage({ ...page, body: body as PageBody }, scenario, URL_OF)
      expect(told).toEqual(proven)
    }
    for (const body of [null, undefined, OTHER, { sha256: "0".repeat(64) }]) {
      const file = { ...proven, body } as PageEvidence
      expect(isDeepStrictEqual(knownPage(file, scenario, URL_OF), file)).toBe(false)
    }
  })
})
