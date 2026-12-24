import { and, asc, eq, isNotNull, isNull, or, sql } from "drizzle-orm"

import type { StalledErasures } from "@portfolio/contact"
import { QUEUES } from "@portfolio/shared-kernel"

import { PGBOSS_SCHEMA } from "../queues.ts"
import { operation } from "../schema/app.ts"
import type { Transaction } from "./unit-of-work.ts"

// The columns are written by hand because Drizzle drops the table name from columns in a selection,
// and "id" would then be the id of the job.
const hasJob = (condition: ReturnType<typeof sql>) => sql<boolean>`exists (
  select 1 from ${sql.identifier(PGBOSS_SCHEMA)}.job j
    where j.data->>'operationId' = ${operation}.id::text
      and j.data->>'organizationId' = ${operation}.organization_id::text
      and (${condition}))`

const isLive = sql`j.name = ${QUEUES.contactErase} and j.state in ('created', 'retry', 'active')`

const isExhausted = sql`j.name = ${QUEUES.contactEraseDead}
  or (j.name = ${QUEUES.contactErase} and j.state = 'failed')`

const registryPending = sql`coalesce(
  app.erasure_registry_state(${operation.organizationId}, ${operation.id}), 'pending'
) = 'pending'`

const stalled = and(
  eq(operation.action, "contact-message.erase"),
  eq(operation.status, "pending"),
  isNull(operation.exhaustedAt),
  registryPending,
  sql`not ${hasJob(isLive)}`
)

export const createStalledErasures = (tx: Transaction): StalledErasures => ({
  lock: async (limit) => {
    const locked = await tx
      .select({ organizationId: operation.organizationId, id: operation.id })
      .from(operation)
      .where(stalled)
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
        exhausted: hasJob(isExhausted),
      })
      .from(operation)
      .where(
        and(
          stalled,
          or(
            ...locked.map((row) =>
              and(eq(operation.organizationId, row.organizationId), eq(operation.id, row.id))
            )
          )
        )
      )
    return rows.flatMap(({ messageId, ...row }) => (messageId ? [{ ...row, messageId }] : []))
  },
  markExhausted: async (organizationId, operationId) => {
    await tx
      .update(operation)
      .set({ exhaustedAt: sql`now()` })
      .where(and(eq(operation.organizationId, organizationId), eq(operation.id, operationId)))
  },
  countPendingExhausted: async () => {
    const [row] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(operation)
      .where(
        and(
          eq(operation.action, "contact-message.erase"),
          eq(operation.status, "pending"),
          isNotNull(operation.exhaustedAt)
        )
      )
    return row?.total ?? 0
  },
})
