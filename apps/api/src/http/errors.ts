import type { FastifyError, FastifyInstance, FastifyReply } from "fastify"

export type ErrorField = { path: string; code: string }

export const sendError = (
  reply: FastifyReply,
  statusCode: number,
  code: string,
  fields?: ErrorField[]
): FastifyReply => reply.status(statusCode).send({ error: fields ? { code, fields } : { code } })

// Maps framework errors to the stable error envelope without echoing request content.
export const registerErrorHandling = (app: FastifyInstance): void => {
  app.setErrorHandler((error: FastifyError, _request, reply) => {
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
