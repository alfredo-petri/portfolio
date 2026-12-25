import { randomBytes } from "node:crypto"

import {
  context,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Attributes,
  type Span,
  type SpanContext,
} from "@opentelemetry/api"
import { ExportResultCode, type ExportResult } from "@opentelemetry/core"
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http"
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { resourceFromAttributes } from "@opentelemetry/resources"
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  SimpleLogRecordProcessor,
  type LogRecordExporter,
} from "@opentelemetry/sdk-logs"
import {
  AggregationTemporality,
  InstrumentType,
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricReader,
  type PushMetricExporter,
} from "@opentelemetry/sdk-metrics"
import {
  TracerProvider,
  BatchSpanProcessor,
  ParentBasedSampler,
  SamplingDecision,
  SimpleSpanProcessor,
  type ReadableSpan,
  type Sampler,
  type SpanExporter,
} from "@opentelemetry/sdk-trace"
import pino, { type DestinationStream, type Logger } from "pino"

import { exportLogs } from "./logs.ts"
import { exportedAttributes, exportedName, normalizeMethod, scrubAttributes } from "./redaction.ts"

export { SpanKind, SpanStatusCode } from "@opentelemetry/api"
export type { Span } from "@opentelemetry/api"
export type { DestinationStream, Logger }
export { normalizeMethod, scrubAttributes }

export type TelemetryConfig = {
  serviceName: string
  serviceVersion: string
  serviceCommitSha?: string
  environment: string
  otlpEndpoint?: string
  // Share of the traces exported, from 0 to 1. Defaults to all.
  sampleRatio?: number
  logLevel?: string
  logDestination?: DestinationStream
  // Test seams: custom exporters/reader instead of the OTLP ones.
  spanExporter?: SpanExporter
  logExporter?: LogRecordExporter
  metricExporter?: PushMetricExporter
  metricReader?: MetricReader
}

// Limit of a flush, including the last one: it fits what the shortest SHUTDOWN_TIMEOUT_MS of the
// worker, 12.5 s, leaves after the 10 s of the queue and the 2 s of the pool.
export const FLUSH_TIMEOUT_MS = 400

const EXPORT_TIMEOUT_MS = 200

// A full queue drops the newest entries. It leaves in 4 batches, below the 30 simultaneous exports
// that the OTLP exporters accept.
const BATCH = {
  maxQueueSize: 2_048,
  maxExportBatchSize: 512,
  scheduledDelayMillis: 1_000,
  exportTimeoutMillis: EXPORT_TIMEOUT_MS,
}

export type Telemetry = {
  logger: Logger
  exporting: { traces: boolean; metrics: boolean; logs: boolean }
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
  recordDiscardedJob: (input: {
    queue: string
    definitive: boolean
    hasDeadLetter: boolean
  }) => void
  runWithSpan: <T>(span: Span, fn: () => T) => T
  recordQueueDepth: (depths: readonly { queue: string; state: string; value: number }[]) => void
  // Age of the oldest job ready to run, in seconds; 0 when the queue has none. It replaces the
  // previous measurement, so a queue left out, or an empty list, is no longer exported.
  recordQueueDelay: (delays: readonly { queue: string; seconds: number }[]) => void
  recordExhaustedPending: (count: number) => void
  recordRumDeploymentEnvironmentReplaced: () => void
  forceFlush: () => Promise<void>
  shutdown: () => Promise<void>
}

// Without the trace state, which other systems fill freely.
const exportedContext = (spanContext: SpanContext): SpanContext => ({
  traceId: spanContext.traceId,
  spanId: spanContext.spanId,
  traceFlags: spanContext.traceFlags,
  ...(spanContext.isRemote === undefined ? {} : { isRemote: spanContext.isRemote }),
})

const exportedSpan = (span: ReadableSpan): ReadableSpan => {
  const spanContext = exportedContext(span.spanContext())
  return Object.assign(Object.create(Object.getPrototypeOf(span)) as ReadableSpan, span, {
    name: exportedName(span.name),
    spanContext: () => spanContext,
    status: { code: span.status.code },
    attributes: exportedAttributes(span.attributes),
    events: span.events.map((event) => ({
      ...event,
      name: exportedName(event.name),
      attributes: exportedAttributes(event.attributes ?? {}),
    })),
    links: span.links.map((link) => ({
      ...link,
      context: exportedContext(link.context),
      attributes: exportedAttributes(link.attributes ?? {}),
    })),
  })
}

class RedactingSpanExporter implements SpanExporter {
  private readonly inner: SpanExporter
  constructor(inner: SpanExporter) {
    this.inner = inner
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.inner.export(spans.map(exportedSpan), resultCallback)
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown()
  }
}

export const parseTraceparent = (
  value: string | undefined | null
): { traceId: string; spanId: string; sampled: boolean } | null => {
  if (!value) return null
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(value.trim())
  if (!match || match[1] === "0".repeat(32) || match[2] === "0".repeat(16)) return null
  return {
    traceId: match[1]!,
    spanId: match[2]!,
    sampled: (parseInt(match[3]!, 16) & TraceFlags.SAMPLED) !== 0,
  }
}

