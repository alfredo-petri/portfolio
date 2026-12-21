import { and, eq, lt, sql } from "drizzle-orm"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import { fromDrizzle, type PgBoss } from "pg-boss"

import type {
  ContactMessageRepository,
  ContactNotificationLog,
  ContactTransactionPorts,
} from "@portfolio/contact"
import {
  uuidv7,
  type JobScheduler,
  type OperationBegin,
  type OperationKey,
  type OperationStore,
  type OperationTarget,
  type StoredResponse,
} from "@portfolio/shared-kernel"

import { contactMessage, contactNotification, domainEvent, operation } from "../schema/app.ts"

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
  complete: async (organizationId, id, status, result) => {
    await executor
      .update(operation)
      .set({ status, result, completedAt: sql`now()` })
      .where(and(eq(operation.organizationId, organizationId), eq(operation.id, id)))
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
  findCurrent: async (organizationId, id) => {
    const [row] = await executor
      .select({
        id: contactMessage.id,
        locale: contactMessage.locale,
        erasedAt: contactMessage.erasedAt,
      })
      .from(contactMessage)
      .where(and(eq(contactMessage.organizationId, organizationId), eq(contactMessage.id, id)))
    if (!row) return null
    return {
      id: row.id,
      locale: row.locale === "pt-BR" ? "pt-BR" : "en",
      state: row.erasedAt ? "erased" : "active",
    }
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

export type UnitOfWorkOptions = {
  // Test seam: wraps the transactional job scheduler, e.g. to force a failure.
  decorateJobs?: (jobs: JobScheduler) => JobScheduler
}

const createJobScheduler = (tx: Transaction, boss: PgBoss): JobScheduler => ({
  enqueue: async (queue, data, options) => {
    const id = await boss.send(queue, data, { id: options.id, db: fromDrizzle(tx, sql) })
    if (id === null) throw new Error(`Job ${options.id} was not accepted by queue ${queue}`)
  },
})

const contactPorts = (
  tx: Transaction,
  boss: PgBoss,
  options: UnitOfWorkOptions
): ContactTransactionPorts => ({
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
  jobs: (options.decorateJobs ?? ((jobs) => jobs))(createJobScheduler(tx, boss)),
})

export const createContactUnitOfWork = (
  db: Database,
  boss: PgBoss,
  options: UnitOfWorkOptions = {}
) => ({
  run: <T>(work: (ports: ContactTransactionPorts) => Promise<T>): Promise<T> =>
    db.transaction((tx) => work(contactPorts(tx, boss, options))),
})
