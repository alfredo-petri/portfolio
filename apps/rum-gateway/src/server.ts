import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { createServer as createNetServer, type Server, type Socket } from "node:net"

import { telemetryEnvironment } from "@portfolio/runtime-config"
import {
  createTelemetry,
  normalizeMethod,
  SpanKind,
  SpanStatusCode,
  type Telemetry,
  type TelemetryConfig,
} from "@portfolio/telemetry"

import type { GatewayConfig } from "./config.ts"
import { MAX_BODY_BYTES, validateRumPayload, type OtlpPayload } from "./rum/contract.ts"

export type GatewayLimits = {
  maxBodyBytes: number
  maxHeaderBytes: number
  maxHeaders: number
  headersTimeoutMs: number
  bodyTimeoutMs: number
  forwardTimeoutMs: number
  maxInFlight: number
  maxConnections: number
  rejectTimeoutMs: number
}

export const LIMITS: GatewayLimits = {
  maxBodyBytes: MAX_BODY_BYTES,
  maxHeaderBytes: 16 * 1024,
  maxHeaders: 64,
  headersTimeoutMs: 5_000,
  bodyTimeoutMs: 5_000,
  forwardTimeoutMs: 1_000,
  maxInFlight: 64,
  maxConnections: 128,
  rejectTimeoutMs: 250,
}

export type GatewayServerOptions = {
  config: GatewayConfig
  limits?: Partial<GatewayLimits>
  random?: () => number
  now?: () => number
  telemetryOptions?: Partial<TelemetryConfig>
  isReady?: () => boolean
}

export type Gateway = {
  server: Server
  telemetry: Telemetry
  drain: () => void
  close: () => Promise<void>
  connections: () => number
}

const STATUS_TEXT: Readonly<Record<number, string>> = {
  200: "OK",
  400: "Bad Request",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  413: "Payload Too Large",
  415: "Unsupported Media Type",
  503: "Service Unavailable",
}

const ERROR_CODES: Readonly<Record<number, string>> = {
  400: "invalid_request",
  403: "origin_not_allowed",
  404: "not_found",
  405: "method_not_allowed",
  413: "payload_too_large",
  415: "unsupported_media_type",
  503: "unavailable",
}

const ROUTE = "/rum/v1/traces"
const CRLF = Buffer.from("\r\n")
const HEADER_END = Buffer.from("\r\n\r\n")
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const HEADER_VALUE = /^[\t\x20-\x7e]*$/
const PATH = /^\/[\x21-\x7e]*$/
const DISCARDED_HEADERS = new Set([
  "authorization",
  "cookie",
  "forwarded",
  "proxy-authorization",
  "referer",
  "user-agent",
  "x-api-key",
  "x-forwarded-for",
  "x-real-ip",
])
const isDiscardedHeader = (name: string): boolean =>
  DISCARDED_HEADERS.has(name) || name.startsWith("x-forwarded-")

const errorBody = (status: number): string =>
  JSON.stringify({ error: { code: ERROR_CODES[status] ?? "invalid_request" } })

const responseBytes = (
  status: number,
  body: string,
  extraHeaders: Readonly<Record<string, string>> = {}
): Buffer => {
  const payload = Buffer.from(body)
  const lines = [
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Error"}`,
    "Content-Type: application/json",
    `Content-Length: ${payload.byteLength}`,
    "Cache-Control: no-store",
    "Connection: close",
    ...Object.entries(extraHeaders).map(([name, value]) => `${name}: ${value}`),
  ]
  return Buffer.concat([Buffer.from(`${lines.join("\r\n")}\r\n\r\n`), payload])
}

type Head = {
  method: string
  target: string
  path: string
  hasQuery: boolean
  headers: Map<string, string>
}

type BodyMode = { kind: "none" } | { kind: "length"; length: number } | { kind: "chunked" }

class RequestFailure extends Error {
  readonly status: number
  constructor(status = 400) {
    super("invalid request")
    this.status = status
  }
}

function fail(status = 400): never {
  throw new RequestFailure(status)
}

const isAsciiLine = (value: string): boolean => HEADER_VALUE.test(value)

