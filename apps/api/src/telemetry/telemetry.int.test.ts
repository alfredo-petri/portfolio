import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"

import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs"
import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics"
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace"
import { afterEach, describe, expect, it, vi } from "vitest"

import { WEB_ORIGIN, setupTestApp } from "../../test/test-app.ts"

const manifestVersion = (
  JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8")) as {
    version: string
  }
).version
const TRACE_ID = "a".repeat(32)
const TRACEPARENT = `00-${TRACE_ID}-${"b".repeat(16)}-01`
const IP = "203.0.113.7"
const person = {
  name: "Zelda Unique",
  email: "zelda.unique@example.com",
  message: "Confidential message content 987654",
  locale: "en",
}

const capture = () => {
  const lines: string[] = []
  return { lines, destination: { write: (line: string) => void lines.push(line) } }
}

describe("telemetry privacy and correlation (CA19, CA20, CA26)", () => {
  const spanExporter = new InMemorySpanExporter()
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
  const logs = capture()
  const harness = setupTestApp(
    { serviceVersion: manifestVersion },
    {
      spanExporter,
      metricExporter,
      logDestination: logs.destination,
      logLevel: "info",
    }
  )

  it("correlates logs, spans and job traceparent without PII or IP; metrics stay low-cardinality", async () => {
    const submitted = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      remoteAddress: IP,
      headers: { "idempotency-key": randomUUID(), traceparent: TRACEPARENT },
      payload: person,
    })
    expect(submitted.statusCode).toBe(202)
    const messageId = submitted.json<{ id: string }>().id

    const invalid = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      remoteAddress: IP,
      headers: { "idempotency-key": randomUUID() },
      payload: { ...person, message: "short" },
    })
    expect(invalid.statusCode).toBe(400)

    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    harness.context.boss.emit("error", new Error("sensitive-boss-detail-123"))
    harness.context.telemetry.recordHttpRequest({
      method: "PROPFIND",
      route: "/health/live",
      statusCode: 200,
      durationMs: 1,
    })
    const ids = Array.from({ length: 10 }, () => randomUUID())
    for (const id of ids) {
      const response = await harness.app.inject({
        method: "POST",
        url: `/v1/admin/contact-messages/${id}/erasure`,
        remoteAddress: IP,
        headers: {
          cookie: user.cookie,
          origin: WEB_ORIGIN,
          "idempotency-key": randomUUID(),
        },
        payload: { confirm: true },
      })
      expect(response.statusCode).toBe(404)
    }

    await harness.context.telemetry.forceFlush()
    const spans = spanExporter.getFinishedSpans()
    const submittedSpan = spans.find(
      (span) =>
        span.attributes["http.route"] === "/v1/contact-messages" &&
        span.attributes["http.response.status_code"] === 202
    )
    expect(submittedSpan).toBeDefined()
    expect(submittedSpan?.spanContext().traceId).toBe(TRACE_ID)

    const parsedLogs = logs.lines
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const requestLog = parsedLogs.find(
      (entry) =>
        entry.event === "http.request" &&
        entry.http_route === "/v1/contact-messages" &&
        entry.status_code === 202
    )
    expect(requestLog?.trace_id).toBe(TRACE_ID)
    expect(requestLog?.["service.version"]).toBe(manifestVersion)
    expect(requestLog?.["service.name"]).toBe("portfolio-api")
    expect(requestLog?.deployment_environment ?? requestLog?.["deployment.environment"]).toBe(
      "test"
    )

    const job = await harness.database.pool.query<{ traceparent: string }>(
      "select data->>'traceparent' as traceparent from pgboss.job where data->>'messageId' = $1",
      [messageId]
    )
    expect(job.rows[0]?.traceparent).toBe(
      `00-${TRACE_ID}-${submittedSpan?.spanContext().spanId}-01`
    )

    const pgBossLog = parsedLogs.find((entry) => entry.event === "pgboss.error")
    expect(pgBossLog?.trace_id).toMatch(/^[0-9a-f]{32}$/)
    expect(pgBossLog?.span_id).toMatch(/^[0-9a-f]{16}$/)
    expect(logs.lines.join("\n")).not.toContain("sensitive-boss-detail-123")

    const traceLogs = parsedLogs.filter((entry) => entry.trace_id === TRACE_ID)
    expect(traceLogs.length).toBeGreaterThan(0)
    expect(logs.lines.join("\n")).not.toMatch(
      new RegExp(`${person.name}|${person.email}|${person.message}|${IP}|remoteAddress`)
    )
    expect(logs.lines.join("\n")).not.toContain(user.cookie)

    expect(spans.length).toBeGreaterThan(0)
    const spanJson = JSON.stringify(
      spans.map((span) => ({ attributes: span.attributes, resource: span.resource.attributes }))
    )
    expect(spanJson).not.toMatch(
      new RegExp(
        `${person.name}|${person.email}|${person.message}|${IP}|client\\.address|network\\.peer\\.address`
      )
    )
    expect(
      spans.every((span) => span.resource.attributes["service.version"] === manifestVersion)
    ).toBe(true)

    const metrics = metricExporter
      .getMetrics()
      .flatMap((resourceMetrics) => resourceMetrics.scopeMetrics)
      .flatMap((scopeMetrics) => scopeMetrics.metrics)
    const httpMetric = metrics.find(
      (metric) => metric.descriptor.name === "http.server.request.duration"
    )
    expect(httpMetric).toBeDefined()
    const points = httpMetric?.dataPoints ?? []
    const adminPoints = points.filter(
      (point) =>
        point.attributes["http.route"] === "/v1/admin/contact-messages/{id}/erasure" &&
        point.attributes["http.response.status_code"] === 404
    )
    expect(adminPoints).toHaveLength(1)
    const metricJson = JSON.stringify(points.map((point) => point.attributes))
    expect(metricJson).not.toContain(IP)
    for (const id of ids) expect(metricJson).not.toContain(id)
    expect(metricJson).not.toContain(messageId)
    expect(points.every((point) => point.attributes["http.request.method"] !== "PROPFIND")).toBe(
      true
    )
    expect(points.some((point) => point.attributes["http.request.method"] === "OTHER")).toBe(true)
  })
})

