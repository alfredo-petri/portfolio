import type { FastifyError, FastifyInstance, FastifyReply } from "fastify"

import { safeErrorCode } from "@portfolio/db"

import { getRequestTrace } from "./trace.ts"

export type ErrorField = { path: string; code: string }

export const sendError = (
  reply: FastifyReply,
  statusCode: number,
  code: string,
  fields?: ErrorField[]
): FastifyReply => reply.status(statusCode).send({ error: fields ? { code, fields } : { code } })

// A dependency that must decide before the request goes on could not. `event` and `reason` are fixed
// identifiers: they are logged as is.
export class UnavailableError extends Error {
  readonly event: string
  readonly reason: string

  constructor(event: string, reason: string, options?: ErrorOptions) {
    super(reason, options)
    this.event = event
    this.reason = reason
  }
}

// Maps framework errors to the stable error envelope without echoing request content.
export const registerErrorHandling = (app: FastifyInstance): void => {
  app.setErrorHandler((error: FastifyError | UnavailableError, request, reply) => {
    if (error instanceof UnavailableError) {
      const errorCode = safeErrorCode(error.cause)
      getRequestTrace(request)?.logger.error(
        {
          event: error.event,
          reason: error.reason,
          ...(errorCode ? { error_code: errorCode } : {}),
        },
        "request refused"
      )
      return sendError(reply, 503, "unavailable")
    }
    if (error.statusCode === 429) return sendError(reply, 429, "rate_limited")
    if (error.statusCode === 413) return sendError(reply, 413, "payload_too_large")
    if (error.statusCode === 415) return sendError(reply, 415, "unsupported_media_type")
    if (error.statusCode === 400 && error.code?.startsWith("FST_ERR_CTP_")) {
      return sendError(reply, 400, "validation_failed", [{ path: "", code: "invalid_json" }])
    }
    if (error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500) {
      return sendError(reply, error.statusCode, "bad_request")
    }
    return sendError(reply, 500, "internal_error")
  })

  app.setNotFoundHandler((_request, reply) => sendError(reply, 404, "not_found"))
}
