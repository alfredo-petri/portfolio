import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import { fromDrizzle, type PgBoss } from "pg-boss"

import { createAccessPolicy } from "@portfolio/access"
import type {
  ContactErasurePorts,
  ContactErasureRecoveryUnitOfWork,
  ContactMessageRepository,
  ContactNotificationLog,
  ContactReadPorts,
  ContactTransactionPorts,
  ErasureRegistryReader,
  ErasureRegistryState,
  OperationReader,
} from "@portfolio/contact"
import {
  uuidv7,
  type Clock,
  type JobScheduler,
  type OperationBegin,
  type OperationKey,
  type OperationStore,
  type OperationTarget,
  type StoredResponse,
} from "@portfolio/shared-kernel"

import { contactMessage, contactNotification, domainEvent, operation } from "../schema/app.ts"
import { createAuditLog, createGrantReader } from "./access.ts"
import { createStalledErasures } from "./stalled-erasures.ts"

export type Database = NodePgDatabase
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0]

const SUBMIT_ACTION = "contact-message.submit"

const BEGIN_ATTEMPTS = 3

const tryBegin = async (
  executor: Database | Transaction,
  key: OperationKey,
  target: OperationTarget,
  requestHash: string,
  respond: (operationId: string) => StoredResponse
): Promise<OperationBegin | null> => {
  const id = uuidv7()
  const response = respond(id)
  const inserted = await executor
    .insert(operation)
    .values({
      organizationId: key.organizationId,
      id,
      actorKey: key.actorKey,
      action: key.action,
      resourceType: target.resourceType,
      resourceId: target.resourceId,
      idempotencyKey: key.idempotencyKey,
      requestHash,
      status: "pending",
      response,
      createdAt: sql`now()`,
    })
    .onConflictDoNothing({
      target: [
        operation.organizationId,
        operation.actorKey,
        operation.action,
        operation.idempotencyKey,
      ],
    })
    .returning({ id: operation.id })
  if (inserted.length > 0) return { kind: "new", id }

  const [existing] = await executor
    .select({
      id: operation.id,
      requestHash: operation.requestHash,
      response: operation.response,
    })
    .from(operation)
    .where(
      and(
        eq(operation.organizationId, key.organizationId),
        eq(operation.actorKey, key.actorKey),
        eq(operation.action, key.action),
        eq(operation.idempotencyKey, key.idempotencyKey)
      )
    )
  if (!existing) return null
  if (existing.requestHash !== requestHash) return { kind: "conflict" }
  return { kind: "replay", id: existing.id, response: existing.response as StoredResponse }
}

export const createOperationStore = (executor: Database | Transaction): OperationStore => ({
  // A conflicting operation can be purged between the insert and the read (retention, I5e);
  // the insert is then retried, because the key is free again.
  begin: async (key, target, requestHash, respond) => {
    for (let attempt = 0; attempt < BEGIN_ATTEMPTS; attempt++) {
      const outcome = await tryBegin(executor, key, target, requestHash, respond)
      if (outcome) return outcome
    }
    throw new Error("Operation kept disappearing after idempotency conflicts")
  },
  // The first terminal outcome wins; completing an already completed operation changes nothing.
  complete: async (organizationId, id, status, result) => {
    await executor
      .update(operation)
      .set({ status, result, completedAt: sql`now()` })
      .where(
        and(
          eq(operation.organizationId, organizationId),
          eq(operation.id, id),
          eq(operation.status, "pending")
        )
      )
  },
  purgeSubmissions: async (olderThan) => {
    const deleted = await executor
      .delete(operation)
      .where(and(eq(operation.action, SUBMIT_ACTION), lt(operation.createdAt, olderThan)))
      .returning({ id: operation.id })
    return deleted.length
  },
})

export const createContactMessageRepository = (
  executor: Database | Transaction
): ContactMessageRepository => ({
  insert: async (message) => {
    await executor.insert(contactMessage).values(message)
  },
  findCurrent: async (organizationId, id, options) => {
    const query = executor
      .select({
        id: contactMessage.id,
        locale: contactMessage.locale,
        erasedAt: contactMessage.erasedAt,
      })
      .from(contactMessage)
      .where(and(eq(contactMessage.organizationId, organizationId), eq(contactMessage.id, id)))
    const [row] = await (options?.lock === "share" ? query.for("share") : query)
    if (!row) return null
    return {
      id: row.id,
      locale: row.locale === "pt-BR" ? "pt-BR" : "en",
      state: row.erasedAt ? "erased" : "active",
    }
  },
  erase: async (organizationId, id, at) => {
    const erased = await executor
      .update(contactMessage)
      .set({ name: null, email: null, message: null, erasedAt: at })
      .where(
        and(
          eq(contactMessage.organizationId, organizationId),
          eq(contactMessage.id, id),
          isNull(contactMessage.erasedAt)
        )
      )
      .returning({ id: contactMessage.id })
    if (erased.length === 0) return "already-erased"
    // I5e: the submission idempotency record holds personal data and goes in the same transaction.
    await executor
      .delete(operation)
      .where(
        and(
          eq(operation.organizationId, organizationId),
          eq(operation.action, SUBMIT_ACTION),
          eq(operation.resourceId, id)
        )
      )
    return "erased"
  },
  listVisible: async (organizationId, locales, { limit, after }) => {
    if (locales.length === 0) return { items: [], next: null }
    const rows = await executor
      .select()
      .from(contactMessage)
      .where(
        and(
          eq(contactMessage.organizationId, organizationId),
          inArray(contactMessage.locale, locales),
          isNull(contactMessage.erasedAt),
          after
            ? or(
                lt(contactMessage.receivedAt, after.receivedAt),
                and(
                  eq(contactMessage.receivedAt, after.receivedAt),
                  lt(contactMessage.id, after.id)
                )
              )
            : undefined
        )
      )
      .orderBy(desc(contactMessage.receivedAt), desc(contactMessage.id))
      .limit(limit + 1)
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return {
      items: page.map((row) => ({
        id: row.id,
        locale: row.locale === "pt-BR" ? "pt-BR" : "en",
        name: row.name ?? "",
        email: row.email ?? "",
        message: row.message ?? "",
        receivedAt: row.receivedAt,
      })),
      next: rows.length > limit && last ? { receivedAt: last.receivedAt, id: last.id } : null,
    }
  },
})

