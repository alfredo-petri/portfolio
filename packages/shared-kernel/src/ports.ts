import type { DomainEvent } from "./events.ts"
import type { QueueName } from "./queues.ts"

export type Clock = { now: () => Date }

export type EventOutbox = { append: (event: DomainEvent) => Promise<void> }

export type JobScheduler = {
  enqueue: (queue: QueueName, data: object, options: { id: string }) => Promise<void>
}

export type AuditEntry = {
  organizationId: string
  actorKey: string
  action: string
  resourceType: string
  resourceId: string | null
  decision: "allowed" | "denied"
  reason: string | null
  operationId: string | null
  traceId: string | null
  occurredAt: Date
}

export type AuditLog = { record: (entry: AuditEntry) => Promise<void> }

export type OperationKey = {
  organizationId: string
  actorKey: string
  action: string
  idempotencyKey: string
}

export type OperationTarget = { resourceType: string; resourceId: string | null }

export type OperationStatus = "pending" | "succeeded" | "denied" | "failed"

export type StoredResponse = { statusCode: number; body: unknown }

export type OperationBegin =
  | { kind: "new"; id: string }
  | { kind: "replay"; id: string; response: StoredResponse }
  | { kind: "conflict" }

export type OperationStore = {
  // `respond` builds the response replayed for this operation; it is stored with the operation (Spec 003, I5d).
  begin: (
    key: OperationKey,
    target: OperationTarget,
    requestHash: string,
    respond: (operationId: string) => StoredResponse
  ) => Promise<OperationBegin>
  complete: (
    organizationId: string,
    id: string,
    status: Exclude<OperationStatus, "pending">,
    result: unknown
  ) => Promise<void>
  purgeSubmissions: (olderThan: Date) => Promise<number>
}

export type RequestHasher = { hash: (value: unknown) => string }

export type UnitOfWork<TPorts> = {
  run: <T>(work: (ports: TPorts) => Promise<T>) => Promise<T>
}
