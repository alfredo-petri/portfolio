import type { AccessPolicy } from "@portfolio/access"
import type {
  AuditLog,
  EventOutbox,
  JobScheduler,
  Locale,
  OperationStore,
  UnitOfWork,
} from "@portfolio/shared-kernel"

export type NewContactMessage = {
  organizationId: string
  id: string
  locale: Locale
  name: string
  email: string
  message: string
  receivedAt: Date
}

export type ContactMessageState = { id: string; locale: Locale; state: "active" | "erased" }

export type ContactMessageView = {
  id: string
  locale: Locale
  name: string
  email: string
  message: string
  receivedAt: Date
}

export type ListCursor = { receivedAt: Date; id: string }

export type OperationState = {
  id: string
  action: string
  actorKey: string
  resourceId: string | null
  status: "pending" | "succeeded" | "denied" | "failed"
  completedAt: Date | null
}

export type OperationForExecution = OperationState & { result: unknown }

export type ErasureRegistryState = "pending" | "done" | "denied"

// The worker reads the registry only through the SECURITY DEFINER function of the trigger owner;
// API and worker have no direct privilege on app.erasure_registry (Spec 004, 6.4/6.3).
export type ErasureRegistryReader = {
  findState: (organizationId: string, operationId: string) => Promise<ErasureRegistryState | null>
}

export type OperationReader = {
  find: (organizationId: string, id: string) => Promise<OperationState | null>
  // Locks the operation row (FOR UPDATE) before any effect, grant or message lock is taken.
  lockForExecution: (organizationId: string, id: string) => Promise<OperationForExecution | null>
}

export type ContactMessageRepository = {
  insert: (message: NewContactMessage) => Promise<void>
  findCurrent: (
    organizationId: string,
    id: string,
    options?: { lock?: "share" }
  ) => Promise<ContactMessageState | null>
  // Irreversible: personal fields become null. Removes the message's submission records (I5e).
  erase: (organizationId: string, id: string, at: Date) => Promise<"erased" | "already-erased">
  // Newest first; erased messages are never listed (I4).
  listVisible: (
    organizationId: string,
    locales: Locale[],
    page: { limit: number; after: ListCursor | null }
  ) => Promise<{ items: ContactMessageView[]; next: ListCursor | null }>
}

export type ContactNotificationLog = {
  recordOnce: (
    organizationId: string,
    messageId: string,
    at: Date
  ) => Promise<"recorded" | "already-recorded">
  exists: (organizationId: string, messageId: string) => Promise<boolean>
}

// External adapter; it may be called more than once for the same message.
export type ContactNotifier = {
  notify: (input: { organizationId: string; messageId: string; locale: Locale }) => Promise<void>
}

export type ContactTransactionPorts = {
  messages: ContactMessageRepository
  operations: OperationStore
  outbox: EventOutbox
  jobs: JobScheduler
}

export type ContactErasurePorts = ContactTransactionPorts & {
  access: AccessPolicy
  audit: AuditLog
  operationReader: OperationReader
  erasureRegistry: ErasureRegistryReader
}

export type ContactErasureUnitOfWork = UnitOfWork<ContactErasurePorts>

export type StalledErasure = {
  organizationId: string
  operationId: string
  messageId: string
  actorKey: string
  // Used up its attempts, instead of having lost its job.
  exhausted: boolean
}

export type StalledErasures = {
  // Pending erasures without a queued or running job and not marked as exhausted yet. The rows stay
  // locked, and those in use are skipped.
  lock: (limit: number) => Promise<StalledErasure[]>
  // The operation stays pending and is never returned by `lock` again.
  markExhausted: (organizationId: string, operationId: string) => Promise<void>
  // Exhausted operations still pending, including those marked in earlier runs.
  countPendingExhausted: () => Promise<number>
}

export type ContactErasureRecoveryUnitOfWork = UnitOfWork<{
  stalledErasures: StalledErasures
  jobs: JobScheduler
}>

export type ContactUnitOfWork = UnitOfWork<ContactTransactionPorts>

export type ContactReadPorts = {
  messages: ContactMessageRepository
  operations: OperationReader
  access: AccessPolicy
  audit: AuditLog
}

export type ContactReadUnitOfWork = UnitOfWork<ContactReadPorts>
