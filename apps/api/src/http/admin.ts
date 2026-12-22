import type { FastifyInstance } from "fastify"

import { sendError } from "./errors.ts"

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

// Guards are attached to the plugin scope that registers administrative routes, so every
// matching route, including equivalent URL spellings, gets them and public routes do not (RNF8, RNF9).
export const registerAdminScope = (
  app: FastifyInstance,
  allowedOrigins: readonly string[],
  registerRoutes: (scope: FastifyInstance) => void
): void => {
  void app.register(
    async (admin) => {
      admin.setNotFoundHandler((_request, reply) => {
        reply.header("cache-control", "no-store")
        return sendError(reply, 404, "not_found")
      })
      admin.addHook("onRequest", async (request, reply) => {
        reply.header("cache-control", "no-store")
        if (SAFE_METHODS.has(request.method)) return
        const origin = request.headers.origin
        if (typeof origin !== "string" || !allowedOrigins.includes(origin)) {
          return sendError(reply, 403, "origin_not_allowed")
        }
      })

      admin.addHook("onSend", async (_request, reply, payload) => {
        reply.header("cache-control", "no-store")
        return payload
      })

      registerRoutes(admin)
    },
    { prefix: "/v1/admin" }
  )
}
