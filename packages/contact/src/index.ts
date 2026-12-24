export {
  contactMessageInputSchema,
  toFieldIssues,
  type ContactMessageInput,
  type FieldIssue,
} from "./schema.ts"
export type {
  ContactMessageView,
  ContactReadPorts,
  ContactReadUnitOfWork,
  ListCursor,
  ContactMessageRepository,
  ContactMessageState,
  ContactNotificationLog,
  ContactNotifier,
  ContactTransactionPorts,
  ContactUnitOfWork,
  NewContactMessage,
} from "./ports.ts"
export {
  MESSAGE_RECEIVED,
  SUBMIT_ACTION,
  SUBMIT_ROUTE,
  submitContactMessage,
  type SubmitContactMessageCommand,
  type SubmitContactMessageDeps,
  type SubmitContactMessageResult,
} from "./submit-contact-message.ts"
export {
  notifyContactMessage,
  type NotifyContactMessageCommand,
  type NotifyContactMessageDeps,
  type NotifyContactMessageResult,
} from "./notify-contact-message.ts"
export {
  SUBMISSION_RETENTION_MS,
  purgeExpiredSubmissions,
  type PurgeExpiredSubmissionsDeps,
} from "./purge-expired-submissions.ts"
export {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  READ_ACTION,
  listContactMessages,
  type ListContactMessagesQuery,
  type ListContactMessagesResult,
} from "./list-contact-messages.ts"
export type {
  ContactErasurePorts,
  ContactErasureRecoveryUnitOfWork,
  ContactErasureUnitOfWork,
  StalledErasure,
  StalledErasures,
  OperationReader,
  OperationState,
  ErasureRegistryReader,
  ErasureRegistryState,
} from "./ports.ts"
export {
  ERASE_ACTION,
  ERASE_ROUTE,
  ERASURE_REQUESTED,
  requestContactMessageErasure,
  type ContactErasureInput,
  type RequestContactMessageErasureCommand,
  type RequestContactMessageErasureDeps,
  type RequestContactMessageErasureResult,
} from "./request-contact-message-erasure.ts"
export {
  ERASED_EVENT,
  eraseContactMessage,
  type EraseContactMessageCommand,
  type EraseContactMessageResult,
} from "./erase-contact-message.ts"
export {
  recoverStalledErasures,
  type RecoverStalledErasuresResult,
} from "./recover-stalled-erasures.ts"
export {
  OPERATION_READ_ACTION,
  readContactOperation,
  type ReadContactOperationQuery,
  type ReadContactOperationResult,
} from "./read-contact-operation.ts"
