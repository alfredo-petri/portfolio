import { uuidv7, type Actor, type Clock, type DomainEvent } from "@portfolio/shared-kernel"

import type { ContactErasureUnitOfWork } from "./ports.ts"

export const ERASED_EVENT = "contact.message-erased"

export type EraseContactMessageCommand = {
  organizationId: string
  operationId: string
  messageId: string
  requestedBy: string
}

export type EraseContactMessageResult =
  | { outcome: "erased"; operationId: string }
  | { outcome: "already-erased"; operationId: string }
  | { outcome: "denied"; operationId: string; reason: string }
  | { outcome: "failed"; operationId: string }

const actorFromKey = (key: string): Actor | null =>
  key.startsWith("user:") ? { type: "user", userId: key.slice("user:".length) } : null

// Revalidates the current grant and message before erasing; a denial ends the operation (RF7).
export const eraseContactMessage =
  ({ unitOfWork, clock }: { unitOfWork: ContactErasureUnitOfWork; clock: Clock }) =>
  async (command: EraseContactMessageCommand): Promise<EraseContactMessageResult> => {
    return unitOfWork.run(
      async ({ messages, operations, outbox, access, audit, operationReader }) => {
        const now = clock.now()
        // Atomic terminal check first: a terminal operation never runs its effect again (GA3-R6).
        const guarded = await operationReader.lockForExecution(
          command.organizationId,
          command.operationId
        )
        if (
          !guarded ||
          guarded.action !== "contact-message.erase" ||
          guarded.resourceId !== command.messageId
        ) {
          return {
            outcome: "denied",
            operationId: command.operationId,
            reason: "invalid_operation",
          }
        }
        if (guarded.status === "succeeded") {
          return { outcome: "already-erased", operationId: command.operationId }
        }
        if (guarded.status === "denied") {
          const stored = (guarded.result as { reason?: string } | null)?.reason
          return {
            outcome: "denied",
            operationId: command.operationId,
            reason: stored ?? "operation_denied",
          }
        }
        if (guarded.status === "failed") {
          return { outcome: "failed", operationId: command.operationId }
        }
        const current = await messages.findCurrent(command.organizationId, command.messageId)
        const recordAudit = (decision: "allowed" | "denied", reason: string | null) =>
          audit.record({
            organizationId: command.organizationId,
            actorKey: command.requestedBy,
            action: "contact-message.erase",
            resourceType: "contact-message",
            resourceId: command.messageId,
            decision,
            reason,
            operationId: command.operationId,
            traceId: null,
            occurredAt: now,
          })

        if (!current) {
          await recordAudit("denied", "message_missing")
          await operations.complete(command.organizationId, command.operationId, "denied", {
            reason: "message_missing",
          })
          return { outcome: "denied", operationId: command.operationId, reason: "message_missing" }
        }
        const actor = actorFromKey(command.requestedBy)
        const decision = actor
          ? await access.authorize({
              organizationId: command.organizationId,
              actor,
              action: "contact-message.erase",
              resource: {
                type: "contact-message",
                organizationId: command.organizationId,
                id: current.id,
                locale: current.locale,
                state: current.state,
              },
            })
          : ({ allowed: false, reason: "no_grant" } as const)
        if (!decision.allowed) {
          await recordAudit("denied", decision.reason)
          await operations.complete(command.organizationId, command.operationId, "denied", {
            reason: decision.reason,
          })
          return { outcome: "denied", operationId: command.operationId, reason: decision.reason }
        }

        if (current.state === "erased") {
          // A pending operation is revalidated above before concluding already-erased (RF7).
          await operations.complete(command.organizationId, command.operationId, "succeeded", {
            outcome: "already-erased",
          })
          return { outcome: "already-erased", operationId: command.operationId }
        }

        const erased = await messages.erase(command.organizationId, command.messageId, now)
        if (erased === "already-erased") {
          await operations.complete(command.organizationId, command.operationId, "succeeded", {
            outcome: "already-erased",
          })
          return { outcome: "already-erased", operationId: command.operationId }
        }

        const actorIdentity =
          actor?.type === "user"
            ? { type: "user" as const, id: actor.userId }
            : { type: "system" as const, id: null }
        const event: DomainEvent<typeof ERASED_EVENT, { messageId: string }> = {
          id: uuidv7(now.getTime()),
          type: ERASED_EVENT,
          version: 1,
          organizationId: command.organizationId,
          occurredAt: now.toISOString(),
          actor: actorIdentity,
          subject: { type: "contact-message", id: command.messageId },
          operationId: command.operationId,
          traceparent: null,
          payload: { messageId: command.messageId },
        }
        await outbox.append(event)
        await recordAudit("allowed", null)
        await operations.complete(command.organizationId, command.operationId, "succeeded", {
          outcome: "erased",
        })
        return { outcome: "erased", operationId: command.operationId }
      }
    )
  }
