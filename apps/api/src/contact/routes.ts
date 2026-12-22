import type { FastifyInstance } from "fastify"

import { submitContactMessage, SUBMIT_ROUTE } from "@portfolio/contact"
import { createContactUnitOfWork } from "@portfolio/db"
import { canonicalUuid, createRequestHasher, isUuid } from "@portfolio/shared-kernel"

import type { ApiContext } from "../context.ts"
import { sendError } from "../http/errors.ts"
import { requestTraceparent } from "../http/trace.ts"

export const registerContactRoutes = (app: FastifyInstance, context: ApiContext): void => {
  const submit = submitContactMessage({
    unitOfWork: createContactUnitOfWork(context.db, context.boss, context.unitOfWork),
    clock: context.clock,
    hasher: createRequestHasher(context.config.operationHashSecret),
  })

  const { max, windowMs } = context.config.contactRateLimit
  const options = { bodyLimit: 16 * 1024, config: { rateLimit: { max, timeWindow: windowMs } } }

  app.post(SUBMIT_ROUTE, options, async (request, reply) => {
    const idempotencyKey = request.headers["idempotency-key"]
    if (typeof idempotencyKey !== "string" || !isUuid(idempotencyKey)) {
      return sendError(reply, 400, "validation_failed", [
        { path: "Idempotency-Key", code: "invalid_header" },
      ])
    }
    const canonicalKey = canonicalUuid(idempotencyKey) ?? idempotencyKey

    let result: Awaited<ReturnType<typeof submit>>
    try {
      result = await submit({
        organizationId: context.config.organizationId,
        actor: { type: "anonymous" },
        idempotencyKey: canonicalKey,
        input: request.body,
        traceparent: requestTraceparent(request) ?? null,
      })
    } catch {
      return sendError(reply, 503, "unavailable")
    }

    switch (result.kind) {
      case "invalid":
        return sendError(reply, 400, "validation_failed", result.fields)
      case "conflict":
        return sendError(reply, 409, "idempotency_conflict")
      case "accepted":
        if (result.replayed) reply.header("idempotent-replayed", "true")
        return reply.status(result.response.statusCode).send(result.response.body)
    }
  })
}