const parseHead = (raw: string, maxHeaders: number): Head => {
  const lines = raw.split("\r\n")
  const requestLine = lines[0]
  if (requestLine === undefined) fail()
  const parts = requestLine.split(" ")
  if (parts.length !== 3) fail()
  const [method, target, version] = parts as [string, string, string]
  if (!TOKEN.test(method)) fail()
  if (!PATH.test(target) || target.length > 2_048) fail()
  if (version !== "HTTP/1.1") fail()
  const headers = new Map<string, string>()
  const headerLines = lines.slice(1)
  if (headerLines.length > maxHeaders) fail()
  for (const line of headerLines) {
    if (line.length === 0) fail()
    const colon = line.indexOf(":")
    if (colon <= 0) fail()
    const name = line.slice(0, colon)
    if (!TOKEN.test(name)) fail()
    const key = name.toLowerCase()
    if (isDiscardedHeader(key)) continue
    const rawValue = line.slice(colon + 1)
    if (!isAsciiLine(rawValue)) fail()
    const value = rawValue.trim()
    if (headers.has(key)) fail()
    headers.set(key, value)
  }
  if (!headers.has("host") || headers.get("host") === "") fail()
  if (headers.has("expect") || headers.has("upgrade")) fail()
  const query = target.indexOf("?")
  const path = query === -1 ? target : target.slice(0, query)
  return { method, target, path, hasQuery: query !== -1, headers }
}

const parseFraming = (headers: Map<string, string>): BodyMode => {
  const chunked = headers.get("transfer-encoding")
  const length = headers.get("content-length")
  if (chunked !== undefined && length !== undefined) fail()
  if (chunked !== undefined) {
    if (chunked.toLowerCase() !== "chunked") fail()
    return { kind: "chunked" }
  }
  if (length !== undefined) {
    if (!/^(0|[1-9]\d*)$/.test(length)) fail()
    return { kind: "length", length: Number(length) }
  }
  return { kind: "none" }
}

const isJsonContentType = (value: string | undefined): boolean => {
  if (value === undefined) return false
  const type = value.split(";")[0]?.trim().toLowerCase()
  return type === "application/json"
}

const routeOf = (head: Head | undefined): string => {
  if (!head) return "unmatched"
  if (head.path === "/health/live" || head.path === "/health/ready") {
    return head.hasQuery ? "unmatched" : head.path
  }
  if (head.path === ROUTE) return ROUTE
  return "unmatched"
}

const postOtlp = (endpoint: string, payload: OtlpPayload, signal: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    let url: URL
    try {
      url = new URL(`${endpoint}/v1/traces`)
    } catch {
      finish(false)
      return
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      finish(false)
      return
    }
    const body = Buffer.from(JSON.stringify(payload))
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: "POST",
        agent: false,
        signal,
        headers: {
          "content-type": "application/json",
          "content-length": String(body.byteLength),
          connection: "close",
        },
      },
      (response) => {
        const status = response.statusCode ?? 0
        response.on("error", () => {})
        response.destroy()
        finish(status >= 200 && status < 300)
      }
    )
    request.on("error", () => finish(false))
    request.end(body)
  })

