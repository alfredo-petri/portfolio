import { afterEach, describe, expect, it, vi } from "vitest"

import { createTraceState } from "@opentelemetry/api"
import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics"
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace"

import {
  createTelemetry,
  formatTraceparent,
  logBackgroundError,
  normalizeMethod,
  normalizeRoute,
  parseTraceparent,
  runSpan,
  scrubAttributes,
  SpanKind,
  SpanStatusCode,
  startServerSpan,
  type Span,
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
      sampled: true,
    })
    expect(parseTraceparent(`00-${traceId}-${"b".repeat(16)}-02`)?.sampled).toBe(false)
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

  it("removes blocked keys and sensitive values at any depth", () => {
    expect(
      scrubAttributes({
        safe: { "client.address": "example", kept: "ok", list: [{ "url.path": "/x", n: 1 }] },
        mixed: ["ok", "203.0.113.7"],
        numbers: [1, 2],
      })
    ).toEqual({ safe: { kept: "ok", list: [{ n: 1 }] }, numbers: [1, 2] })
  })

  it.each([
    "for=2001:db8::1",
    "peer:2001:db8::1.",
    '"[2001:db8::1]:443"',
    "::ffff:203.0.113.7",
    "fe80::1%eth0",
    "see https://example.com/a",
    "postgres://user@db/portfolio",
    "/v1/admin?cursor=abc",
    "person@example.com",
    "0190d5a0-0000-7000-8000-00000000a0b1",
  ])("treats %j as sensitive", (value) => {
    expect(scrubAttributes({ value, safe: "12:30:45 v0.4.2" })).toEqual({ safe: "12:30:45 v0.4.2" })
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
    expect(local.exporting).toEqual({ traces: false, metrics: false, logs: false })
    const remote = createTelemetry({
      serviceName: "example",
      serviceVersion: "0.0.0",
      environment: "test",
      logLevel: "silent",
      otlpEndpoint: "http://127.0.0.1:1",
    })
    expect(remote.exporting).toEqual({ traces: true, metrics: true, logs: true })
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

describe("span redaction before export (P2-OP-07, D-044)", () => {
  const IP = "203.0.113.7"
  const link = { traceId: "a".repeat(32), spanId: "b".repeat(16), traceFlags: 1 }

  const exportSpan = async (name: string, record: (span: Span) => void) => {
    const spanExporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({
      serviceName: "example",
      serviceVersion: "0.0.0",
      environment: "test",
      logLevel: "silent",
      spanExporter,
    })
    const span = telemetry.tracer.startSpan(name)
    record(span)
    span.end()
    await telemetry.forceFlush()
    const [exported] = spanExporter.getFinishedSpans()
    return exported!
  }

  it("removes addresses from events and links and keeps their safe attributes", async () => {
    const span = await exportSpan("contact.notify", (active) => {
      active.addEvent("job.retried", { "client.address": IP, reason: IP, outcome: "retried" })
      active.addLink({
        context: link,
        attributes: { "url.full": `http://${IP}/`, outcome: "sent" },
      })
    })
    expect(span.events[0]?.attributes).toEqual({ outcome: "retried" })
    expect(span.links[0]?.attributes).toEqual({ outcome: "sent" })
  })

  it("exports only listed attributes, and only with the expected shape", async () => {
    const span = await exportSpan("contact.notify", (active) => {
      active.setAttributes({
        "http.request.method": "POST",
        "http.route": "/v1/admin/operations/{id}",
        "http.response.status_code": 202,
        "messaging.destination.name": "contact.notify",
        "contact.name": "Zelda Unique",
        "baggage.user": "zelda",
        constructor: "inherited",
        outcome: "Zelda Unique wrote",
        "error.code": 57,
        "queue.state": { nested: "ready" },
      })
    })
    expect(span.attributes).toEqual({
      "http.request.method": "POST",
      "http.route": "/v1/admin/operations/{id}",
      "http.response.status_code": 202,
      "messaging.destination.name": "contact.notify",
    })
  })

  it("keeps the type of an exception without its message, stack or status text", async () => {
    const span = await exportSpan("contact.notify", (active) => {
      active.recordException(new TypeError("Zelda Unique at zelda"))
      active.setStatus({ code: SpanStatusCode.ERROR, message: "Zelda Unique" })
    })
    expect(span.events[0]).toMatchObject({
      name: "exception",
      attributes: { "exception.type": "TypeError" },
    })
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR })
    expect(JSON.stringify([span.events, span.status])).not.toContain("Zelda")
  })

  it("replaces free text in span and event names", async () => {
    const span = await exportSpan(`GET /v1/people/zelda from ${IP}`, (active) => {
      active.addEvent("Zelda Unique signed in")
      active.addEvent("job.retried")
    })
    expect(span.name).toBe("unlisted")
    expect(span.events.map((event) => event.name)).toEqual(["unlisted", "job.retried"])
    expect((await exportSpan("HTTP GET", () => {})).name).toBe("HTTP GET")
  })

  it("drops the trace state, which other systems fill freely", async () => {
    const context = { ...link, traceState: createTraceState("vendor=zelda") }
    const span = await exportSpan("contact.notify", (active) => active.addLink({ context }))
    expect(span.links[0]?.context).toEqual(link)
  })
})

const metricsOf = (exporter: InMemoryMetricExporter) =>
  exporter
    .getMetrics()
    .flatMap((resource) => resource.scopeMetrics)
    .flatMap((scope) => scope.metrics)

