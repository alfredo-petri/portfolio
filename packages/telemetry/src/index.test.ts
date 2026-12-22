import { describe, expect, it } from "vitest"

import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics"
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace"

import {
  createTelemetry,
  logBackgroundError,
  normalizeMethod,
  normalizeRoute,
  parseTraceparent,
  scrubAttributes,
  SpanStatusCode,
  startServerSpan,
} from "./index.ts"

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
        ipv6: "2001:db8::1",
        note6: "forwarded from 2001:db8::1",
        safe: "ok",
      })
    ).toEqual({ "http.route": "/v1/admin/operations/{id}", safe: "ok" })
  })

  it("normalizes HTTP methods to a small finite set", () => {
    expect(normalizeMethod("get")).toBe("GET")
    expect(normalizeMethod("POST")).toBe("POST")
    expect(normalizeMethod("PROPFIND")).toBe("OTHER")
    expect(normalizeMethod("X-CUSTOM")).toBe("OTHER")
  })

  it("only creates network exporters when an OTLP endpoint is configured", () => {
    const local = createTelemetry({
      serviceName: "example",
      serviceVersion: "0.0.0",
      environment: "test",
      logLevel: "silent",
    })
    expect(local.exporting).toEqual({ traces: false, metrics: false })
    const remote = createTelemetry({
      serviceName: "example",
      serviceVersion: "0.0.0",
      environment: "test",
      logLevel: "silent",
      otlpEndpoint: "http://127.0.0.1:1",
    })
    expect(remote.exporting).toEqual({ traces: true, metrics: true })
  })
})

describe("span names and error status", () => {
  it("uses the normalized method in server span names and marks background errors", async () => {
    const exporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({
      serviceName: "example",
      serviceVersion: "0.0.0",
      environment: "test",
      logLevel: "silent",
      spanExporter: exporter,
    })
    const span = startServerSpan(telemetry, "propfind", "/health/live", undefined)
    span.end()
    logBackgroundError(telemetry, "pgboss.error", new Error("synthetic secret"), "pg-boss error")
    await telemetry.forceFlush()
    const spans = exporter.getFinishedSpans()
    expect(spans.find((item) => item.attributes["http.route"])?.name).toBe("HTTP OTHER")
    const errorSpan = spans.find((item) => item.name === "pgboss.error")
    expect(errorSpan?.status.code).toBe(SpanStatusCode.ERROR)
    await telemetry.shutdown()
  })

  it("logs only the error name and safe code for background errors", async () => {
    const lines: string[] = []
    const telemetry = createTelemetry({
      serviceName: "example",
      serviceVersion: "0.0.0",
      environment: "test",
      logLevel: "info",
      logDestination: { write: (line: string) => void lines.push(line) },
    })
    logBackgroundError(
      telemetry,
      "pgpool.error",
      new Error("sensitive host and password"),
      "database pool error",
      "57P01"
    )
    const entry = JSON.parse(lines.join("\n")) as Record<string, unknown>
    expect(entry.event).toBe("pgpool.error")
    expect(entry.msg).toBe("database pool error")
    expect(entry.error_name).toBe("Error")
    expect(entry.error_code).toBe("57P01")
    expect(lines.join("\n")).not.toContain("sensitive host and password")
    await telemetry.shutdown()
  })
})

describe("queue and job metrics", () => {
  it("records retries, definitive failures, dead letters and queue depth without IDs", async () => {
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
    const telemetry = createTelemetry({
      serviceName: "example",
      serviceVersion: "0.0.0",
      environment: "test",
      logLevel: "silent",
      metricExporter,
    })
    telemetry.recordJob({
      queue: "contact.notify",
      outcome: "error",
      durationMs: 5,
      retryCount: 1,
      definitive: false,
    })
    telemetry.recordJob({
      queue: "contact.notify",
      outcome: "error",
      durationMs: 5,
      retryCount: 5,
      definitive: true,
      hasDeadLetter: true,
    })
    telemetry.recordJob({
      queue: "operations.purge",
      outcome: "error",
      durationMs: 5,
      retryCount: 1,
      definitive: true,
      hasDeadLetter: false,
    })
    telemetry.recordQueueDepth([
      { queue: "contact.notify", state: "queued", value: 3 },
      { queue: "contact.erase.dead", state: "failed", value: 1 },
    ])
    await telemetry.forceFlush()
    const metrics = metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics)
    const byName = new Map(metrics.map((metric) => [metric.descriptor.name, metric]))
    expect(byName.has("portfolio.job.retries")).toBe(true)
    expect(byName.has("portfolio.job.failures")).toBe(true)
    expect(byName.has("portfolio.job.dead_letter")).toBe(true)
    expect(byName.has("portfolio.job.definitive_failures")).toBe(true)
    expect(byName.has("portfolio.queue.depth")).toBe(true)
    const sample: { attributes: Record<string, unknown> }[] = []
    for (const metric of byName.values()) {
      const points = (Array.isArray(metric.dataPoints)
        ? metric.dataPoints
        : [metric.dataPoints]) as unknown as { attributes: Record<string, unknown> }[]
      sample.push(...points)
    }
    const json = JSON.stringify(sample.map((point) => point.attributes))
    expect(json).toContain("contact.notify")
    expect(json).toContain("contact.erase.dead")
    expect(json).toContain("operations.purge")
    expect(json).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i)
    await telemetry.shutdown()
  })
})