export const createGatewayServer = ({
  config,
  limits: limitOverrides = {},
  random = Math.random,
  now = Date.now,
  telemetryOptions = {},
  isReady = () => true,
}: GatewayServerOptions): Gateway => {
  const limits: GatewayLimits = { ...LIMITS, ...limitOverrides }
  const telemetry = createTelemetry({
    ...telemetryOptions,
    serviceName: "portfolio-rum-gateway",
    serviceVersion: config.serviceVersion,
    serviceCommitSha: config.serviceCommitSha,
    environment: telemetryEnvironment(config),
    sampleRatio: config.traceSampleRatio,
    ...(config.otelEndpoint ? { otlpEndpoint: config.otelEndpoint } : {}),
  })

  const connections = new Set<{
    destroy: () => void
    keepOnDrain: () => boolean
  }>()
  const rejectedSockets = new Set<Socket>()
  let inFlight = 0

  const rejectConnection = (socket: Socket) => {
    const startedAt = performance.now()
    socket.setNoDelay(true)
    socket.on("error", () => {})
    socket.on("data", () => {})
    rejectedSockets.add(socket)
    const timer = setTimeout(() => {
      socket.destroy()
    }, limits.rejectTimeoutMs)
    socket.once("close", () => {
      clearTimeout(timer)
      rejectedSockets.delete(socket)
    })
    telemetry.recordHttpRequest({
      method: "OTHER",
      route: "unmatched",
      statusCode: 503,
      durationMs: Math.max(0, performance.now() - startedAt),
    })
    socket.end(responseBytes(503, errorBody(503)))
  }

  const handleConnection = (socket: Socket) => {
    if (connections.size >= limits.maxConnections) {
      rejectConnection(socket)
      return
    }
    socket.setNoDelay(true)
    const startedAt = performance.now()
    let buffer: Buffer = Buffer.alloc(0)
    let bodyParts: Buffer[] = []
    let chunkBuffer: Buffer = Buffer.alloc(0)
    let chunkState: "size" | "data" | "dataCRLF" | "final" = "size"
    let chunkRemaining = 0
    let chunkTotal = 0
    let phase: "headers" | "length" | "chunked" | "processing" | "done" = "headers"
    let expectedLength = 0
    let received = 0
    let requestInfo: { method: string; route: string } | undefined
    let responded = false
    let closed = false
    let headersTimer: NodeJS.Timeout | undefined
    let bodyTimer: NodeJS.Timeout | undefined
    let closeTimer: NodeJS.Timeout | undefined
    let forwardController: AbortController | undefined

    const clearTimers = () => {
      if (headersTimer) {
        clearTimeout(headersTimer)
        headersTimer = undefined
      }
      if (bodyTimer) {
        clearTimeout(bodyTimer)
        bodyTimer = undefined
      }
      if (closeTimer) {
        clearTimeout(closeTimer)
        closeTimer = undefined
      }
    }

    const cleanup = () => {
      if (closed) return
      closed = true
      clearTimers()
      forwardController?.abort()
      connections.delete(connection)
      buffer = Buffer.alloc(0)
      bodyParts = []
      chunkBuffer = Buffer.alloc(0)
    }

    const destroy = () => {
      cleanup()
      socket.destroy()
    }

    const recordRequest = (status: number) => {
      const method = requestInfo?.method ?? "OTHER"
      const route = requestInfo?.route ?? "unmatched"
      const durationMs = Math.max(0, performance.now() - startedAt)
      const startedWallMs = performance.timeOrigin + startedAt
      const span = telemetry.tracer.startSpan(`HTTP ${method}`, {
        kind: SpanKind.SERVER,
        startTime: new Date(startedWallMs),
        attributes: {
          "http.request.method": method,
          "http.route": route,
        },
      })
      span.setAttribute("http.response.status_code", status)
      if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR })
      const spanContext = span.spanContext()
      telemetry.logger.child({ trace_id: spanContext.traceId, span_id: spanContext.spanId }).info(
        {
          event: "http.request",
          http_method: method,
          http_route: route,
          status_code: status,
          duration_ms: Math.round(durationMs),
        },
        "request completed"
      )
      span.end(new Date(startedWallMs + durationMs))
      telemetry.recordHttpRequest({ method, route, statusCode: status, durationMs })
    }

    const sendResponse = (
      status: number,
      body: string = errorBody(status),
      extraHeaders: Readonly<Record<string, string>> = {}
    ) => {
      if (responded) return
      if (socket.destroyed) {
        cleanup()
        return
      }
      responded = true
      phase = "done"
      clearTimers()
      recordRequest(status)
      const bytes = responseBytes(status, body, extraHeaders)
      socket.removeListener("data", onData)
      // Discard anything the peer still sends after the final response, but never keep the
      // descriptor or its buffers alive for long.
      const discard = () => {}
      socket.on("data", discard)
      closeTimer = setTimeout(() => {
        socket.destroy()
      }, 250)
      socket.end(bytes)
    }

    const sendStatus = (status: number, extraHeaders: Readonly<Record<string, string>> = {}) => {
      sendResponse(status, errorBody(status), extraHeaders)
    }

    const forward = async (payload: OtlpPayload): Promise<boolean> => {
      if (!config.otelEndpoint) return false
      inFlight++
      const controller = new AbortController()
      forwardController = controller
      const onClose = () => controller.abort()
      socket.once("close", onClose)
      const timer = setTimeout(() => controller.abort(), limits.forwardTimeoutMs)
      try {
        return await postOtlp(config.otelEndpoint, payload, controller.signal)
      } catch {
        return false
      } finally {
        clearTimeout(timer)
        socket.off("close", onClose)
        if (forwardController === controller) forwardController = undefined
        inFlight--
      }
    }

    const processBody = (body: Buffer) => {
      phase = "processing"
      buffer = Buffer.alloc(0)
      bodyParts = []
      chunkBuffer = Buffer.alloc(0)
      let result
      try {
        result = validateRumPayload(body, {
          deploymentEnvironment: telemetryEnvironment(config),
          acceptedVersionPairs: config.acceptedVersionPairs,
          nowMs: now(),
        })
      } catch {
        sendStatus(400)
        return
      }
      if (result.replaced) telemetry.recordRumDeploymentEnvironmentReplaced()
      if (!result.ok) {
        sendStatus(result.reason === "too_many_spans" ? 413 : 400)
        return
      }
      if (socket.destroyed) return
      if (config.rumSampleRatio < 1 && random() >= config.rumSampleRatio) {
        sendResponse(200, "{}")
        return
      }
      if (inFlight >= limits.maxInFlight) {
        sendStatus(503)
        return
      }
      void forward(result.payload).then((forwarded) => {
        if (forwarded) sendResponse(200, "{}")
        else sendStatus(503)
      })
    }

    const finishChunked = () => {
      if (bodyTimer) {
        clearTimeout(bodyTimer)
        bodyTimer = undefined
      }
      const body = Buffer.concat(bodyParts, chunkTotal)
      processBody(body)
    }

    const consumeChunked = () => {
      for (;;) {
        if (chunkState === "size") {
          const index = chunkBuffer.indexOf(CRLF)
          if (index === -1) {
            if (chunkBuffer.length > 16) fail()
            return
          }
          const line = chunkBuffer.subarray(0, index).toString("latin1")
          if (!/^[0-9a-fA-F]{1,8}$/.test(line)) fail()
          const size = Number.parseInt(line, 16)
          chunkBuffer = chunkBuffer.subarray(index + 2)
          if (size === 0) {
            chunkState = "final"
            continue
          }
          if (chunkTotal + size > limits.maxBodyBytes) fail(413)
          chunkRemaining = size
          chunkState = "data"
          continue
        }
        if (chunkState === "data") {
          if (chunkBuffer.length === 0) return
          const take = Math.min(chunkRemaining, chunkBuffer.length)
          bodyParts.push(Buffer.from(chunkBuffer.subarray(0, take)))
          chunkBuffer = chunkBuffer.subarray(take)
          chunkRemaining -= take
          chunkTotal += take
          if (chunkRemaining === 0) chunkState = "dataCRLF"
          continue
        }
        if (chunkState === "dataCRLF") {
          if (chunkBuffer.length < 2) return
          if (chunkBuffer[0] !== 0x0d || chunkBuffer[1] !== 0x0a) fail()
          chunkBuffer = chunkBuffer.subarray(2)
          chunkState = "size"
          continue
        }
        if (chunkBuffer.length < 2) return
        if (chunkBuffer[0] !== 0x0d || chunkBuffer[1] !== 0x0a) fail()
        chunkBuffer = chunkBuffer.subarray(2)
        if (chunkBuffer.length > 0) fail()
        finishChunked()
        return
      }
    }

    const onData = (chunk: Buffer) => {
      if (responded || closed) return
      try {
        if (phase === "processing") {
          forwardController?.abort()
          sendStatus(400)
          return
        }
        if (phase === "headers") {
          buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
          const headerEnd = buffer.indexOf(HEADER_END)
          if (headerEnd === -1) {
            if (buffer.length > limits.maxHeaderBytes) fail()
            for (let index = 0; index < buffer.length; index++) {
              const byte = buffer[index]!
              if (byte === 0x0a && (index === 0 || buffer[index - 1] !== 0x0d)) fail()
              if (byte === 0x0d && index + 1 < buffer.length && buffer[index + 1] !== 0x0a) fail()
            }
            return
          }
          if (headerEnd > limits.maxHeaderBytes) fail()
          const headBuffer = buffer.subarray(0, headerEnd)
          for (let index = 0; index < headBuffer.length; index++) {
            const byte = headBuffer[index]!
            if (byte === 0x0a && (index === 0 || headBuffer[index - 1] !== 0x0d)) fail()
            if (byte === 0x0d && index + 1 < headBuffer.length && headBuffer[index + 1] !== 0x0a)
              fail()
          }
          const remaining = buffer.subarray(headerEnd + 4)
          buffer = Buffer.alloc(0)
          const head = parseHead(headBuffer.toString("latin1"), limits.maxHeaders)
          if (headersTimer) {
            clearTimeout(headersTimer)
            headersTimer = undefined
          }
          requestInfo = { method: normalizeMethod(head.method), route: routeOf(head) }
          const framing = parseFraming(head.headers)

          if (head.path === "/health/live" || head.path === "/health/ready") {
            if (head.method !== "GET" || head.hasQuery) {
              sendStatus(404)
              return
            }
            if (
              framing.kind === "chunked" ||
              (framing.kind === "length" && framing.length > 0) ||
              remaining.length > 0
            ) {
              sendStatus(400)
              return
            }
            const ok = head.path === "/health/live" || isReady()
            sendResponse(
              ok ? 200 : 503,
              JSON.stringify({ status: ok ? "ok" : "unavailable", version: config.serviceVersion })
            )
            return
          }
          if (head.path !== ROUTE) {
            sendStatus(404)
            return
          }
          if (head.method !== "POST") {
            sendStatus(405, { Allow: "POST" })
            return
          }
          if (head.hasQuery) {
            sendStatus(400)
            return
          }
          if (!isJsonContentType(head.headers.get("content-type"))) {
            sendStatus(415)
            return
          }
          const origin = head.headers.get("origin")
          if (origin !== undefined && !config.webOrigins.includes(origin)) {
            sendStatus(403)
            return
          }
          if (framing.kind === "length") {
            if (framing.length > limits.maxBodyBytes) {
              sendStatus(413)
              return
            }
            expectedLength = framing.length
            if (expectedLength === 0) {
              if (remaining.length > 0) {
                sendStatus(400)
                return
              }
              processBody(Buffer.alloc(0))
              return
            }
            bodyTimer = setTimeout(() => sendStatus(400), limits.bodyTimeoutMs)
            if (remaining.length > expectedLength) {
              sendStatus(400)
              return
            }
            if (remaining.length === expectedLength) {
              if (bodyTimer) {
                clearTimeout(bodyTimer)
                bodyTimer = undefined
              }
              phase = "processing"
              processBody(remaining)
              return
            }
            phase = "length"
            received = remaining.length
            if (received > 0) bodyParts.push(Buffer.from(remaining))
            return
          }
          if (framing.kind === "chunked") {
            bodyTimer = setTimeout(() => sendStatus(400), limits.bodyTimeoutMs)
            phase = "chunked"
            chunkBuffer = Buffer.from(remaining)
            consumeChunked()
            return
          }
          if (remaining.length > 0) {
            sendStatus(400)
            return
          }
          processBody(Buffer.alloc(0))
          return
        }
        if (phase === "length") {
          if (received + chunk.length > expectedLength) {
            sendStatus(400)
            return
          }
          received += chunk.length
          bodyParts.push(Buffer.from(chunk))
          if (received === expectedLength) {
            if (bodyTimer) {
              clearTimeout(bodyTimer)
              bodyTimer = undefined
            }
            const body = Buffer.concat(bodyParts, expectedLength)
            processBody(body)
          }
          return
        }
        if (phase === "chunked") {
          chunkBuffer = chunkBuffer.length === 0 ? chunk : Buffer.concat([chunkBuffer, chunk])
          consumeChunked()
        }
      } catch (error) {
        if (error instanceof RequestFailure) {
          sendStatus(error.status)
        } else {
          sendStatus(400)
        }
      }
    }

    const connection = {
      destroy,
      keepOnDrain: () =>
        !responded && (phase === "length" || phase === "chunked" || phase === "processing"),
    }
    connections.add(connection)

    socket.on("data", onData)
    socket.on("error", () => {})
    socket.on("close", cleanup)
    headersTimer = setTimeout(() => sendStatus(400), limits.headersTimeoutMs)
  }

  const server = createNetServer(handleConnection)
  server.on("error", () => {})

  let closedPromise: Promise<void> | undefined

  const drain = () => {
    for (const connection of connections) {
      if (!connection.keepOnDrain()) connection.destroy()
    }
    for (const socket of rejectedSockets) socket.destroy()
  }

  const close = (): Promise<void> => {
    if (closedPromise) return closedPromise
    closedPromise = (async () => {
      for (const connection of connections) connection.destroy()
      for (const socket of rejectedSockets) socket.destroy()
      if (server.listening) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
        })
      }
      await telemetry.shutdown()
    })()
    return closedPromise
  }

  return {
    server,
    telemetry,
    drain,
    close,
    connections: () => connections.size,
  }
}
