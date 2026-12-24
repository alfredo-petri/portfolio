import {
  canonicalUuid,
  uuidv7,
  type Actor,
  type Clock,
  type DomainEvent,
} from "@portfolio/shared-kernel"

import type { ContactErasureUnitOfWork } from "./ports.ts"

export const ERASED_EVENT = "contact.message-erased"

export type EraseContactMessageCommand = {
  organizationId: string
  operationId: string
  messageId: string
  // Ignored for decisions; the persisted operation actor is authoritative.
  requestedBy?: string
  // Trace context of the job: stored in the event and in the audit entry.
  traceparent: string | null
  traceId: string | null
}

export type EraseContactMessageResult =
  | { outcome: "erased"; operationId: string }
  | { outcome: "already-erased"; operationId: string }
  | { outcome: "denied"; operationId: string; reason: string }
  | { outcome: "failed"; operationId: string }
  | { outcome: "refused"; operationId: string; reason: "registry_closed" }

const actorFromKey = (key: string): Actor | null =>
  key.startsWith("user:") ? { type: "user", userId: key.slice("user:".length) } : null

// Revalidates the current grant and message before erasing; a denial ends the operation (RF7).
export const eraseContactMessage =
  ({ unitOfWork, clock }: { unitOfWork: ContactErasureUnitOfWork; clock: Clock }) =>
  async (command: EraseContactMessageCommand): Promise<EraseContactMessageResult> => {
    const organizationId = canonicalUuid(command.organizationId) ?? command.organizationId
    const operationId = canonicalUuid(command.operationId) ?? command.operationId
    const messageId = canonicalUuid(command.messageId) ?? command.messageId
    return unitOfWork.run(
      async ({ messages, operations, outbox, access, audit, operationReader, erasureRegistry }) => {
        const now = clock.now()
        // Atomic terminal check first: a terminal operation never runs its effect again (GA3-R6).
        const guarded = await operationReader.lockForExecution(organizationId, operationId)
        if (
          !guarded ||
          guarded.action !== "contact-message.erase" ||
          guarded.resourceId !== messageId
        ) {
          return {
            outcome: "denied",
            operationId: operationId,
            reason: "invalid_operation",
          }
        }
        if (guarded.status === "succeeded") {
          return { outcome: "already-erased", operationId: operationId }
        }
        if (guarded.status === "denied") {
          const stored = (guarded.result as { reason?: string } | null)?.reason
          return {
            outcome: "denied",
            operationId: operationId,
            reason: stored ?? "operation_denied",
          }
        }
        if (guarded.status === "failed") {
          return { outcome: "failed", operationId: operationId }
        }
        // A closed registry (done or denied) wins over an operation left pending before the fusion:
        // the worker refuses without erasing, reopening the operation or writing an audit entry.
        const registered = await erasureRegistry.findState(organizationId, operationId)
        if (registered === "done" || registered === "denied") {
          return { outcome: "refused", operationId: operationId, reason: "registry_closed" }
        }
        const persistedActorKey = guarded.actorKey
        const current = await messages.findCurrent(organizationId, messageId)
        const recordAudit = (decision: "allowed" | "denied", reason: string | null) =>
          audit.record({
            organizationId: organizationId,
            actorKey: persistedActorKey,
            action: "contact-message.erase",
            resourceType: "contact-message",
            resourceId: messageId,
            decision,
            reason,
            operationId: operationId,
            traceId: command.traceId,
            occurredAt: now,
          })

        if (!current) {
          await recordAudit("denied", "message_missing")
          await operations.complete(organizationId, operationId, "denied", {
            reason: "message_missing",
          })
          return { outcome: "denied", operationId: operationId, reason: "message_missing" }
        }
        const actor = actorFromKey(persistedActorKey)
        const decision = actor
          ? await access.authorize({
              organizationId: organizationId,
              actor,
              action: "contact-message.erase",
              resource: {
                type: "contact-message",
                organizationId: organizationId,
                id: current.id,
                locale: current.locale,
                state: current.state,
              },
            })
          : ({ allowed: false, reason: "no_grant" } as const)
        if (!decision.allowed) {
          await recordAudit("denied", decision.reason)
          await operations.complete(organizationId, operationId, "denied", {
            reason: decision.reason,
          })
          return { outcome: "denied", operationId: operationId, reason: decision.reason }
        }

        if (current.state === "erased") {
          // A pending operation is revalidated above before concluding already-erased (RF7).
          await operations.complete(organizationId, operationId, "succeeded", {
            outcome: "already-erased",
          })
          return { outcome: "already-erased", operationId: operationId }
        }

        const erased = await messages.erase(organizationId, messageId, now)
        if (erased === "already-erased") {
          await operations.complete(organizationId, operationId, "succeeded", {
            outcome: "already-erased",
          })
          return { outcome: "already-erased", operationId: operationId }
        }

        const actorIdentity =
          actor?.type === "user"
            ? { type: "user" as const, id: actor.userId }
            : { type: "system" as const, id: null }
        const event: DomainEvent<typeof ERASED_EVENT, { messageId: string }> = {
          id: uuidv7(now.getTime()),
          type: ERASED_EVENT,
          version: 1,
          organizationId: organizationId,
          occurredAt: now.toISOString(),
          actor: actorIdentity,
          subject: { type: "contact-message", id: messageId },
          operationId: operationId,
          traceparent: command.traceparent,
          payload: { messageId: messageId },
        }
        await outbox.append(event)
        await recordAudit("allowed", null)
        await operations.complete(organizationId, operationId, "succeeded", {
          outcome: "erased",
        })
        return { outcome: "erased", operationId: operationId }
      }
    )
  }