describe("metric dimensions (D-044)", () => {
  it("drops a raw path, an address and free text", async () => {
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
    const telemetry = createTelemetry({
      serviceName: "example",
      serviceVersion: "0.0.0",
      environment: "test",
      logLevel: "silent",
      metricExporter,
    })
    telemetry.recordHttpRequest({
      method: "GET",
      route: "/v1/admin/operations/0190d5a0-0000-7000-8000-00000000a0b1",
      statusCode: 200,
      durationMs: 1,
    })
    telemetry.recordJob({ queue: "203.0.113.7", outcome: "Zelda Unique", durationMs: 1 })
    telemetry.recordQueueDepth([{ queue: "contact.notify", state: "Zelda", value: 1 }])
    await telemetry.forceFlush()
    const dimensions = Object.fromEntries(
      metricsOf(metricExporter).map((metric) => [
        metric.descriptor.name,
        metric.dataPoints.map((point) => point.attributes),
      ])
    )
    expect(dimensions).toEqual({
      "http.server.request.duration": [
        { "http.request.method": "GET", "http.response.status_code": 200 },
      ],
      "portfolio.job.duration": [{}],
      "portfolio.queue.depth": [{ "messaging.destination.name": "contact.notify" }],
    })
    await telemetry.shutdown()
  })
})

describe("trace sampling (TRACE_SAMPLE_RATIO)", () => {
  const TRACE_ID = "c".repeat(32)
  const traceparent = (flags: string) => `00-${TRACE_ID}-${"d".repeat(16)}-${flags}`

  const setup = (sampleRatio: number) => {
    const spanExporter = new InMemorySpanExporter()
    const telemetry = createTelemetry({
      serviceName: "example",
      serviceVersion: "0.0.0",
      environment: "test",
      logLevel: "silent",
      spanExporter,
      sampleRatio,
    })
    return { spanExporter, telemetry }
  }

  afterEach(() => vi.restoreAllMocks())

  it("samples requests by the ratio, whatever flag the client sends", async () => {
    const { spanExporter, telemetry } = setup(0.25)
    const random = vi.spyOn(Math, "random")
    for (const [value, header] of [
      [0.24, traceparent("00")],
      [0.24, undefined],
      [0.25, traceparent("01")],
      [0.25, undefined],
    ] as const) {
      random.mockReturnValue(value)
      startServerSpan(telemetry, "GET", "/health/live", header).end()
    }
    await telemetry.forceFlush()
    expect(spanExporter.getFinishedSpans()).toHaveLength(2)
  })

  it.each([
    [0.9, false],
    [0.1, true],
  ])("carries the decision of the request into the job (%d)", async (value, sampled) => {
    const { spanExporter, telemetry } = setup(0.5)
    vi.spyOn(Math, "random").mockReturnValue(value)
    const request = startServerSpan(telemetry, "POST", "/v1/contact-messages", traceparent("01"))
    vi.spyOn(Math, "random").mockReturnValue(1 - value)
    const job = await runSpan(
      telemetry,
      { name: "contact.notify", kind: SpanKind.CONSUMER, traceparent: formatTraceparent(request) },
      async (span) => span.spanContext()
    )
    request.end()
    await telemetry.forceFlush()
    expect(job.traceId).toBe(TRACE_ID)
    expect(spanExporter.getFinishedSpans()).toHaveLength(sampled ? 2 : 0)
  })
})

describe("queue and job metrics", () => {
  it("counts a job discarded before it ran as a failure, without a duration", async () => {
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
    const telemetry = createTelemetry({
      serviceName: "example",
      serviceVersion: "0.0.0",
      environment: "test",
      logLevel: "silent",
      metricExporter,
    })
    const discarded = { queue: "contact.erase", hasDeadLetter: true }
    telemetry.recordDiscardedJob({ ...discarded, definitive: false })
    telemetry.recordDiscardedJob({ ...discarded, definitive: true })
    await telemetry.forceFlush()
    const totals = Object.fromEntries(
      metricsOf(metricExporter).map(({ descriptor, dataPoints }) => [
        descriptor.name,
        dataPoints.map((point) => point.value),
      ])
    )
    expect(totals).toEqual({
      "portfolio.job.discarded": [2],
      "portfolio.job.failures": [2],
      "portfolio.job.retries": [1],
      "portfolio.job.definitive_failures": [1],
      "portfolio.job.dead_letter": [1],
    })
    await telemetry.shutdown()
  })

  it("counts RUM payloads whose reserved deployment.environment was replaced without attributes", async () => {
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
    const telemetry = createTelemetry({
      serviceName: "portfolio-rum-gateway",
      serviceVersion: "0.0.0",
      environment: "test",
      logLevel: "silent",
      metricExporter,
    })
    telemetry.recordRumDeploymentEnvironmentReplaced()
    telemetry.recordRumDeploymentEnvironmentReplaced()
    await telemetry.forceFlush()
    expect(metricsOf(metricExporter)).toMatchObject([
      {
        descriptor: { name: "portfolio.rum.deployment_environment_replaced" },
        dataPoints: [{ attributes: {}, value: 2 }],
      },
    ])
    await telemetry.shutdown()
  })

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
    telemetry.recordQueueDelay([{ queue: "contact.notify", seconds: 301 }])
    telemetry.recordExhaustedPending(3)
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
    expect(byName.get("portfolio.queue.ready_oldest")?.dataPoints).toMatchObject([
      { attributes: { "messaging.destination.name": "contact.notify" }, value: 301 },
    ])
    expect(byName.get("portfolio.erasure.exhausted_pending")?.dataPoints).toMatchObject([
      { attributes: {}, value: 3 },
    ])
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
