import type { DomainEvent } from "./events.ts"

export type Clock = { now: () => Date }

export type EventOutbox = { append: (event: DomainEvent) => Promise<void> }

export type JobScheduler = {
  enqueue: (queue: string, data: object, options: { id: string }) => Promise<void>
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
  begin: (
    key: OperationKey,
    target: OperationTarget,
    requestHash: string,
    createdAt: Date
  ) => Promise<OperationBegin>
  saveResponse: (
    organizationId: string,
    id: string,
    response: StoredResponse,
    resourceId: string | null
  ) => Promise<void>
}

export type UnitOfWork<TPorts> = {
  run: <T>(work: (ports: TPorts) => Promise<T>) => Promise<T>
}
