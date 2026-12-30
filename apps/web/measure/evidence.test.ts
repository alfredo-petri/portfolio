import { describe, expect, it } from "vitest"

import { currentPlan } from "./current-plan.ts"
import {
  OTHER,
  publicEnvironment,
  publicPage,
  publicRf1,
  publicRf2,
  publicRum,
  type Text,
} from "./evidence.ts"
import { problemsOf } from "./judge.ts"
import type { PageState } from "./page-state.ts"
import type { Scenario } from "./plan.ts"
import type { Rf1Sample, Rf2Sample, RumProof } from "./samples.ts"

const SECRET = "SENTINEL-7c1e90"
const BUILD = `1.2.3+${"d".repeat(40)}`
const URL_OF = "http://127.0.0.1:1/"
const plan = currentPlan()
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
  title: expected.title,
  description: expected.description,
  canonical: expected.canonical,
  headings: [expected.heading],
  theme: "light",
  islands: expected.islands.map((name) => ({ name, hydrated: true })),
  contentSource: expected.contentSource,
  build: BUILD,
  rum: 1,
}
const rf1: Rf1Sample = {
  id: scenario.id,
  run: 1,
  lighthouse: "12.8.2",
  browser: "HeadlessChrome/161.0.0.0",
  formFactor: "mobile",
  requestedUrl: URL_OF,
  finalUrl: URL_OF,
  error: null,
  performance: 1,
  accessibility: 1,
  cls: 0,
  page,
}
const size = { bytes: 9, gzip: 3, sha256: "a".repeat(64) }
const rf2: Rf2Sample = {
  id: scenario.id,
  requestedUrl: URL_OF,
  external: [{ name: "/_astro/a.js", received: 1, runs: { classic: 0, module: 1 }, ...size }],
  inline: [{ position: 0, type: "classic", runs: 1, ...size }],
  added: [{ type: "module", ...size }],
  inert: [{ position: 1, type: "application/ld+json", runs: 0, ...size }],
  missing: ["/_astro/b.js"],
  unmeasured: ["idle"],
  page,
}
const rum: RumProof = {
  id: scenario.id,
  requestedUrl: URL_OF,
  sent: 1,
  build: BUILD,
  route: "home_en",
}

describe("evidence that leaves the measurement", () => {
  it("is what the plan expects, as it was read, and does not change a second time", () => {
    expect(publicPage(page, scenario, URL_OF)).toEqual(page)
    expect(publicRf1(rf1, scenario, URL_OF)).toEqual(rf1)
    expect(publicRf2(rf2, scenario, URL_OF)).toEqual(rf2)
    expect(publicRum(rum, scenario, URL_OF)).toEqual(rum)
    // The product and its version, and not the rest of what the browser says of the machine.
    const long = `Mozilla/5.0 (X11; ${SECRET}) HeadlessChrome/161.0.0.0 Safari/537.36`
    expect(publicRf1({ ...rf1, browser: long }, scenario, URL_OF)).toEqual(rf1)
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
      { title: `${expected.title} ${SECRET}` },
      { description: SECRET },
      { canonical: `${expected.canonical}?key=${SECRET}` },
      { headings: [expected.heading, SECRET] },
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
        ]
      }),
      ...Object.keys(rf1)
        .filter((name) => name !== "page" && name !== "run")
        .map((name): [string, unknown] => [
          `RF1 ${name}`,
          publicRf1({ ...rf1, [name]: SECRET }, scenario, URL_OF),
        ]),
      ["RF2 address", publicRf2({ ...rf2, requestedUrl: URL_OF + SECRET }, scenario, URL_OF)],
      ...["id", "requestedUrl", "build", "route"].map((name): [string, unknown] => [
        `RUM ${name}`,
        publicRum({ ...rum, [name]: SECRET }, scenario, URL_OF),
      ]),
    ]
    for (const [name, sample] of samples) {
      expect(JSON.stringify(sample), name).not.toContain("SENTINEL")
    }
    for (const status of [SECRET, -1, 0.5, null]) {
      const act = () => publicPage({ ...page, status: status as never }, scenario, URL_OF)
      expect(act).toThrow(/^a count is not a number$/)
    }
    // A script that has another form ends the sample, with an error that does not say it.
    for (const change of [
      { external: rf2.external.map((entry) => ({ ...entry, name: `data:,${SECRET}` })) },
      { external: rf2.external.map((entry) => ({ ...entry, sha256: SECRET })) },
      { missing: [SECRET] },
      { unmeasured: [SECRET as never] },
      { inert: rf2.inert.map((entry) => ({ ...entry, type: SECRET })) },
    ]) {
      const act = () => publicRf2({ ...rf2, ...change }, scenario, URL_OF)
      expect(act).toThrow("a script has a form that is not one")
      expect(act).not.toThrow(SECRET)
    }
  })

  it("does not take a refused value for an expected one that looks like it", () => {
    for (const title of ["other", "[object Object]", JSON.stringify(OTHER), ""]) {
      const named = { ...scenario, expected: { ...expected, title } }
      const judge = (shown: Text) =>
        problemsOf({
          plan: { rf1: [], rf2: [named], absences: [] },
          bases: { static: "", real: "http://127.0.0.1:1", test: "" },
          builds: { static: "", real: BUILD, test: "" },
          rf1: [],
          rf2: [
            publicRf2(
              { ...rf2, missing: [], unmeasured: [], page: { ...page, title: shown } },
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
