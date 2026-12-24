import { connect, type Socket } from "node:net"
import { mkdtempSync, rmSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics"

import type { GatewayConfig, VersionPair } from "../config.ts"
import { serveGateway, type RunningGateway, type ServeGatewayOptions } from "../process.ts"

export const VERSION = "1.2.3"
export const COMMIT = "a".repeat(40)
export const ORIGIN = "https://alfredopetri.dev.br"

export const makeConfig = (
  socket: string,
  collectorUrl: string | undefined,
  overrides: Partial<GatewayConfig> = {}
): GatewayConfig => ({
  serviceVersion: VERSION,
  serviceCommitSha: COMMIT,
  runtimeEnv: "production",
  deploymentEnvironment: "production",
  listen: { kind: "socket", path: socket },
  webOrigins: [ORIGIN],
  ...(collectorUrl ? { otelEndpoint: collectorUrl } : {}),
  traceSampleRatio: 1,
  rumSampleRatio: 1,
  shutdownTimeoutMs: 4_000,
  acceptedVersionPairs: [{ serviceVersion: VERSION, vcsRevision: COMMIT }],
  ...overrides,
})

export type TestGatewayOptions = {
  overrides?: Partial<GatewayConfig>
  serve?: Partial<ServeGatewayOptions>
}

export const startTestGateway = async ({
  collectorUrl,
  overrides = {},
  serve = {},
}: {
  collectorUrl?: string
  overrides?: Partial<GatewayConfig>
  serve?: Partial<ServeGatewayOptions>
} = {}) => {
  const directory = mkdtempSync(join(tmpdir(), "rum-gateway-"))
  const socket = join(directory, "a.sock")
  const config = makeConfig(socket, collectorUrl, overrides)
  const lines: string[] = []
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
  const telemetryOptions = {
    logLevel: "info",
    logDestination: { write: (line: string) => void lines.push(line) },
    metricExporter,
    ...(serve.telemetryOptions ?? {}),
  }
  const gateway = await serveGateway({
    config,
    installSignals: false,
    ...serve,
    telemetryOptions,
  })
  const close = async () => {
    await gateway.close()
    rmSync(directory, { recursive: true, force: true })
  }
  return {
    gateway,
    socket,
    directory,
    config,
    lines,
    metricExporter,
    close,
  }
}

export type HttpResponse = {
  status: number
  headers: Record<string, string | string[] | undefined>
  rawHeaders: string[]
  text: string
  body: Buffer
}

export const request = (
  socketPath: string,
  {
    method = "POST",
    path = "/rum/v1/traces",
    headers = {},
    body,
  }: {
    method?: string
    path?: string
    headers?: Record<string, string>
    body?: string | Buffer
  } = {}
): Promise<HttpResponse> =>
  new Promise((resolve, reject) => {
    let gotResponse = false
    const payload =
      body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body)
    const requestHeaders: Record<string, string> = {
      host: "localhost",
      ...headers,
      ...(payload !== undefined ? { "content-length": String(payload.byteLength) } : {}),
    }
    const req = httpRequest(
      { socketPath, path, method, headers: requestHeaders, agent: false },
      (res) => {
        gotResponse = true
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => {
          const bytes = Buffer.concat(chunks)
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            text: bytes.toString("utf8"),
            body: bytes,
          })
        })
        res.on("error", reject)
      }
    )
    req.on("error", (error) => {
      if (!gotResponse) reject(error)
    })
    if (payload !== undefined) req.end(payload)
    else req.end()
  })

export const validSpan = (
  name: "web_vitals" | "js_error" = "web_vitals",
  options: {
    route?: string
    vitalName?: string
    vitalValue?: number
    rating?: string
    errorType?: string
    fingerprint?: string
    traceId?: string
    spanId?: string
    startTimeUnixNano?: string
    endTimeUnixNano?: string
    extraAttributes?: { key: string; value: Record<string, unknown> }[]
  } = {}
): Record<string, unknown> => {
  const traceId = options.traceId ?? "c".repeat(32)
  const spanId = options.spanId ?? (name === "web_vitals" ? "d".repeat(16) : "e".repeat(16))
  const nowNs = BigInt(Date.now()) * 1_000_000n
  const startTimeUnixNano = options.startTimeUnixNano ?? (nowNs - 100_000_000n).toString()
  const endTimeUnixNano = options.endTimeUnixNano ?? nowNs.toString()
  const attributes: { key: string; value: Record<string, unknown> }[] =
    name === "web_vitals"
      ? [
          { key: "page.route", value: { stringValue: options.route ?? "home_en" } },
          { key: "web_vital.name", value: { stringValue: options.vitalName ?? "LCP" } },
          { key: "web_vital.value", value: { doubleValue: options.vitalValue ?? 1234.5 } },
          { key: "web_vital.rating", value: { stringValue: options.rating ?? "good" } },
        ]
      : [
          { key: "page.route", value: { stringValue: options.route ?? "home_en" } },
          { key: "error.type", value: { stringValue: options.errorType ?? "error" } },
          {
            key: "error.fingerprint",
            value: { stringValue: options.fingerprint ?? "f".repeat(64) },
          },
        ]
  return {
    traceId,
    spanId,
    name,
    kind: 1,
    startTimeUnixNano,
    endTimeUnixNano,
    attributes: [...attributes, ...(options.extraAttributes ?? [])],
  }
}

