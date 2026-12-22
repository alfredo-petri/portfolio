import { isIP } from "node:net"

import {
  context,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Attributes,
  type AttributeValue,
  type Span,
} from "@opentelemetry/api"
import type { ExportResult } from "@opentelemetry/core"
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { resourceFromAttributes } from "@opentelemetry/resources"
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricReader,
  type PushMetricExporter,
} from "@opentelemetry/sdk-metrics"
import {
  TracerProvider,
  BatchSpanProcessor,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
} from "@opentelemetry/sdk-trace"
import pino, { type DestinationStream, type Logger } from "pino"

export { SpanKind, SpanStatusCode } from "@opentelemetry/api"
export type { Span } from "@opentelemetry/api"
export type { DestinationStream, Logger }

export type TelemetryConfig = {
  serviceName: string
  serviceVersion: string
  environment: string
  otlpEndpoint?: string
  logLevel?: string
  logDestination?: DestinationStream
  // Test seams: custom exporters/reader instead of the OTLP ones.
  spanExporter?: SpanExporter
  metricExporter?: PushMetricExporter
  metricReader?: MetricReader
}

export type Telemetry = {
  logger: Logger
  exporting: { traces: boolean; metrics: boolean }
  tracer: ReturnType<TracerProvider["getTracer"]>
  recordHttpRequest: (input: {
    method: string
    route: string
    statusCode: number
    durationMs: number
  }) => void
  recordJob: (input: {
    queue: string
    outcome: string
    durationMs: number
    retryCount?: number
    definitive?: boolean
    hasDeadLetter?: boolean
  }) => void
  runWithSpan: <T>(span: Span, fn: () => T) => T
  recordQueueDepth: (depths: readonly { queue: string; state: string; value: number }[]) => void
  forceFlush: () => Promise<void>
  shutdown: () => Promise<void>
}

const IPV4 = /(?:\d{1,3}\.){3}\d{1,3}/
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])

export const normalizeMethod = (method: string): string => {
  const upper = method.toUpperCase()
  return METHODS.has(upper) ? upper : "OTHER"
}

const containsIp = (value: string): boolean =>
  IPV4.test(value) ||
  isIP(value.replace(/^\[|\]$/g, "")) !== 0 ||
  value.split(/[\s,;\[\]()]+/).some((token) => token.length > 0 && isIP(token) !== 0)
const BLOCKED_KEYS = new Set([
  "client.address",
  "client.port",
  "network.peer.address",
  "network.peer.port",
  "network.local.address",
  "network.local.port",
  "server.address",
  "server.port",
  "http.client_ip",
  "http.url",
  "url.full",
  "url.path",
  "remoteAddress",
  "remotePort",
])

// Removes addresses, raw URLs and anything that looks like an IP before export (RNF2).
export const scrubAttributes = (attributes: Attributes): Attributes => {
  const clean: Attributes = {}
  for (const [key, value] of Object.entries(attributes)) {
    if (BLOCKED_KEYS.has(key)) continue
    const values = Array.isArray(value) ? value : [value]
    if (values.some((entry) => typeof entry === "string" && containsIp(entry))) continue
    clean[key] = value as AttributeValue
  }
  return clean
}

class RedactingSpanExporter implements SpanExporter {
  private readonly inner: SpanExporter
  constructor(inner: SpanExporter) {
    this.inner = inner
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    const clean = spans.map((span) =>
      Object.assign(Object.create(Object.getPrototypeOf(span)) as ReadableSpan, span, {
        attributes: scrubAttributes(span.attributes),
      })
    )
    this.inner.export(clean, resultCallback)
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown()
  }
}

export const parseTraceparent = (
  value: string | undefined | null
): { traceId: string; spanId: string } | null => {
  if (!value) return null
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(value.trim())
  if (!match || match[1] === "0".repeat(32) || match[2] === "0".repeat(16)) return null
  return { traceId: match[1]!, spanId: match[2]! }
}

