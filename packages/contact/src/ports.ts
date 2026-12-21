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

export type ContactMessageRepository = {
  insert: (message: NewContactMessage) => Promise<void>
}

export type ContactTransactionPorts = {
  messages: ContactMessageRepository
  operations: OperationStore
  outbox: EventOutbox
  jobs: JobScheduler
}

export type ContactUnitOfWork = UnitOfWork<ContactTransactionPorts>
