import type { FastifyRequest } from "fastify"

import type { Logger, Span } from "@portfolio/telemetry"
import { formatTraceparent, parseTraceparent } from "@portfolio/telemetry"

type RequestTrace = {
  span: Span
  logger: Logger
  startedAt: number
  method: string
  route: string
}

const traces = new WeakMap<FastifyRequest, RequestTrace>()

export const setRequestTrace = (request: FastifyRequest, trace: RequestTrace): void => {
  traces.set(request, trace)
}

export const getRequestTrace = (request: FastifyRequest): RequestTrace | undefined =>
  traces.get(request)

export const requestTraceparent = (request: FastifyRequest): string | undefined => {
  const trace = traces.get(request)
  return trace ? formatTraceparent(trace.span) : undefined
}

// Null only when the request has no valid trace context.
export const requestTraceId = (request: FastifyRequest): string | null =>
  parseTraceparent(requestTraceparent(request))?.traceId ?? null
