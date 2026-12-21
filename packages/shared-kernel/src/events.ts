export type DomainEvent<TType extends string = string, TPayload = unknown> = {
  id: string
  type: TType
  version: 1
  organizationId: string
  occurredAt: string
  actor: { type: "anonymous" | "user" | "system"; id: string | null }
  subject: { type: string; id: string }
  operationId: string | null
  traceparent: string | null
  payload: TPayload
}
