import type { DenyReason } from "@portfolio/access"
import {
  QUEUES,
  actorKey,
  canonicalUuid,
  uuidv7,
  type Actor,
  type Clock,
  type DomainEvent,
  type RequestHasher,
} from "@portfolio/shared-kernel"

import type { ContactErasureUnitOfWork } from "./ports.ts"

export const ERASE_ACTION = "contact-message.erase"
export const ERASE_ROUTE = "/v1/admin/contact-messages/{id}/erasure"
export const ERASURE_REQUESTED = "contact.message-erasure-requested"

export type ContactErasureInput = { confirm: true }

export type RequestContactMessageErasureCommand = {
  organizationId: string
  actor: Actor
  idempotencyKey: string
  messageId: string
  input: ContactErasureInput
  traceparent: string | null
  traceId: string | null
}

export type RequestContactMessageErasureResult =
  | { kind: "accepted"; statusCode: number; body: unknown; replayed: boolean }
  | { kind: "not-found" }
  | { kind: "denied"; reason: DenyReason }
  | { kind: "conflict" }

export type RequestContactMessageErasureDeps = {
  unitOfWork: ContactErasureUnitOfWork
  clock: Clock
  hasher: RequestHasher
}

// Order: authorize with the current grants, then begin the operation (I5c).
export const requestContactMessageErasure =
  ({ unitOfWork, clock, hasher }: RequestContactMessageErasureDeps) =>
  async (
    command: RequestContactMessageErasureCommand
  ): Promise<RequestContactMessageErasureResult> => {
    const organizationId = canonicalUuid(command.organizationId) ?? command.organizationId
    const messageId = canonicalUuid(command.messageId) ?? command.messageId
    const idempotencyKey = canonicalUuid(command.idempotencyKey) ?? command.idempotencyKey
    const requestHash = hasher.hash({
      method: "POST",
      route: ERASE_ROUTE,
      resourceType: "contact-message",
      resourceId: messageId,
      body: command.input,
    })

    return unitOfWork.run(async ({ messages, operations, outbox, jobs, access, audit }) => {
      const now = clock.now()
      const recordAudit = (decision: "allowed" | "denied", reason: DenyReason | null) =>
        audit.record({
          organizationId,
          actorKey: actorKey(command.actor),
          action: ERASE_ACTION,
          resourceType: "contact-message",
          resourceId: messageId,
          decision,
          reason,
          operationId: null,
          traceId: command.traceId,
          occurredAt: now,
        })

      const current = await messages.findCurrent(organizationId, messageId)
      if (!current) return { kind: "not-found" }

      const decision = await access.authorize({
        organizationId,
        actor: command.actor,
        action: ERASE_ACTION,
        resource: {
          type: "contact-message",
          organizationId,
          id: current.id,
          locale: current.locale,
          state: current.state,
        },
      })
      if (!decision.allowed) {
        await recordAudit("denied", decision.reason)
        return { kind: "denied", reason: decision.reason }
      }

      const begin = await operations.begin(
        {
          organizationId,
          actorKey: actorKey(command.actor),
          action: ERASE_ACTION,
          idempotencyKey,
        },
        { resourceType: "contact-message", resourceId: messageId },
        requestHash,
        (operationId) => ({
          statusCode: 202,
          body: { operationId, status: "pending" },
        })
      )
      if (begin.kind === "conflict") return { kind: "conflict" }
      if (begin.kind === "replay") {
        return {
          kind: "accepted",
          statusCode: begin.response.statusCode,
          body: begin.response.body,
          replayed: true,
        }
      }

      await recordAudit("allowed", null)

      if (current.state === "erased") {
        // I5b: a new key for an erased message completes at once with no event or job.
        // The stored and returned response stays the original 202 pending (R5, D-020).
        await operations.complete(organizationId, begin.id, "succeeded", {
          outcome: "already-erased",
        })
        return {
          kind: "accepted",
          statusCode: 202,
          body: { operationId: begin.id, status: "pending" },
          replayed: false,
        }
      }

      const event: DomainEvent<typeof ERASURE_REQUESTED, { messageId: string }> = {
        id: uuidv7(now.getTime()),
        type: ERASURE_REQUESTED,
        version: 1,
        organizationId,
        occurredAt: now.toISOString(),
        actor:
          command.actor.type === "user"
            ? { type: "user", id: command.actor.userId }
            : { type: "system", id: null },
        subject: { type: "contact-message", id: messageId },
        operationId: begin.id,
        traceparent: command.traceparent,
        payload: { messageId: messageId },
      }
      await outbox.append(event)
      await jobs.enqueue(
        QUEUES.contactErase,
        {
          operationId: begin.id,
          organizationId,
          messageId,
          requestedBy: actorKey(command.actor),
          traceparent: command.traceparent,
        },
        { id: begin.id }
      )
      return {
        kind: "accepted",
        statusCode: 202,
        body: { operationId: begin.id, status: "pending" },
        replayed: false,
      }
    })
  }
