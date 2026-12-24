import { describe, expect, it } from "vitest"

import {
  buildOtlpPayload,
  canTrackLcp,
  clampRumSpanTimes,
  isLcpEntryAllowed,
  createClsTracker,
  recordLayoutShift,
  errorFingerprintInput,
  normalizeAssetPath,
  normalizeVitalValue,
  parseBuildMeta,
  randomHex,
  ratingFor,
  routeForPath,
  RUM_ENDPOINT,
  RUM_SCOPE,
  sha256Hex,
  supportsEntryType,
  type RumSpanSpec,
} from "./contract.ts"

const COMMIT = "a".repeat(40)
const RESOURCE = { serviceVersion: "1.2.3", vcsRevision: COMMIT, instanceId: "b".repeat(32) }

const at = <T>(items: readonly T[], index: number): T => {
  const item = items[index]
  if (item === undefined) throw new Error(`missing item ${index}`)
  return item
}

const spanKeys = [
  "attributes",
  "endTimeUnixNano",
  "kind",
  "name",
  "spanId",
  "startTimeUnixNano",
  "traceId",
]

describe("browser RUM contract", () => {
  it("maps only the three fixed route literals", () => {
    expect(routeForPath("/")).toBe("home_en")
    expect(routeForPath("/pt-br")).toBe("home_pt_br")
    for (const path of ["/missing", "/pt-br/", "/pt-br/sobre", "/?q=secret", "/foo"]) {
      expect(routeForPath(path)).toBe("not_found")
    }
    expect(RUM_ENDPOINT).toBe("/rum/v1/traces")
  })

  it("ratings follow Web Vitals thresholds and values stay within gateway limits", () => {
    expect(ratingFor("LCP", 2_500)).toBe("good")
    expect(ratingFor("LCP", 2_501)).toBe("needs-improvement")
    expect(ratingFor("LCP", 4_001)).toBe("poor")
    expect(ratingFor("INP", 200)).toBe("good")
    expect(ratingFor("INP", 500)).toBe("needs-improvement")
    expect(ratingFor("INP", 501)).toBe("poor")
    expect(ratingFor("CLS", 0.1)).toBe("good")
    expect(ratingFor("CLS", 0.25)).toBe("needs-improvement")
    expect(ratingFor("CLS", 0.26)).toBe("poor")
    expect(normalizeVitalValue("LCP", -1)).toBe(0)
    expect(normalizeVitalValue("LCP", 900_000)).toBe(600_000)
    expect(normalizeVitalValue("CLS", 4)).toBe(1)
    expect(normalizeVitalValue("INP", Number.NaN)).toBeUndefined()
  })

  it("parses only release version plus a full lowercase commit from the version meta", () => {
    expect(parseBuildMeta(`1.2.3+${COMMIT}`)).toEqual({
      serviceVersion: "1.2.3",
      vcsRevision: COMMIT,
    })
    for (const value of [
      null,
      "",
      "1.2.3",
      `1.2.3+${"A".repeat(40)}`,
      "1.2.3+abc123",
      "1.2.3+local",
      `1.2.3+${COMMIT}+extra`,
      `1.2.3-beta+${COMMIT}`,
    ]) {
      expect(parseBuildMeta(value)).toBeUndefined()
    }
  })

  it("builds a minimal closed OTLP envelope with no deployment.environment", () => {
    const specs: RumSpanSpec[] = [
      {
        kind: "web_vitals",
        route: "home_en",
        vital: "LCP",
        value: 1_800,
        startMs: 1_700_000_000_000,
        endMs: 1_700_000_001_000,
      },
      {
        kind: "web_vitals",
        route: "home_pt_br",
        vital: "CLS",
        value: 0.05,
        startMs: 1_700_000_000_000,
        endMs: 1_700_000_001_000,
      },
      {
        kind: "web_vitals",
        route: "not_found",
        vital: "INP",
        value: 120,
        startMs: 1_700_000_000_500,
        endMs: 1_700_000_000_620,
      },
      {
        kind: "js_error",
        route: "home_en",
        errorType: "error",
        fingerprint: "c".repeat(64),
        startMs: 1_700_000_002_000,
        endMs: 1_700_000_002_000,
      },
    ]
    const payload = buildOtlpPayload(RESOURCE, specs)
    expect(Object.keys(payload)).toEqual(["resourceSpans"])
    expect(payload.resourceSpans).toHaveLength(1)
    const resourceSpan = at(payload.resourceSpans, 0)
    expect(Object.keys(resourceSpan)).toEqual(["resource", "scopeSpans"])
    expect(resourceSpan.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "portfolio-web" } },
      { key: "service.version", value: { stringValue: "1.2.3" } },
      { key: "service.instance.id", value: { stringValue: "b".repeat(32) } },
      { key: "vcs.revision", value: { stringValue: COMMIT } },
    ])
    const scopeSpan = at(resourceSpan.scopeSpans, 0)
    expect(Object.keys(scopeSpan)).toEqual(["scope", "spans"])
    expect(scopeSpan.scope).toEqual(RUM_SCOPE)
    expect(scopeSpan.spans).toHaveLength(4)
    for (const span of scopeSpan.spans) {
      expect(Object.keys(span).sort()).toEqual(spanKeys)
      expect(span.kind).toBe(1)
      expect(span.traceId).toMatch(/^[0-9a-f]{32}$/)
      expect(span.traceId).not.toBe("0".repeat(32))
      expect(span.spanId).toMatch(/^[0-9a-f]{16}$/)
      expect(span.spanId).not.toBe("0".repeat(16))
      expect(span.startTimeUnixNano).toMatch(/^[0-9]{19}$/)
      expect(span.endTimeUnixNano).toMatch(/^[0-9]{19}$/)
      expect(BigInt(span.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(span.startTimeUnixNano))
    }
    expect(at(scopeSpan.spans, 0).attributes).toEqual([
      { key: "page.route", value: { stringValue: "home_en" } },
      { key: "web_vital.name", value: { stringValue: "LCP" } },
      { key: "web_vital.value", value: { doubleValue: 1_800 } },
      { key: "web_vital.rating", value: { stringValue: "good" } },
    ])
    expect(at(scopeSpan.spans, 2).attributes).toEqual([
      { key: "page.route", value: { stringValue: "not_found" } },
      { key: "web_vital.name", value: { stringValue: "INP" } },
      { key: "web_vital.value", value: { doubleValue: 120 } },
      { key: "web_vital.rating", value: { stringValue: "good" } },
    ])
    const errorSpan = at(scopeSpan.spans, 3)
    expect(errorSpan.name).toBe("js_error")
    expect(errorSpan.attributes).toEqual([
      { key: "page.route", value: { stringValue: "home_en" } },
      { key: "error.type", value: { stringValue: "error" } },
      { key: "error.fingerprint", value: { stringValue: "c".repeat(64) } },
    ])
    expect(JSON.stringify(payload)).not.toContain("deployment.environment")
    expect(JSON.stringify(payload)).not.toContain("schemaUrl")
  })

  it("omits an invalid error fingerprint instead of sending it", () => {
    const payload = buildOtlpPayload(RESOURCE, [
      {
        kind: "js_error",
        route: "not_found",
        errorType: "unhandledrejection",
        fingerprint: "not-a-hash",
        startMs: 10,
        endMs: 10,
      },
    ])
    expect(at(at(at(payload.resourceSpans, 0).scopeSpans, 0).spans, 0).attributes).toEqual([
      { key: "page.route", value: { stringValue: "not_found" } },
      { key: "error.type", value: { stringValue: "unhandledrejection" } },
    ])
  })

  it("generates ephemeral lowercase hexadecimal identifiers", () => {
    const first = randomHex(16)
    const second = randomHex(16)
    expect(first).toMatch(/^[0-9a-f]{32}$/)
    expect(first).not.toBe("0".repeat(32))
    expect(first).not.toBe(second)
    expect(randomHex(8)).toMatch(/^[0-9a-f]{16}$/)
  })

  it("hashes only type, relative asset and position for the error fingerprint", async () => {
    const input = errorFingerprintInput("error", "/_astro/app.js", 12, 4)
    expect(input).toBe("error|/_astro/app.js|12|4")
    const hash = await sha256Hex(input)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(await sha256Hex(input)).toBe(hash)
    expect(await sha256Hex(errorFingerprintInput("error", "/_astro/other.js", 12, 4))).not.toBe(
      hash
    )
    expect(
      normalizeAssetPath(
        "https://alfredopetri.dev.br/_astro/app.js?v=1#x",
        "https://alfredopetri.dev.br"
      )
    ).toBe("/_astro/app.js")
    expect(
      normalizeAssetPath("https://evil.example.test/secret?q=1", "https://alfredopetri.dev.br")
    ).toBe("external")
    expect(normalizeAssetPath("", "https://alfredopetri.dev.br")).toBe("inline")
  })

  it("keeps the largest CLS session window with a 1 s gap and 5 s cap", () => {
    const origin = 1_700_000_000_000
    let tracker = createClsTracker(origin)
    tracker = recordLayoutShift(tracker, { startTime: 1_000, value: 0.08 }, origin)
    tracker = recordLayoutShift(tracker, { startTime: 2_500, value: 0.08 }, origin)
    expect(tracker.maxValue).toBeCloseTo(0.08)

    let t2 = createClsTracker(origin)
    t2 = recordLayoutShift(t2, { startTime: 1_000, value: 0.04 }, origin)
    t2 = recordLayoutShift(t2, { startTime: 1_500, value: 0.04 }, origin)
    expect(t2.maxValue).toBeCloseTo(0.08)

    let t3 = createClsTracker(origin)
    t3 = recordLayoutShift(t3, { startTime: 1_000, value: 0.05 }, origin)
    t3 = recordLayoutShift(t3, { startTime: 1_800, value: 0.01 }, origin)
    t3 = recordLayoutShift(t3, { startTime: 2_600, value: 0.01 }, origin)
    t3 = recordLayoutShift(t3, { startTime: 3_400, value: 0.01 }, origin)
    t3 = recordLayoutShift(t3, { startTime: 4_200, value: 0.01 }, origin)
    expect(t3.maxValue).toBeCloseTo(0.09)
    t3 = recordLayoutShift(t3, { startTime: 6_000, value: 0.01 }, origin)
    expect(t3.maxValue).toBeCloseTo(0.09)

    let ignored = createClsTracker(origin)
    ignored = recordLayoutShift(
      ignored,
      { startTime: 1_000, value: 0.5, hadRecentInput: true },
      origin
    )
    expect(ignored.maxValue).toBe(0)
  })

  it("clamps span times into the gateway timestamp window", () => {
    const now = 1_700_000_000_000
    const day = 24 * 60 * 60 * 1000
    const old = clampRumSpanTimes(now - 25 * 60 * 60 * 1000, now, now)
    expect(old.startMs).toBeGreaterThanOrEqual(now - day)
    expect(old.startMs).toBeLessThanOrEqual(now)
    expect(old.endMs).toBe(now)
    expect(old.endMs).toBeGreaterThanOrEqual(old.startMs)
    const recent = clampRumSpanTimes(now - 1_000, now - 500, now)
    expect(recent).toEqual({ startMs: now - 1_000, endMs: now - 500 })
    const bothOld = clampRumSpanTimes(now - 30 * 60 * 60 * 1000, now - 29 * 60 * 60 * 1000, now)
    expect(bothOld.startMs).toBeGreaterThanOrEqual(now - day)
    expect(bothOld.endMs).toBeGreaterThanOrEqual(bothOld.startMs)
    expect(bothOld.endMs).toBeLessThanOrEqual(now)
  })

  it("discards LCP entries whose start time is after the first hidden", () => {
    expect(isLcpEntryAllowed(50, undefined)).toBe(true)
    expect(isLcpEntryAllowed(50, 100)).toBe(true)
    expect(isLcpEntryAllowed(100, 100)).toBe(true)
    expect(isLcpEntryAllowed(100_000, 100)).toBe(false)
  })

  it("checks PerformanceObserver.supportedEntryTypes before using an entry type", () => {
    expect(supportsEntryType(["layout-shift", "largest-contentful-paint"], "layout-shift")).toBe(
      true
    )
    expect(supportsEntryType(["largest-contentful-paint"], "layout-shift")).toBe(false)
    expect(supportsEntryType(undefined, "layout-shift")).toBe(false)
    expect(supportsEntryType([], "layout-shift")).toBe(false)
  })

  it("tracks LCP only on a page that started and remains visible", () => {
    expect(canTrackLcp(false, "visible")).toBe(true)
    expect(canTrackLcp(true, "visible")).toBe(false)
    expect(canTrackLcp(false, "hidden")).toBe(false)
  })

  it("rejects invalid resource values", () => {
    expect(() => buildOtlpPayload({ ...RESOURCE, serviceVersion: "1.2.3+abc" }, [])).toThrow(
      /invalid RUM resource/
    )
    expect(() => buildOtlpPayload({ ...RESOURCE, vcsRevision: "abc" }, [])).toThrow(
      /invalid RUM resource/
    )
    expect(() => buildOtlpPayload({ ...RESOURCE, instanceId: "0".repeat(32) }, [])).toThrow(
      /invalid RUM resource/
    )
  })
})