export const formatTraceparent = (span: Span): string => {
  const spanContext = span.spanContext()
  const flags = String(spanContext.traceFlags & TraceFlags.SAMPLED).padStart(2, "0")
  return `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`
}

const parentContext = (traceparent: string | null | undefined) => {
  const parsed = parseTraceparent(traceparent)
  if (!parsed) return context.active()
  return trace.setSpanContext(context.active(), {
    traceId: parsed.traceId,
    spanId: parsed.spanId,
    traceFlags: parsed.sampled ? TraceFlags.SAMPLED : TraceFlags.NONE,
    isRemote: true,
  })
}

// Jobs and inner spans follow the decision already taken for their trace. A request always gets a new
// one, which depends on neither its flag nor its trace ID: both come from an anonymous client.
const createSampler = (ratio: number): Sampler => {
  const byRatio: Sampler = {
    shouldSample: () => ({
      decision:
        Math.random() < ratio ? SamplingDecision.RECORD_AND_SAMPLED : SamplingDecision.NOT_RECORD,
    }),
    toString: () => `Ratio{${ratio}}`,
  }
  const byParent = new ParentBasedSampler({ root: byRatio })
  return {
    shouldSample: (parent, traceId, name, kind, attributes, links) =>
      (kind === SpanKind.SERVER ? byRatio : byParent).shouldSample(
        parent,
        traceId,
        name,
        kind,
        attributes,
        links
      ),
    toString: () => `Portfolio{${ratio}}`,
  }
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
      attributes: options.attributes ?? {},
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
      attributes: {
        "http.request.method": normalizeMethod(method),
        "http.route": route,
      },
    },
    parentContext(traceparentHeader)
  )

type Exporter<T> = { export: (items: T, done: (result: ExportResult) => void) => void }

// Reports the first failure of a series. The cause stays out: it can carry the collector address.
const reportFailures = <T, E extends Exporter<T>>(
  exporter: E & Exporter<T>,
  onFailure: () => void
): E => {
  const send = exporter.export.bind(exporter)
  let failing = false
  exporter.export = (items, done) =>
    send(items, (result) => {
      const failed = result.code !== ExportResultCode.SUCCESS
      if (failed && !failing) onFailure()
      failing = failed
      done(result)
    })
  return exporter
}

// With the cumulative temporality the SDK repeats the last value of a gauge that is no longer observed,
// as if it had just been measured. Counters and histograms keep theirs.
const forgetUnobservedGauges = (exporter: PushMetricExporter): PushMetricExporter => {
  const select = exporter.selectAggregationTemporality?.bind(exporter)
  exporter.selectAggregationTemporality = (instrument) =>
    instrument === InstrumentType.OBSERVABLE_GAUGE
      ? AggregationTemporality.DELTA
      : (select?.(instrument) ?? AggregationTemporality.CUMULATIVE)
  return exporter
}

// The exporters only time out an idle connection: a collector that answers slowly could hold them
// without a limit.
const settleWithin = async (timeoutMs: number, work: Promise<unknown>[]): Promise<void> => {
  const { promise: expired, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, timeoutMs)
  await Promise.race([Promise.allSettled(work), expired])
  clearTimeout(timer)
}

