import { describe, expect, it } from "vitest"

import { metricsLine, metricsOf } from "./metrics.ts"
import { exactOf, reachesFloor, scoreOf } from "./scores.ts"

// Every number here is invented, and none is of a real run. Nothing here loads Lighthouse or a browser.
const SECRET = "SENTINEL-4e92d7"
const NAME = "RF1 static home en light run 3"
const AUDITS = {
  FCP: "first-contentful-paint",
  LCP: "largest-contentful-paint",
  TBT: "total-blocking-time",
  CLS: "cumulative-layout-shift",
  SI: "speed-index",
} as const
type Name = keyof typeof AUDITS
const NAMES = Object.keys(AUDITS) as Name[]

type Values = Record<string, unknown>
interface Report {
  readonly category: { score: number; auditRefs: Values[] }
  readonly audits: Record<string, unknown>
}

/** A report whose average is 0.916, which Lighthouse shows as 0.92. */
const low = (): Report => ({
  category: {
    score: 0.92,
    auditRefs: [
      { id: AUDITS.FCP, weight: 10 },
      { id: AUDITS.LCP, weight: 25 },
      { id: AUDITS.TBT, weight: 30 },
      { id: AUDITS.CLS, weight: 25 },
      { id: AUDITS.SI, weight: 10 },
      // It says more of the page, and does not count.
      { id: "metrics", weight: 0 },
    ],
  },
  audits: {
    [AUDITS.FCP]: { score: 0.9, numericValue: 2_000.5, numericUnit: "millisecond" },
    [AUDITS.LCP]: { score: 0.8, numericValue: 3_000.123456789, numericUnit: "millisecond" },
    [AUDITS.TBT]: { score: 0.92, numericValue: 150, numericUnit: "millisecond" },
    [AUDITS.CLS]: { score: 1, numericValue: 0, numericUnit: "unitless" },
    [AUDITS.SI]: { score: 1, numericValue: 3_000, numericUnit: "millisecond" },
    metrics: { score: 1, numericValue: 3_500, numericUnit: "millisecond" },
  },
})
const SAID: Readonly<Record<Name, string>> = {
  FCP: "FCP 2000.5 ms, score 0.9, weight 10, points 900",
  LCP: "LCP 3000.123456789 ms, score 0.8, weight 25, points 2000",
  TBT: "TBT 150 ms, score 0.92, weight 30, points 2760",
  CLS: "CLS 0, score 1, weight 25, points 2500",
  SI: "SI 3000 ms, score 1, weight 10, points 1000",
}
/** The whole line, with the metrics that are not there and what the total says. */
const lineWith = (total: string, ...absent: readonly Name[]) => {
  const parts = NAMES.map((name) => (absent.includes(name) ? `${name} unavailable` : SAID[name]))
  return `metrics of ${NAME}: ${[...parts, `total ${total}`].join("; ")}`
}
const NOTHING = lineWith("unavailable", ...NAMES)

const read = ({ category, audits }: Report) => metricsOf(category as never, audits as never)
const lineOf = (report: Report, points?: number) => metricsLine(NAME, read(report), points)
const refOf = ({ category }: Report, id: string): Values => {
  const found = category.auditRefs.find((ref) => ref.id === id)
  if (!found) throw new Error("no reference")
  return found
}

