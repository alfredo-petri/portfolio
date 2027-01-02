import { createRequire } from "node:module"

import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server"
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics"
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace"
import { describe, expect, it, onTestFinished } from "vitest"
import { z } from "zod"

const SESSION_ID = "synthetic-mcp-session"

type GlobalApi = {
  trace: { setGlobalTracerProvider: (provider: TracerProvider) => boolean; disable: () => void }
  metrics: { setGlobalMeterProvider: (provider: MeterProvider) => boolean; disable: () => void }
}

// The API that the OpenTelemetry SDK of the product resolves; this package does not declare it.
const productRequire = createRequire(
  createRequire(import.meta.url).resolve("@opentelemetry/sdk-trace")
)
const { trace, metrics } = productRequire("@opentelemetry/api") as GlobalApi

// Global providers, which the application never registers, to catch whatever the MCP SDK records.
const recordGlobally = () => {
  const spans = new InMemorySpanExporter()
  const tracerProvider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
  })
  const measurements = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
  const meterProvider = new MeterProvider({
    readers: [
      new PeriodicExportingMetricReader({ exporter: measurements, exportIntervalMillis: 60_000 }),
    ],
  })
  onTestFinished(async () => {
    trace.disable()
    metrics.disable()
    await Promise.all([tracerProvider.shutdown(), meterProvider.shutdown()])
  })
  expect(trace.setGlobalTracerProvider(tracerProvider)).toBe(true)
  expect(metrics.setGlobalMeterProvider(meterProvider)).toBe(true)

  return async () => {
    await Promise.all([tracerProvider.forceFlush(), meterProvider.forceFlush()])
    return {
      spans: spans.getFinishedSpans(),
      metricNames: measurements
        .getMetrics()
        .flatMap(({ scopeMetrics }) => scopeMetrics)
        .flatMap((scope) => scope.metrics.map(({ descriptor }) => descriptor.name)),
    }
  }
}

const callTool = async (options: { openTelemetry?: boolean }): Promise<unknown> => {
  const server = new McpServer({ name: "telemetry-test", version: "1.0.0" }, options)
  server.registerTool("probe", { inputSchema: z.strictObject({}) }, async () => ({
    content: [{ type: "text", text: "answered" }],
  }))
  const client = new Client({ name: "telemetry-test", version: "1.0.0" }, options)
  onTestFinished(async () => {
    await client.close()
    await server.close()
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  serverTransport.sessionId = SESSION_ID
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  const { content } = await client.callTool({ name: "probe", arguments: {} })
  return content
}

describe("telemetry of the MCP SDK (T39)", () => {
  it("records no span or metric of a session by default", async () => {
    const recorded = recordGlobally()

    expect(await callTool({})).toEqual([{ type: "text", text: "answered" }])

    expect(await recorded()).toEqual({ spans: [], metricNames: [] })
  })

  // Without this control, the test above would also pass with providers that the SDK cannot see.
  it("would record the session through the single API line if it were turned on", async () => {
    const recorded = recordGlobally()

    expect(await callTool({ openTelemetry: true })).toEqual([{ type: "text", text: "answered" }])

    const { spans, metricNames } = await recorded()
    expect(spans.map(({ attributes }) => attributes["mcp.session.id"])).toContain(SESSION_ID)
    expect(metricNames).toContain("mcp.server.operation.duration")
    expect(metricNames).toContain("mcp.client.operation.duration")
  })
})
