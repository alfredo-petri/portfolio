import {
  QUEUES,
  actorKey,
  canonicalUuid,
  uuidv7,
  type Actor,
  type Clock,
  type DomainEvent,
  type RequestHasher,
  type StoredResponse,
} from "@portfolio/shared-kernel"

import type { ContactUnitOfWork } from "./ports.ts"
import { contactMessageInputSchema, toFieldIssues, type FieldIssue } from "./schema.ts"

export const SUBMIT_ACTION = "contact-message.submit"
export const SUBMIT_ROUTE = "/v1/contact-messages"
export const MESSAGE_RECEIVED = "contact.message-received"

export type SubmitContactMessageCommand = {
  organizationId: string
  actor: Actor
  idempotencyKey: string
  input: unknown
  traceparent: string | null
}

export type SubmitContactMessageResult =
  | { kind: "accepted"; response: StoredResponse; replayed: boolean }
  | { kind: "invalid"; fields: FieldIssue[] }
  | { kind: "conflict" }

export type SubmitContactMessageDeps = {
  unitOfWork: ContactUnitOfWork
  clock: Clock
  hasher: RequestHasher
}

export const submitContactMessage =
  ({ unitOfWork, clock, hasher }: SubmitContactMessageDeps) =>
  async (command: SubmitContactMessageCommand): Promise<SubmitContactMessageResult> => {
    const parsed = contactMessageInputSchema.safeParse(command.input)
    if (!parsed.success) return { kind: "invalid", fields: toFieldIssues(parsed.error) }
    const input = parsed.data

    const organizationId = canonicalUuid(command.organizationId) ?? command.organizationId
    const idempotencyKey = canonicalUuid(command.idempotencyKey) ?? command.idempotencyKey
    const requestHash = hasher.hash({
      method: "POST",
      route: SUBMIT_ROUTE,
      resourceType: "contact-message",
      resourceId: null,
      body: input,
    })

    return unitOfWork.run(async ({ messages, operations, outbox, jobs }) => {
      const now = clock.now()
      const messageId = uuidv7(now.getTime())
      const begin = await operations.begin(
        {
          organizationId,
          actorKey: actorKey(command.actor),
          action: SUBMIT_ACTION,
          idempotencyKey,
        },
        { resourceType: "contact-message", resourceId: messageId },
        requestHash,
        () => ({ statusCode: 202, body: { id: messageId, status: "received" } })
      )
      if (begin.kind === "conflict") return { kind: "conflict" }
      if (begin.kind === "replay") {
        return { kind: "accepted", response: begin.response, replayed: true }
      }

      await messages.insert({
        organizationId,
        id: messageId,
        locale: input.locale,
        name: input.name,
        email: input.email,
        message: input.message,
        receivedAt: now,
      })

      const event: DomainEvent<typeof MESSAGE_RECEIVED, { messageId: string; locale: string }> = {
        id: uuidv7(now.getTime()),
        type: MESSAGE_RECEIVED,
        version: 1,
        organizationId,
        occurredAt: now.toISOString(),
        actor: { type: "anonymous", id: null },
        subject: { type: "contact-message", id: messageId },
        operationId: begin.id,
        traceparent: command.traceparent,
        payload: { messageId, locale: input.locale },
      }
      await outbox.append(event)
      await jobs.enqueue(
        QUEUES.contactNotify,
        {
          eventId: event.id,
          organizationId,
          messageId,
          traceparent: command.traceparent,
        },
        { id: event.id }
      )
      await operations.complete(command.organizationId, begin.id, "succeeded", { messageId })

      return {
        kind: "accepted",
        response: { statusCode: 202, body: { id: messageId, status: "received" } },
        replayed: false,
      }
    })
  }