export const formatTraceparent = (span: Span): string => {
  const spanContext = span.spanContext()
  return `00-${spanContext.traceId}-${spanContext.spanId}-01`
}

const parentContext = (traceparent: string | null | undefined) => {
  const parsed = parseTraceparent(traceparent)
  if (!parsed) return context.active()
  return trace.setSpanContext(context.active(), {
    traceId: parsed.traceId,
    spanId: parsed.spanId,
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  })
}

// Starts a span, optionally parented to a job's traceparent, and runs fn inside it.
export const runSpan = async <T>(
  telemetry: Telemetry,
  options: {
    name: string
    kind?: SpanKind
    traceparent?: string | null
    attributes?: Attributes
  },
  fn: (span: Span) => Promise<T>
): Promise<T> => {
  const span = telemetry.tracer.startSpan(
    options.name,
    {
      kind: options.kind ?? SpanKind.INTERNAL,
      attributes: scrubAttributes(options.attributes ?? {}),
    },
    parentContext(options.traceparent)
  )
  return context.with(trace.setSpan(parentContext(options.traceparent), span), async () => {
    try {
      return await fn(span)
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR })
      throw error
    } finally {
      span.end()
    }
  })
}

export const startServerSpan = (
  telemetry: Telemetry,
  method: string,
  route: string,
  traceparentHeader: string | undefined
) =>
  telemetry.tracer.startSpan(
    `HTTP ${normalizeMethod(method)}`,
    {
      kind: SpanKind.SERVER,
      attributes: scrubAttributes({
        "http.request.method": normalizeMethod(method),
        "http.route": route,
      }),
    },
    parentContext(traceparentHeader)
  )