export const createTelemetry = (config: TelemetryConfig): Telemetry => {
  const resource = resourceFromAttributes({
    "service.name": config.serviceName,
    "service.version": config.serviceVersion,
    ...(config.serviceCommitSha ? { "vcs.revision": config.serviceCommitSha } : {}),
    // Keeps apart the counters of two slots, and of a process and its restart.
    "service.instance.id": randomBytes(16).toString("hex"),
    "deployment.environment": config.environment,
  })

  const logExportFailure = (signal: string) =>
    logger.warn({ event: "telemetry.export-failed", signal }, "telemetry was not exported")

  const traceExporter =
    config.spanExporter ??
    (config.otlpEndpoint
      ? reportFailures(
          new OTLPTraceExporter({
            url: `${config.otlpEndpoint}/v1/traces`,
            timeoutMillis: EXPORT_TIMEOUT_MS,
          }),
          () => logExportFailure("traces")
        )
      : undefined)
  const tracerProvider = new TracerProvider({
    resource,
    sampler: createSampler(config.sampleRatio ?? 1),
    spanProcessors: traceExporter
      ? [
          config.spanExporter
            ? new SimpleSpanProcessor({ exporter: new RedactingSpanExporter(traceExporter) })
            : new BatchSpanProcessor({
                exporter: new RedactingSpanExporter(traceExporter),
                ...BATCH,
              }),
        ]
      : [],
  })

  const logExporter =
    config.logExporter ??
    (config.otlpEndpoint
      ? reportFailures(
          new OTLPLogExporter({
            url: `${config.otlpEndpoint}/v1/logs`,
            timeoutMillis: EXPORT_TIMEOUT_MS,
          }),
          () => logExportFailure("logs")
        )
      : undefined)
  const loggerProvider = new LoggerProvider({
    resource,
    processors: logExporter
      ? [
          config.logExporter
            ? new SimpleLogRecordProcessor({ exporter: logExporter })
            : new BatchLogRecordProcessor({
                exporter: logExporter,
                ...BATCH,
              }),
        ]
      : [],
  })

  const metricReader =
    config.metricReader ??
    (config.metricExporter || config.otlpEndpoint
      ? new PeriodicExportingMetricReader({
          exporter: forgetUnobservedGauges(
            config.metricExporter ??
              reportFailures(
                new OTLPMetricExporter({
                  url: `${config.otlpEndpoint}/v1/metrics`,
                  timeoutMillis: EXPORT_TIMEOUT_MS,
                }),
                () => logExportFailure("metrics")
              )
          ),
          exportIntervalMillis: 60_000,
          exportTimeoutMillis: EXPORT_TIMEOUT_MS,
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
    description: "Job failures, including jobs discarded before they ran",
  })
  const jobDiscarded = meter.createCounter("portfolio.job.discarded", {
    description: "Jobs discarded while waiting for a slot, without running",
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
  const countFailure: Telemetry["recordDiscardedJob"] = ({ queue, definitive, hasDeadLetter }) => {
    const byQueue = exportedAttributes({ "messaging.destination.name": queue })
    jobFailures.add(1, byQueue)
    if (!definitive) jobRetries.add(1, byQueue)
    else {
      jobDefinitive.add(1, byQueue)
      if (hasDeadLetter) jobDeadLetter.add(1, byQueue)
    }
  }
  const depths = new Map<string, { queue: string; state: string; value: number }>()
  const depthGauge = meter.createObservableGauge("portfolio.queue.depth", {
    description: "Jobs per queue and state",
  })
  depthGauge.addCallback((result) => {
    for (const entry of depths.values()) {
      result.observe(
        entry.value,
        exportedAttributes({
          "messaging.destination.name": entry.queue,
          "queue.state": entry.state,
        })
      )
    }
  })
  let delays: readonly { queue: string; seconds: number }[] = []
  const delayGauge = meter.createObservableGauge("portfolio.queue.ready_oldest", {
    unit: "s",
    description: "Age of the oldest job ready to run per queue",
  })
  delayGauge.addCallback((result) => {
    for (const { queue, seconds } of delays) {
      result.observe(seconds, exportedAttributes({ "messaging.destination.name": queue }))
    }
  })
  let exhaustedPending: number | undefined
  const exhaustedGauge = meter.createObservableGauge("portfolio.erasure.exhausted_pending", {
    description: "Pending erasure operations that used up their attempts",
  })
  exhaustedGauge.addCallback((result) => {
    if (exhaustedPending !== undefined) result.observe(exhaustedPending)
  })
  const rumEnvironmentReplaced = meter.createCounter(
    "portfolio.rum.deployment_environment_replaced",
    {
      description: "RUM payloads whose reserved deployment.environment attribute was replaced",
    }
  )

  const localLogs = config.logDestination ?? pino.destination(1)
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
    logExporter ? exportLogs(localLogs, loggerProvider.getLogger("portfolio")) : localLogs
  )

  return {
    logger,
    exporting: {
      traces: Boolean(traceExporter),
      metrics: Boolean(config.metricExporter || config.metricReader || config.otlpEndpoint),
      logs: Boolean(logExporter),
    },
    tracer: tracerProvider.getTracer("portfolio"),
    recordHttpRequest: ({ method, route, statusCode, durationMs }) => {
      httpDuration.record(
        durationMs,
        exportedAttributes({
          "http.request.method": normalizeMethod(method),
          "http.route": route,
          "http.response.status_code": statusCode,
        })
      )
    },
    recordJob: ({ queue, outcome, durationMs, definitive = false, hasDeadLetter = false }) => {
      jobDuration.record(
        durationMs,
        exportedAttributes({ "messaging.destination.name": queue, outcome })
      )
      if (outcome === "error") countFailure({ queue, definitive, hasDeadLetter })
    },
    recordDiscardedJob: (job) => {
      jobDiscarded.add(1, exportedAttributes({ "messaging.destination.name": job.queue }))
      countFailure(job)
    },
    runWithSpan: (span, fn) => context.with(trace.setSpan(context.active(), span), fn),
    recordQueueDepth: (entries) => {
      for (const entry of entries) {
        depths.set(`${entry.queue}:${entry.state}`, entry)
      }
    },
    recordQueueDelay: (entries) => {
      delays = entries
    },
    recordExhaustedPending: (count) => {
      exhaustedPending = count
    },
    recordRumDeploymentEnvironmentReplaced: () => {
      rumEnvironmentReplaced.add(1)
    },
    forceFlush: async () => {
      await settleWithin(FLUSH_TIMEOUT_MS, [
        tracerProvider.forceFlush(),
        meterProvider.forceFlush(),
        loggerProvider.forceFlush(),
      ])
    },
    shutdown: async () => {
      await settleWithin(FLUSH_TIMEOUT_MS, [
        tracerProvider.shutdown(),
        meterProvider.shutdown(),
        loggerProvider.shutdown(),
      ])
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
