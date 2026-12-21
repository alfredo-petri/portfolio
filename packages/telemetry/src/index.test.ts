import { describe, expect, it } from "vitest"

import { normalizeRoute, parseTraceparent, scrubAttributes } from "./index.ts"

describe("telemetry helpers", () => {
  it("normalizes Fastify route templates to the spec model", () => {
    expect(normalizeRoute("/v1/admin/contact-messages/:id/erasure")).toBe(
      "/v1/admin/contact-messages/{id}/erasure"
    )
    expect(normalizeRoute("/v1/admin/operations/:id")).toBe("/v1/admin/operations/{id}")
    expect(normalizeRoute("/health/ready")).toBe("/health/ready")
  })

  it("parses only valid W3C traceparent headers", () => {
    const traceId = "a".repeat(32)
    expect(parseTraceparent(`00-${traceId}-${"b".repeat(16)}-01`)).toEqual({
      traceId,
      spanId: "b".repeat(16),
    })
    expect(parseTraceparent("00-00000000000000000000000000000000-bbbbbbbbbbbbbbbb-01")).toBeNull()
    expect(parseTraceparent("not-a-traceparent")).toBeNull()
    expect(parseTraceparent(undefined)).toBeNull()
  })

  it("removes addresses, raw URLs and IP-like values from span attributes", () => {
    expect(
      scrubAttributes({
        "http.route": "/v1/admin/operations/{id}",
        "client.address": "203.0.113.7",
        note: "from 203.0.113.7",
        "network.peer.address": "203.0.113.7",
        safe: "ok",
      })
    ).toEqual({ "http.route": "/v1/admin/operations/{id}", safe: "ok" })
  })
})
