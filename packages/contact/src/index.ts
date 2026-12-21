export {
  contactMessageInputSchema,
  toFieldIssues,
  type ContactMessageInput,
  type FieldIssue,
} from "./schema.ts"
export type {
  ContactMessageRepository,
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