export const createTelemetry = (config: TelemetryConfig): Telemetry => {
  const resource = resourceFromAttributes({
    "service.name": config.serviceName,
    "service.version": config.serviceVersion,
    "deployment.environment": config.environment,
  })

  const traceExporter =
    config.spanExporter ??
    (config.otlpEndpoint
      ? new OTLPTraceExporter({
          url: `${config.otlpEndpoint}/v1/traces`,
          timeoutMillis: 200,
        })
      : undefined)
  const tracerProvider = new TracerProvider({
    resource,
    spanProcessors: traceExporter
      ? [
          config.spanExporter
            ? new SimpleSpanProcessor({ exporter: new RedactingSpanExporter(traceExporter) })
            : new BatchSpanProcessor({
                exporter: new RedactingSpanExporter(traceExporter),
                exportTimeoutMillis: 200,
                scheduledDelayMillis: 1_000,
                maxExportBatchSize: 64,
              }),
        ]
      : [],
  })

  const metricReader =
    config.metricReader ??
    (config.metricExporter || config.otlpEndpoint
      ? new PeriodicExportingMetricReader({
          exporter:
            config.metricExporter ??
            new OTLPMetricExporter({
              url: `${config.otlpEndpoint}/v1/metrics`,
              timeoutMillis: 200,
            }),
          exportIntervalMillis: 60_000,
          exportTimeoutMillis: 200,
        })
      : undefined)
  const meterProvider = new MeterProvider({ resource, readers: metricReader ? [metricReader] : [] })
  const meter = meterProvider.getMeter("portfolio")
  const httpDuration = meter.createHistogram("http.server.request.duration", {
    unit: "ms",
    description: "HTTP request duration",
  })
  const jobDuration = meter.createHistogram("portfolio.job.duration", {
    unit: "ms",
    description: "Worker job duration",
  })
  const jobFailures = meter.createCounter("portfolio.job.failures", {
    description: "Job execution failures",
  })
  const jobRetries = meter.createCounter("portfolio.job.retries", {
    description: "Job failures that will be retried",
  })
  const jobDefinitive = meter.createCounter("portfolio.job.definitive_failures", {
    description: "Definitive job failures",
  })
  const jobDeadLetter = meter.createCounter("portfolio.job.dead_letter", {
    description: "Definitive failures in queues with a dead letter queue",
  })
  const depths = new Map<string, { queue: string; state: string; value: number }>()
  const depthGauge = meter.createObservableGauge("portfolio.queue.depth", {
    description: "Jobs per queue and state",
  })
  depthGauge.addCallback((result) => {
    for (const entry of depths.values()) {
      result.observe(entry.value, {
        "messaging.destination.name": entry.queue,
        "queue.state": entry.state,
      })
    }
  })

  const logger = pino(
    {
      level: config.logLevel ?? "info",
      base: {
        "service.name": config.serviceName,
        "service.version": config.serviceVersion,
        "deployment.environment": config.environment,
      },
      redact: {
        paths: [
          "authorization",
          "cookie",
          "headers.authorization",
          "headers.cookie",
          "req.headers.authorization",
          "req.headers.cookie",
          "res.headers['set-cookie']",
        ],
        censor: "[redacted]",
      },
      mixin: () => {
        const span = trace.getActiveSpan()
        if (!span) return {}
        const spanContext = span.spanContext()
        return { trace_id: spanContext.traceId, span_id: spanContext.spanId }
      },
    },
    config.logDestination
  )

  return {
    logger,
    exporting: {
      traces: Boolean(traceExporter),
      metrics: Boolean(config.metricExporter || config.metricReader || config.otlpEndpoint),
    },
    tracer: tracerProvider.getTracer("portfolio"),
    recordHttpRequest: ({ method, route, statusCode, durationMs }) => {
      httpDuration.record(durationMs, {
        "http.request.method": normalizeMethod(method),
        "http.route": route,
        "http.response.status_code": statusCode,
      })
    },
    recordJob: ({ queue, outcome, durationMs, definitive, hasDeadLetter }) => {
      jobDuration.record(durationMs, { "messaging.destination.name": queue, outcome })
      if (outcome === "error") {
        jobFailures.add(1, { "messaging.destination.name": queue })
        if (definitive) {
          jobDefinitive.add(1, { "messaging.destination.name": queue })
          if (hasDeadLetter) jobDeadLetter.add(1, { "messaging.destination.name": queue })
        } else jobRetries.add(1, { "messaging.destination.name": queue })
      }
    },
    runWithSpan: (span, fn) => context.with(trace.setSpan(context.active(), span), fn),
    recordQueueDepth: (entries) => {
      for (const entry of entries) {
        depths.set(`${entry.queue}:${entry.state}`, entry)
      }
    },
    forceFlush: async () => {
      await Promise.allSettled([tracerProvider.forceFlush(), meterProvider.forceFlush()])
    },
    shutdown: async () => {
      await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()])
    },
  }
}

// Converts Fastify's ":id" template into the "{id}" form used by the spec (CA26).
export const normalizeRoute = (route: string): string => route.replace(/:([A-Za-z0-9_]+)/g, "{$1}")

// Logs a background event with its own short span so trace_id/span_id are present but no
// error message or request data reaches the log (RNF2, RNF3). Callers pass only an allowlisted
// safe error code; the raw error object is never serialized.
export const logBackgroundError = (
  telemetry: Telemetry,
  event: string,
  error: unknown,
  message: string,
  errorCode?: string
): void => {
  const errorName = error instanceof Error ? error.name : "unknown"
  const attributes: Attributes = { "error.type": errorName }
  if (errorCode) attributes["error.code"] = errorCode
  const span = telemetry.tracer.startSpan(event, { attributes })
  span.setStatus({ code: SpanStatusCode.ERROR })
  const spanContext = span.spanContext()
  const payload: Record<string, unknown> = { event, error_name: errorName }
  if (errorCode) payload.error_code = errorCode
  telemetry.logger
    .child({ trace_id: spanContext.traceId, span_id: spanContext.spanId })
    .error(payload, message)
  span.end()
}