const operationRow = {
  id: operation.id,
  action: operation.action,
  actorKey: operation.actorKey,
  resourceId: operation.resourceId,
  status: operation.status,
  completedAt: operation.completedAt,
  result: operation.result,
}

const toOperationState = (row: {
  id: string
  action: string
  actorKey: string
  resourceId: string | null
  status: string
  completedAt: Date | null
  result: unknown
}) => ({
  ...row,
  status: row.status as "pending" | "succeeded" | "denied" | "failed",
})

export const createOperationReader = (executor: Database | Transaction): OperationReader => ({
  find: async (organizationId, id) => {
    const [row] = await executor
      .select(operationRow)
      .from(operation)
      .where(and(eq(operation.organizationId, organizationId), eq(operation.id, id)))
    return row ? toOperationState(row) : null
  },
  lockForExecution: async (organizationId, id) => {
    const [row] = await executor
      .select(operationRow)
      .from(operation)
      .where(and(eq(operation.organizationId, organizationId), eq(operation.id, id)))
      .for("update")
    return row ? toOperationState(row) : null
  },
})

export const createErasureRegistryReader = (
  executor: Database | Transaction
): ErasureRegistryReader => ({
  findState: async (organizationId, operationId) => {
    const result = await executor.execute(
      sql`select app.erasure_registry_state(${organizationId}::uuid, ${operationId}::uuid) as state`
    )
    const rows = result.rows as Array<{ state: string | null }>
    const state = rows[0]?.state
    return state === "pending" || state === "done" || state === "denied"
      ? (state as ErasureRegistryState)
      : null
  },
})

export const createContactNotificationLog = (
  executor: Database | Transaction
): ContactNotificationLog => ({
  recordOnce: async (organizationId, messageId, at) => {
    const inserted = await executor
      .insert(contactNotification)
      .values({ organizationId, messageId, notifiedAt: at })
      .onConflictDoNothing()
      .returning({ messageId: contactNotification.messageId })
    return inserted.length > 0 ? "recorded" : "already-recorded"
  },
  exists: async (organizationId, messageId) => {
    const [row] = await executor
      .select({ messageId: contactNotification.messageId })
      .from(contactNotification)
      .where(
        and(
          eq(contactNotification.organizationId, organizationId),
          eq(contactNotification.messageId, messageId)
        )
      )
    return row !== undefined
  },
})

const createJobScheduler = (tx: Transaction, boss: PgBoss): JobScheduler => ({
  enqueue: async (queue, data, options) => {
    const id = await boss.send(queue, data, { id: options.id, db: fromDrizzle(tx, sql) })
    if (id === null) throw new Error(`Job ${options.id} was not accepted by queue ${queue}`)
  },
})

const contactPorts = (tx: Transaction, boss: PgBoss): ContactTransactionPorts => ({
  messages: createContactMessageRepository(tx),
  operations: createOperationStore(tx),
  outbox: {
    append: async (event) => {
      await tx.insert(domainEvent).values({
        organizationId: event.organizationId,
        id: event.id,
        type: event.type,
        version: event.version,
        occurredAt: new Date(event.occurredAt),
        actorType: event.actor.type,
        actorId: event.actor.id,
        subjectType: event.subject.type,
        subjectId: event.subject.id,
        operationId: event.operationId,
        traceparent: event.traceparent,
        payload: event.payload,
      })
    },
  },
  jobs: createJobScheduler(tx, boss),
})

export const createContactUnitOfWork = (db: Database, boss: PgBoss) => ({
  run: <T>(work: (ports: ContactTransactionPorts) => Promise<T>): Promise<T> =>
    db.transaction((tx) => work(contactPorts(tx, boss))),
})

export const createContactReadUnitOfWork = (db: Database, clock: Clock) => ({
  run: <T>(work: (ports: ContactReadPorts) => Promise<T>): Promise<T> =>
    db.transaction((tx) =>
      work({
        messages: createContactMessageRepository(tx),
        operations: createOperationReader(tx),
        access: createAccessPolicy(createGrantReader(tx), clock),
        audit: createAuditLog(tx),
      })
    ),
})

export const createContactErasurePorts = (
  tx: Transaction,
  boss: PgBoss,
  clock: Clock
): ContactErasurePorts => ({
  ...contactPorts(tx, boss),
  access: createAccessPolicy(createGrantReader(tx), clock),
  audit: createAuditLog(tx),
  operationReader: createOperationReader(tx),
  erasureRegistry: createErasureRegistryReader(tx),
})

export const createContactErasureUnitOfWork = (db: Database, boss: PgBoss, clock: Clock) => ({
  run: <T>(work: (ports: ContactErasurePorts) => Promise<T>): Promise<T> =>
    db.transaction((tx) => work(createContactErasurePorts(tx, boss, clock))),
})

export const createContactErasureRecoveryUnitOfWork = (
  db: Database,
  boss: PgBoss
): ContactErasureRecoveryUnitOfWork => ({
  run: (work) =>
    db.transaction((tx) =>
      work({ stalledErasures: createStalledErasures(tx), jobs: createJobScheduler(tx, boss) })
    ),
})
