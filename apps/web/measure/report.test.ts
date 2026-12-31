import { describe, expect, it } from "vitest"

import { reportOf } from "./report.ts"
import type { Rf1Sample, Rf2Sample } from "./samples.ts"

const rf1 = (run: number, performance: Rf1Sample["performance"]): Rf1Sample => ({
  id: "real home en light",
  run,
  lighthouse: "12.8.2",
  browser: "HeadlessChrome/161.0.0.0",
  formFactor: "mobile",
  requestedUrl: "http://127.0.0.1:1/",
  finalUrl: "http://127.0.0.1:1/",
  error: null,
  performance,
  accessibility: { score: 1, points: 18_500, weight: 185 },
  cls: 0,
  page: null,
})
const bytes = (gzip: number) => ({
  ...{ bytes: gzip * 2, gzip, sha256: String(gzip).padStart(64, "0") },
})
const rf2: Rf2Sample = {
  id: "real home en light",
  requestedUrl: "http://127.0.0.1:1/",
  external: [
    {
      ...{ address: { kind: "own", sha256: "a".repeat(64) }, from: [], received: 1 },
      ...{ textSha256: "a".repeat(64), moduleTextSha256: "a".repeat(64), ...bytes(100) },
    },
  ],
  inline: [{ position: 0, type: "classic", runs: 1, ...bytes(20) }],
  declared: [],
  documents: [
    { frame: null, files: [], asked: [], added: [] },
    {
      frame: { kind: "own", sha256: "c".repeat(64) },
      files: [],
      asked: [],
      added: [{ type: "classic", address: { kind: "none", sha256: null }, ...bytes(23) }],
    },
  ],
  inert: [{ position: 1, type: "application/ld+json", runs: 0, ...bytes(27) }],
  missing: [],
  unmeasured: [],
  page: null,
}
const scenario = {
  surface: "real",
  route: "home",
  locale: "en",
  path: "/",
  theme: "light",
} as const
const measurement = {
  context: { Commit: "a".repeat(40) },
  plan: {
    rf1: [],
    rf2: [{ ...scenario, id: rf2.id, expected: {} as never }],
    absences: [
      { surface: "real", route: "about", locale: "pt-BR", reason: "no content in this language" },
    ],
  },
  bases: { static: "", real: "", test: "" },
  rf1: [
    rf1(1, { score: 1, points: 10_000, weight: 100 }),
    rf1(2, { score: 0.95, points: 9_460, weight: 100 }),
    rf1(3, null),
  ],
  rf2: [rf2],
  rum: [
    {
      id: "real home en light mobile",
      requestedUrl: "http://127.0.0.1:1/",
      profile: "mobile",
      sent: 1,
      refused: 0,
      build: "1.2.3+abc",
      theme: "light",
      route: "home_en",
    },
  ],
  problems: ["RF1 real home en light run 2: performance is 0.946 (0.95 in Lighthouse), below 0.95"],
} as const

describe("report of the measurements (CA-35)", () => {
  it("shows every sample, the failed ones too, and the absences of the plan", () => {
    const report = reportOf(measurement)
    expect(report).toMatch(/^# .*: refused\n\n- RF1 real home en light run 2: /)
    expect(report).toContain("| real home en light | 1 | 1 | 1 | 1 | 1 | 0 |")
    // Both, so that a refused score is not only seen as the one that Lighthouse rounds up.
    expect(report).toContain("| real home en light | 2 | 0.946 | 0.95 | 1 | 1 | 0 |")
    expect(report).toContain("| real home en light | 3 | not measured | not measured | 1 | 1 | 0 |")
    // The data blocks are counted apart from what runs.
    expect(report).toContain("| real home en light | 1 | 1 | 1 | 1 | 143 | 105624 |")
    expect(report).toContain(
      "| real home en light mobile | mobile | light | 1 | 0 | 1.2.3+abc | home_en |"
    )
    expect(report).toContain("| real | about | pt-BR | no content in this language |")
    expect(report).toContain(`| Commit | ${"a".repeat(40)} |`)
  })

  it("is only approved without problems", () => {
    expect(reportOf({ ...measurement, problems: [] })).toMatch(/^# .*: approved\n/)
  })
})