export const validPayload = ({
  spans = [validSpan()],
  resourceAttributes = [],
  serviceName = "portfolio-web",
  version = VERSION,
  revision = COMMIT,
  instanceId = "b".repeat(32),
}: {
  spans?: unknown[]
  resourceAttributes?: unknown[]
  serviceName?: string
  version?: string
  revision?: string
  instanceId?: string
} = {}): Record<string, unknown> => ({
  resourceSpans: [
    {
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: serviceName } },
          { key: "service.version", value: { stringValue: version } },
          { key: "service.instance.id", value: { stringValue: instanceId } },
          { key: "vcs.revision", value: { stringValue: revision } },
          ...resourceAttributes,
        ],
      },
      scopeSpans: [
        {
          scope: { name: "portfolio.web.rum", version: "1" },
          spans,
        },
      ],
    },
  ],
})

export const rawExchange = (
  socketPath: string,
  input: string | Buffer | (string | Buffer)[],
  options: { chunkDelayMs?: number; timeoutMs?: number } = {}
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks = Array.isArray(input) ? input : [input]
    const socket: Socket = connect(socketPath)
    const received: Buffer[] = []
    let stopped = false
    const timeoutMs = options.timeoutMs ?? 2_000
    const timer = setTimeout(() => {
      socket.destroy()
      reject(
        new Error(
          `raw exchange timed out after ${timeoutMs} ms; received ${Buffer.concat(received).toString("latin1")}`
        )
      )
    }, timeoutMs)
    socket.on("data", (chunk: Buffer) => received.push(chunk))
    socket.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.on("close", () => {
      stopped = true
      clearTimeout(timer)
      resolve(Buffer.concat(received))
    })
    socket.on("connect", async () => {
      for (const [index, chunk] of chunks.entries()) {
        if (stopped || socket.destroyed) break
        if (index > 0 && options.chunkDelayMs) {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, options.chunkDelayMs))
        }
        if (stopped || socket.destroyed) break
        socket.write(chunk)
      }
    })
  })

export const parseRawStatus = (raw: Buffer | string): number => {
  const text = Buffer.isBuffer(raw) ? raw.toString("latin1") : raw
  const match = /^HTTP\/1\.1 (\d{3}) /.exec(text)
  if (!match) throw new Error(`no HTTP status in raw response: ${JSON.stringify(text)}`)
  return Number(match[1])
}

export const parseRawBody = (raw: Buffer | string): string => {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : raw
  const separator = text.indexOf("\r\n\r\n")
  return separator === -1 ? "" : text.slice(separator + 4)
}

export const constRandom = (value: number) => () => value

export const metricsOf = (exporter: InMemoryMetricExporter) =>
  exporter
    .getMetrics()
    .flatMap((resource) => resource.scopeMetrics)
    .flatMap((scope) => scope.metrics)

export type MetricPoint = {
  attributes?: Record<string, unknown>
  value?: number | { count?: number; sum?: number }
}

export const metricPointsOf = (exporter: InMemoryMetricExporter, name: string) =>
  metricsOf(exporter)
    .filter((metric) => metric.descriptor.name === name)
    .flatMap((metric) => metric.dataPoints as unknown as MetricPoint[])

export const metricTotals = (exporter: InMemoryMetricExporter): Record<string, number> => {
  const totals: Record<string, number> = {}
  for (const metric of metricsOf(exporter)) {
    let sum = 0
    const data = metric.dataPoints as unknown as { value?: number; asInt?: string }[]
    for (const point of data) {
      sum += typeof point.value === "number" ? point.value : Number(point.asInt ?? 0)
    }
    totals[metric.descriptor.name] = (totals[metric.descriptor.name] ?? 0) + sum
  }
  return totals
}

export const browserTracePayloads = (
  requests: { path: string; json: unknown }[]
): Record<string, unknown>[] =>
  requests
    .filter((request) => request.path === "/v1/traces")
    .map((request) => request.json)
    .filter((json): json is Record<string, unknown> => {
      if (typeof json !== "object" || json === null) return false
      const spans = (
        json as {
          resourceSpans?: {
            resource?: { attributes?: { key: string; value?: { stringValue?: string } }[] }
          }[]
        }
      ).resourceSpans
      return (
        spans?.some((span) =>
          span.resource?.attributes?.some(
            (attr) => attr.key === "service.name" && attr.value?.stringValue === "portfolio-web"
          )
        ) ?? false
      )
    })

export const waitFor = async (condition: () => boolean, timeoutMs = 2_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

export type ExtraPair = VersionPair