describe("metrics of a run of Lighthouse", () => {
  it("have the value, the score, the weight and the points of each one, and add up as the score", () => {
    const report = low()
    expect(lineOf(report)).toBe(lineWith("9160 of 10000"))
    const score = scoreOf("performance", report.category as never, report.audits as never)
    expect(score).toEqual({ score: 0.92, points: 9_160, weight: 100 })
    expect(read(report).total).toBe(score?.points)
    // Telling the metrics changes nothing of what is judged.
    expect(score && [exactOf(score), reachesFloor(score)]).toEqual([0.916, false])
    expect(report).toEqual(low())
  })

  it("are never rounded, so that a small shift is not shown as none", () => {
    for (const [value, said] of [
      [0.000_01, "CLS 0.00001,"],
      [0.000_000_1, "CLS 1e-7,"],
      [0.123_456_789, "CLS 0.123456789,"],
    ] as const) {
      const report = low()
      Object.assign(report.audits[AUDITS.CLS] as Values, { numericValue: value })
      expect(lineOf(report)).toContain(`; ${said}`)
    }
  })

  it("have nothing else that the report says", () => {
    const clean = read(low())
    const report = low()
    const texts = Object.fromEntries(
      ["title", "description", "displayValue", "explanation", "errorMessage", "errorStack"].map(
        (field) => [field, SECRET]
      )
    )
    for (const audit of Object.values(report.audits)) {
      Object.assign(audit as Values, texts, {
        ...{ id: SECRET, warnings: [SECRET], details: { url: SECRET, items: [{ [SECRET]: 1 }] } },
      })
    }
    for (const ref of report.category.auditRefs) Object.assign(ref, { acronym: SECRET })
    report.category.auditRefs.push({ id: SECRET, weight: 0 })
    Object.assign(report.category, { title: SECRET, description: SECRET })
    report.audits[SECRET] = { score: 1, numericValue: 1, numericUnit: SECRET }
    expect(read(report)).toEqual(clean)
    expect(lineOf(report)).toBe(lineWith("9160 of 10000"))
  })

  it("are unavailable one by one when something of them is absent or is not valid", () => {
    const cases: [what: string, (report: Report, id: string) => void][] = [
      ...[undefined, null, SECRET, 7, []].map((audit): (typeof cases)[number] => [
        `the audit is ${JSON.stringify(audit)}`,
        ({ audits }, id) => (audits[id] = audit),
      ]),
      ...(
        [
          ["numericValue", [undefined, null, Number.NaN, Infinity, -Infinity, -1, "1000", SECRET]],
          ["numericUnit", [undefined, null, "second", "byte", SECRET]],
          ["score", [undefined, null, Number.NaN, -0.01, 1.01, 0.955, "1", SECRET]],
        ] as const
      ).flatMap(([field, values]) =>
        values.map((value): (typeof cases)[number] => [
          `${field} is ${String(value)}`,
          ({ audits }, id) => Object.assign(audits[id] as Values, { [field]: value }),
        ])
      ),
      // 0 is the one of an audit that does not apply.
      ...[undefined, null, 0, 5, -10, Number.NaN, "10", SECRET].map(
        (weight): (typeof cases)[number] => [
          `the weight is ${String(weight)}`,
          (report, id) => Object.assign(refOf(report, id), { weight }),
        ]
      ),
      [
        "it is not in the category",
        (report, id) =>
          report.category.auditRefs.splice(report.category.auditRefs.indexOf(refOf(report, id)), 1),
      ],
      ...[0, 10].map((weight): (typeof cases)[number] => [
        `it is there again with the weight ${weight}`,
        ({ category }, id) => category.auditRefs.push({ id, weight }),
      ]),
      [
        "it cannot be read",
        ({ audits }, id) =>
          Object.defineProperty(audits[id], "numericValue", {
            get: () => {
              throw new Error(SECRET)
            },
          }),
      ],
    ]
    for (const name of NAMES) {
      for (const [what, change] of cases) {
        const report = low()
        change(report, AUDITS[name])
        // The others are still told, and are never added up without it.
        expect(lineOf(report), `${name}: ${what}`).toBe(lineWith("unavailable", name))
        expect(read(report).total, `${name}: ${what}`).toBeNull()
      }
      // The unit of the others is not its own.
      const report = low()
      const numericUnit = name === "CLS" ? "millisecond" : "unitless"
      Object.assign(report.audits[AUDITS[name]] as Values, { numericUnit })
      expect(lineOf(report), name).toBe(lineWith("unavailable", name))
    }
  })

  it("have no total when another audit counts, or when the sample has other points", () => {
    const report = low()
    report.category.auditRefs.push({ id: SECRET, weight: 5 })
    expect(lineOf(report)).toBe(lineWith("unavailable"))
    expect(read(report).total).toBeNull()

    expect(lineOf(low(), 9_160)).toBe(lineWith("9160 of 10000"))
    for (const points of [9_155, 9_165, 0, Number.NaN]) {
      expect(lineOf(low(), points), String(points)).toBe(lineWith("unavailable"))
    }
  })

  it("are all unavailable without a report, and never fail", () => {
    const broken = new Proxy(
      {},
      {
        get: () => {
          throw new Error(SECRET)
        },
      }
    )
    for (const value of [undefined, null, SECRET, 7, [], {}, { auditRefs: SECRET }, broken]) {
      expect(metricsLine(NAME, metricsOf(value as never, value as never))).toBe(NOTHING)
      expect(metricsLine(NAME, metricsOf(low().category as never, value as never))).toBe(NOTHING)
    }
    expect(metricsLine(NAME, undefined)).toBe(NOTHING)
  })
})
