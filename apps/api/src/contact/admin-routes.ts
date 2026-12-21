import type { FastifyInstance } from "fastify"
import { z } from "zod"

import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  listContactMessages,
  readContactOperation,
  requestContactMessageErasure,
  type ListCursor,
} from "@portfolio/contact"
import { createContactErasureUnitOfWork, createContactReadUnitOfWork } from "@portfolio/db"
import { createRequestHasher, isUuid } from "@portfolio/shared-kernel"

import { resolveActor } from "../auth/routes.ts"
import type { ApiContext } from "../context.ts"
import { sendError } from "../http/errors.ts"
import { requestTraceparent } from "../http/trace.ts"

const cursorSchema = z.object({ r: z.iso.datetime(), i: z.uuid() })

const encodeCursor = (cursor: ListCursor): string =>
  Buffer.from(JSON.stringify({ r: cursor.receivedAt.toISOString(), i: cursor.id })).toString(
    "base64url"
  )

const decodeCursor = (value: string): ListCursor | null => {
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8"))
    )
    return parsed.success ? { receivedAt: new Date(parsed.data.r), id: parsed.data.i } : null
  } catch {
    return null
  }
}

const erasureBodySchema = z.strictObject({ confirm: z.literal(true) })
const idParamsSchema = z.object({ id: z.uuid() })

const querySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  cursor: z.string().optional(),
})

export const registerContactAdminRoutes = (app: FastifyInstance, context: ApiContext): void => {
  const list = listContactMessages({
    unitOfWork: createContactReadUnitOfWork(context.db, context.clock),
    clock: context.clock,
  })

  app.get("/contact-messages", async (request, reply) => {
    const actor = await resolveActor(context.auth, request)
    if (actor.type === "anonymous") return sendError(reply, 401, "unauthenticated")

    const query = querySchema.safeParse(request.query)
    const after = query.success && query.data.cursor ? decodeCursor(query.data.cursor) : null
    if (!query.success || (query.data.cursor && !after)) {
      return sendError(reply, 400, "validation_failed", [{ path: "query", code: "invalid_query" }])
    }

    const result = await list({
      organizationId: context.config.organizationId,
      actor,
      limit: query.data.limit,
      after,
      traceId: null,
    })
    if (result.kind === "denied") return sendError(reply, 403, "forbidden")
    return reply.send({
      items: result.items.map((item) => ({ ...item, receivedAt: item.receivedAt.toISOString() })),
      nextCursor: result.next ? encodeCursor(result.next) : null,
    })
  })

  const requestErasure = requestContactMessageErasure({
    unitOfWork: createContactErasureUnitOfWork(
      context.db,
      context.boss,
      context.clock,
      context.unitOfWork
    ),
    clock: context.clock,
    hasher: createRequestHasher(context.config.operationHashSecret),
  })
  const readOperation = readContactOperation({
    unitOfWork: createContactReadUnitOfWork(context.db, context.clock),
    clock: context.clock,
  })

  app.post("/contact-messages/:id/erasure", async (request, reply) => {
    const actor = await resolveActor(context.auth, request)
    if (actor.type === "anonymous") return sendError(reply, 401, "unauthenticated")

    const idempotencyKey = request.headers["idempotency-key"]
    if (typeof idempotencyKey !== "string" || !isUuid(idempotencyKey)) {
      return sendError(reply, 400, "validation_failed", [
        { path: "Idempotency-Key", code: "invalid_header" },
      ])
    }
    const params = idParamsSchema.safeParse(request.params)
    if (!params.success) return sendError(reply, 404, "not_found")

    const body = erasureBodySchema.safeParse(request.body)
    if (!body.success) {
      const fields = body.error.issues.map((issue) => ({
        path: issue.path.join("."),
        code: issue.code,
      }))
      const onlyConfirm = fields.every((field) => field.path === "confirm")
      if (onlyConfirm) return sendError(reply, 400, "confirmation_required")
      return sendError(reply, 400, "validation_failed", fields)
    }

    let result: Awaited<ReturnType<typeof requestErasure>>
    try {
      result = await requestErasure({
        organizationId: context.config.organizationId,
        actor,
        idempotencyKey,
        messageId: params.data.id,
        input: body.data,
        traceparent: requestTraceparent(request) ?? null,
      })
    } catch {
      return sendError(reply, 503, "unavailable")
    }

    switch (result.kind) {
      case "not-found":
        return sendError(reply, 404, "not_found")
      case "denied":
        return sendError(reply, 403, "forbidden")
      case "conflict":
        return sendError(reply, 409, "idempotency_conflict")
      case "accepted":
        if (result.replayed) reply.header("idempotent-replayed", "true")
        return reply.status(result.statusCode).send(result.body)
    }
  })

  app.get("/operations/:id", async (request, reply) => {
    const actor = await resolveActor(context.auth, request)
    if (actor.type === "anonymous") return sendError(reply, 401, "unauthenticated")

    const params = idParamsSchema.safeParse(request.params)
    if (!params.success) return sendError(reply, 404, "not_found")

    const result = await readOperation({
      organizationId: context.config.organizationId,
      actor,
      operationId: params.data.id,
    })
    if (result.kind === "not-found") return sendError(reply, 404, "not_found")
    if (result.kind === "denied") return sendError(reply, 403, "forbidden")
    const { operation } = result
    return reply.send({
      id: operation.id,
      action: operation.action,
      status: operation.status,
      completedAt: operation.completedAt ? operation.completedAt.toISOString() : null,
    })
  })
}
