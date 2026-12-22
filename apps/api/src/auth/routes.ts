import { fromNodeHeaders } from "better-auth/node"
import type { FastifyInstance, FastifyRequest } from "fastify"

import type { Actor } from "@portfolio/shared-kernel"

import { getRequestTrace } from "../http/trace.ts"
import { runWithAuthTrace } from "./logger.ts"

import type { Auth } from "./auth.ts"

export const registerAuthRoutes = (app: FastifyInstance, auth: Auth): void => {
  app.route({
    method: ["GET", "POST"],
    url: "/auth/*",
    handler: async (request, reply) => {
      const url = new URL(request.url, auth.options.baseURL)
      const authRequest = new Request(url, {
        method: request.method,
        headers: fromNodeHeaders(request.headers),
        ...(request.body ? { body: JSON.stringify(request.body) } : {}),
      })
      const trace = getRequestTrace(request)
      const response = trace
        ? await runWithAuthTrace(
            {
              trace_id: trace.span.spanContext().traceId,
              span_id: trace.span.spanContext().spanId,
            },
            () => auth.handler(authRequest)
          )
        : await auth.handler(authRequest)
      reply.status(response.status)
      response.headers.forEach((value, key) => {
        if (key !== "set-cookie") reply.header(key, value)
      })
      const cookies = response.headers.getSetCookie()
      if (cookies.length > 0) reply.header("set-cookie", cookies)
      return reply.send(response.body ? await response.text() : null)
    },
  })
}

// Resolves the session on every request; a revoked session stops authenticating immediately.
export const resolveActor = async (auth: Auth, request: FastifyRequest): Promise<Actor> => {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) })
  return session ? { type: "user", userId: session.user.id } : { type: "anonymous" }
}
