import type { FastifyInstance } from "fastify"

import { sendError } from "./errors.ts"

export const ADMIN_PREFIX = "/v1/admin/"

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

// Administrative responses are never cached, and state changes require an allowed Origin (RNF8, RNF9).
export const registerAdminGuards = (
  app: FastifyInstance,
  allowedOrigins: readonly string[]
): void => {
  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith(ADMIN_PREFIX) || SAFE_METHODS.has(request.method)) return
    const origin = request.headers.origin
    if (typeof origin !== "string" || !allowedOrigins.includes(origin)) {
      reply.header("cache-control", "no-store")
      return sendError(reply, 403, "origin_not_allowed")
    }
  })

  app.addHook("onSend", async (request, reply, payload) => {
    if (request.url.startsWith(ADMIN_PREFIX)) reply.header("cache-control", "no-store")
    return payload
  })
}
