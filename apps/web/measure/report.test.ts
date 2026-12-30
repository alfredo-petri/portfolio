import { describe, expect, it } from "vitest"

import { reportOf } from "./report.ts"
import type { Rf1Sample, Rf2Sample } from "./samples.ts"

const rf1 = (run: number, performance: number | null): Rf1Sample => ({
  id: "real home en light",
  run,
  lighthouse: "12.8.2",
  browser: "HeadlessChrome/161.0.0.0",
  formFactor: "mobile",
  requestedUrl: "http://127.0.0.1:1/",
  finalUrl: "http://127.0.0.1:1/",
  error: null,
  performance,
  accessibility: 1,
  cls: 0,
  page: null,
})
const bytes = (gzip: number) => ({ bytes: 1, gzip, sha256: "a".repeat(64) })
const rf2: Rf2Sample = {
  id: "real home en light",
  requestedUrl: "http://127.0.0.1:1/",
  external: [
    {
      ...{ address: { kind: "own", sha256: "a".repeat(64) }, from: [], received: 1 },
      ...bytes(100),
    },
  ],
  inline: [{ position: 0, type: "classic", runs: 1, ...bytes(20) }],
  declared: [],
  documents: [
    { frame: null, files: [], moved: [], added: [] },
    {
      frame: { kind: "own", sha256: "c".repeat(64) },
      files: [],
      moved: [],
      added: [{ type: "classic", address: { kind: "none", sha256: null }, ...bytes(3) }],
    },
  ],
  inert: [{ position: 1, type: "application/ld+json", runs: 0, ...bytes(7) }],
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
  rf1: [rf1(1, 1), rf1(2, 0.9), rf1(3, null)],
  rf2: [rf2],
  rum: [
    {
      id: "real home en light",
      requestedUrl: "http://127.0.0.1:1/",
      sent: 1,
      refused: 0,
      build: "1.2.3+abc",
      theme: "light",
      route: "home_en",
    },
  ],
  problems: ["RF1 real home en light run 2: performance is 0.9, below 0.95"],
} as const

describe("report of the measurements (CA-35)", () => {
  it("shows every sample, the failed ones too, and the absences of the plan", () => {
    const report = reportOf(measurement)
    expect(report).toMatch(/^# .*: refused\n\n- RF1 real home en light run 2: /)
    expect(report).toContain("| real home en light | 1 | 1 | 1 | 0 |")
    expect(report).toContain("| real home en light | 2 | 0.9 | 1 | 0 |")
    expect(report).toContain("| real home en light | 3 | not measured | 1 | 0 |")
    // The data blocks are counted apart from what runs.
    expect(report).toContain("| real home en light | 1 | 1 | 1 | 1 | 123 | 105624 |")
    expect(report).toContain("| real home en light | light | 1 | 0 | 1.2.3+abc | home_en |")
    expect(report).toContain("| real | about | pt-BR | no content in this language |")
    expect(report).toContain(`| Commit | ${"a".repeat(40)} |`)
  })

  it("is only approved without problems", () => {
    expect(reportOf({ ...measurement, problems: [] })).toMatch(/^# .*: approved\n/)
  })
})
