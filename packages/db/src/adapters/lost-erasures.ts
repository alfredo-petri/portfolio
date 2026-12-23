import { and, asc, eq, or, sql } from "drizzle-orm"

import type { LostErasures } from "@portfolio/contact"
import { QUEUES } from "@portfolio/shared-kernel"

import { PGBOSS_SCHEMA } from "../queues.ts"
import { operation } from "../schema/app.ts"
import type { Transaction } from "./unit-of-work.ts"

const job = sql`${sql.identifier(PGBOSS_SCHEMA)}.job`

const lost = and(
  eq(operation.action, "contact-message.erase"),
  eq(operation.status, "pending"),
  sql`not exists (
    select 1 from ${job} j
      where j.data->>'operationId' = ${operation.id}::text
        and j.data->>'organizationId' = ${operation.organizationId}::text
        and (j.name = ${QUEUES.contactEraseDead}
          or (j.name = ${QUEUES.contactErase} and j.state not in ('completed', 'cancelled'))))`
)

export const createLostErasures = (tx: Transaction): LostErasures => ({
  lock: async (limit) => {
    const locked = await tx
      .select({ organizationId: operation.organizationId, id: operation.id })
      .from(operation)
      .where(lost)
      .orderBy(asc(operation.createdAt))
      .limit(limit)
      .for("update", { skipLocked: true })
    if (locked.length === 0) return []
    // Another worker may have queued a job between the snapshot above and the lock. With the rows
    // locked, a new statement sees it.
    const rows = await tx
      .select({
        organizationId: operation.organizationId,
        operationId: operation.id,
        messageId: operation.resourceId,
        actorKey: operation.actorKey,
      })
      .from(operation)
      .where(
        and(
          lost,
          or(
            ...locked.map((row) =>
              and(eq(operation.organizationId, row.organizationId), eq(operation.id, row.id))
            )
          )
        )
      )
    return rows.flatMap(({ messageId, ...row }) => (messageId ? [{ ...row, messageId }] : []))
  },
})