describe("trace sampling and client context (TRACE_SAMPLE_RATIO, D-044)", () => {
  const spanExporter = new InMemorySpanExporter()
  const logExporter = new InMemoryLogRecordExporter()
  const harness = setupTestApp(
    { traceSampleRatio: 0.5, serviceCommitSha: "0123456789abcdef0123456789abcdef01234567" },
    { spanExporter, logExporter }
  )

  afterEach(() => vi.restoreAllMocks())

  it.each([
    [0.6, "00"],
    [0.4, "01"],
  ])("hands the decision to the job and always exports the log (%d)", async (value, flags) => {
    spanExporter.reset()
    logExporter.reset()
    vi.spyOn(Math, "random").mockReturnValue(value)
    const response = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: {
        "idempotency-key": randomUUID(),
        traceparent: TRACEPARENT,
        tracestate: "vendor=zelda",
        baggage: `user=zelda,address=${IP}`,
      },
      payload: person,
    })
    expect(response.statusCode).toBe(202)

    const { rows } = await harness.database.pool.query<{ data: { traceparent: string } }>(
      "select data from pgboss.job where data->>'messageId' = $1",
      [response.json<{ id: string }>().id]
    )
    expect(rows[0]?.data.traceparent).toMatch(new RegExp(`^00-${TRACE_ID}-[0-9a-f]{16}-${flags}$`))
    await harness.context.telemetry.forceFlush()
    const spans = spanExporter.getFinishedSpans()
    expect(spans).toHaveLength(flags === "01" ? 1 : 0)
    const [log] = logExporter.getFinishedLogRecords()
    expect(log).toMatchObject({
      eventName: "http.request",
      attributes: { http_route: "/v1/contact-messages", status_code: 202 },
      spanContext: { traceId: TRACE_ID },
    })
    expect(log?.resource.attributes["vcs.revision"]).toBe(harness.context.config.serviceCommitSha)
    const exported = JSON.stringify([
      rows[0],
      log?.attributes,
      spans.map(({ name, attributes, events, links }) => [name, attributes, events, links]),
    ])
    expect(exported).not.toMatch(new RegExp(`zelda|${IP}`, "i"))
  })
})

describe("OTLP collector failure (CA25)", () => {
  const harness = setupTestApp({
    serviceVersion: manifestVersion,
    otelEndpoint: "http://127.0.0.1:1",
  })

  it("accepts the submission without waiting for the collector and stores the job", async () => {
    const started = performance.now()
    const response = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": randomUUID() },
      payload: person,
    })
    const elapsed = performance.now() - started

    expect(response.statusCode).toBe(202)
    expect(elapsed).toBeLessThan(2_000)
    const job = await harness.database.pool.query(
      "select count(*)::int as total from pgboss.job where data->>'messageId' = $1",
      [response.json<{ id: string }>().id]
    )
    expect(job.rows).toEqual([{ total: 1 }])
    const flushStarted = performance.now()
    await harness.context.telemetry.forceFlush()
    expect(performance.now() - flushStarted).toBeLessThan(1_500)
  })
})
