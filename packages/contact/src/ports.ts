import type {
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

export type ContactMessageRepository = {
  insert: (message: NewContactMessage) => Promise<void>
  findCurrent: (organizationId: string, id: string) => Promise<ContactMessageState | null>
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

export type ContactUnitOfWork = UnitOfWork<ContactTransactionPorts>
