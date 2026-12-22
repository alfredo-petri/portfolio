export type SubjectType = "contact-message"

export type DomainEvent<TType extends string = string, TPayload = unknown> = {
  id: string
  type: TType
  version: 1
  organizationId: string
  occurredAt: string
  actor: { type: "anonymous" | "user" | "system"; id: string | null }
  subject: { type: SubjectType; id: string }
  operationId: string | null
  traceparent: string | null
  payload: TPayload
}
