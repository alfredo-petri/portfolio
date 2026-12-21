import type { FastifyInstance } from "fastify"
import { z } from "zod"

import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  listContactMessages,
  type ListCursor,
} from "@portfolio/contact"
import { createContactReadUnitOfWork } from "@portfolio/db"

import { resolveActor } from "../auth/routes.ts"
import type { ApiContext } from "../context.ts"
import { sendError } from "../http/errors.ts"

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

const querySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  cursor: z.string().optional(),
})

export const registerContactAdminRoutes = (app: FastifyInstance, context: ApiContext): void => {
  const list = listContactMessages({
    unitOfWork: createContactReadUnitOfWork(context.db, context.clock),
    clock: context.clock,
  })

  app.get("/v1/admin/contact-messages", async (request, reply) => {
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
}
