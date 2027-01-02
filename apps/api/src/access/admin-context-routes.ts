import { fromNodeHeaders } from "better-auth/node"
import type { FastifyInstance } from "fastify"
import { z } from "zod"

import { readAdminContext } from "@portfolio/access"

import { runWithAuthTrace } from "../auth/logger.ts"
import type { ApiContext } from "../context.ts"
import { UnavailableError, sendError } from "../http/errors.ts"
import { getRequestTrace, requestTraceId } from "../http/trace.ts"
import {
  UNAVAILABLE_EVENT,
  createAdminContextStore,
  type AdminContextStore,
} from "./admin-context-store.ts"

const querySchema = z.strictObject({})

const unavailable =
  (reason: string) =>
  (cause: unknown): never => {
    if (cause instanceof UnavailableError) throw cause
    throw new UnavailableError(UNAVAILABLE_EVENT, reason, { cause })
  }

export const registerAdminContextRoutes = (
  app: FastifyInstance,
  context: ApiContext,
  store: AdminContextStore = createAdminContextStore(context)
): void => {
  const read = readAdminContext({
    // Joins the transaction that `store.run` opened for the request.
    unitOfWork: { run: (work) => work(store.ports) },
    clock: context.clock,
  })

  app.get("/context", async (request, reply) => {
    // Unlike `resolveActor`, neither the cookie cache nor a renewal: this GET writes no session.
    const readSession = () =>
      store.auth.api.getSession({
        headers: fromNodeHeaders(request.headers),
        query: { disableCookieCache: true, disableRefresh: true },
      })
    const span = getRequestTrace(request)?.span.spanContext()

    const outcome = await store
      .run(async () => {
        const session = await (
          span
            ? runWithAuthTrace({ trace_id: span.traceId, span_id: span.spanId }, readSession)
            : readSession()
        ).catch(unavailable("session_read_failed"))
        if (!session) return { kind: "unauthenticated" as const }
        if (!querySchema.safeParse(request.query).success) return { kind: "invalid" as const }

        const result = await read({
          organizationId: context.config.organizationId,
          actor: { type: "user", userId: session.user.id },
          traceId: requestTraceId(request),
        })
        if (result.kind === "denied") return result
        return { ...result, expiresAt: session.session.expiresAt }
      })
      .catch(unavailable("transaction_failed"))

    switch (outcome.kind) {
      case "unauthenticated":
        return sendError(reply, 401, "unauthenticated")
      case "invalid":
        return sendError(reply, 400, "validation_failed", [
          { path: "query", code: "invalid_query" },
        ])
      case "denied":
        return sendError(reply, 403, "forbidden")
      case "found":
        return reply.send({
          capabilities: outcome.capabilities,
          expiresAt: outcome.expiresAt.toISOString(),
        })
    }
  })
}
