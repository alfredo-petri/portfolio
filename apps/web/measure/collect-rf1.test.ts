import { afterEach, describe, expect, it, vi } from "vitest"

import { collectRf1 } from "./collect-rf1.ts"
import { METRICS, PERFORMANCE } from "./metrics-fixture.ts"

// Lighthouse and the browser are functions of this file: nothing is started, measured or asked for.
const stand = vi.hoisted(() => ({ lighthouse: vi.fn(), events: [] as string[] }))
vi.mock("lighthouse", () => ({ default: stand.lighthouse, Audit: Object, Gatherer: Object }))
vi.mock("./browser.ts", () => ({
  openBrowser: () =>
    Promise.resolve({
      port: 1,
      close: () => {
        stand.events.push("closed")
        return Promise.resolve()
      },
    }),
}))

const SECRET = "SENTINEL-4e92d7"
const URL_OF = "http://127.0.0.1:1/"

/** The audit that has that metric, and texts that nobody may repeat. */
const audit = ({ value, score }: { value: number; score: number }, unit = "millisecond") => ({
  ...{ score, numericValue: value, numericUnit: unit },
  ...{ title: SECRET, displayValue: SECRET, details: { url: SECRET } },
})
const report = (score = PERFORMANCE.score) => ({
  lhr: {
    lighthouseVersion: "12.8.2",
    environment: { hostUserAgent: "HeadlessChrome/161.0.0.0", benchmarkIndex: 7 },
    configSettings: { formFactor: "mobile" },
    requestedUrl: URL_OF,
    finalDisplayedUrl: URL_OF,
    categories: {
      performance: {
        score,
        auditRefs: [
          { id: "first-contentful-paint", weight: 10 },
          { id: "largest-contentful-paint", weight: 25 },
          { id: "total-blocking-time", weight: 30 },
          { id: "cumulative-layout-shift", weight: 25 },
          { id: "speed-index", weight: 10 },
        ],
      },
      accessibility: { score: 1, auditRefs: [{ id: "button-name", weight: 10 }] },
    },
    audits: {
      "first-contentful-paint": audit(METRICS.FCP),
      "largest-contentful-paint": audit(METRICS.LCP),
      "total-blocking-time": audit(METRICS.TBT),
      "cumulative-layout-shift": audit(METRICS.CLS, "unitless"),
      "speed-index": audit(METRICS.SI),
      "button-name": { score: 1 },
    },
  },
})
const SAMPLE = {
  ...{ id: "static home en light", run: 3, lighthouse: "12.8.2", formFactor: "mobile" },
  ...{ browser: "HeadlessChrome/161.0.0.0", requestedUrl: URL_OF, finalUrl: URL_OF, error: null },
  performance: PERFORMANCE,
  accessibility: { score: 1, points: 1_000, weight: 10 },
  ...{ cls: 0, page: null },
}

describe("what a run of Lighthouse tells of its metrics", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    stand.lighthouse.mockReset()
    stand.events.length = 0
  })
  const start = (answer: unknown, tell?: (metrics: unknown) => void) => {
    stand.lighthouse.mockImplementation(() => {
      stand.events.push("measured")
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)
    })
    return collectRf1(SAMPLE.id, SAMPLE.run, URL_OF, undefined, tell)
  }
  const listen = () => {
    const told: unknown[] = []
    return {
      told,
      tell: (metrics: unknown) => {
        stand.events.push("told")
        told.push(metrics)
      },
    }
  }

  it("comes from the only navigation, and is not a part of the sample", async () => {
    const written = (["log", "error", "warn", "info"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {})
    )
    const { told, tell } = listen()
    expect(await start(report(), tell)).toEqual(SAMPLE)
    expect(told).toEqual([METRICS])
    expect(stand.events).toEqual(["measured", "told", "closed"])

    // The same sample without anyone who listens, from the same request to Lighthouse.
    expect(await start(report())).toEqual(SAMPLE)
    const [first, second, ...more] = stand.lighthouse.mock.calls
    expect(second).toEqual(first)
    expect(more).toEqual([])
    // Another process reads what this one writes, so it says nothing by itself.
    for (const spy of written) expect(spy).not.toHaveBeenCalled()
  })

  it("is told before the score is read, also when the score refuses the sample", async () => {
    const { told, tell } = listen()
    await expect(start(report(0.5), tell)).rejects.toThrow("a score contradicts its audits")
    expect(told).toEqual([METRICS])
    expect(stand.events).toEqual(["measured", "told", "closed"])
  })

  it("is nothing when Lighthouse gave no result", async () => {
    const { told, tell } = listen()
    await expect(start(undefined, tell)).rejects.toThrow("Lighthouse returned nothing")
    await expect(start(new Error(SECRET), tell)).rejects.toThrow(SECRET)
    expect(told).toEqual([])
    expect(stand.events).toEqual(["measured", "closed", "measured", "closed"])
  })

  it("does not change the sample when who listens fails", async () => {
    let asked = 0
    const sample = await start(report(), () => {
      asked += 1
      throw new Error(SECRET)
    })
    expect([asked, sample]).toEqual([1, SAMPLE])
    expect(stand.events).toEqual(["measured", "closed"])
  })
})
