import type { DenyReason } from "@portfolio/access"
import { actorKey, canonicalUuid, type Actor, type Clock } from "@portfolio/shared-kernel"

import type { ContactReadUnitOfWork, OperationState } from "./ports.ts"

export const OPERATION_READ_ACTION = "operation.read"

export type ReadContactOperationQuery = {
  organizationId: string
  actor: Actor
  operationId: string
  traceId: string | null
}

export type ReadContactOperationResult =
  | { kind: "found"; operation: OperationState }
  | { kind: "not-found" }
  | { kind: "denied"; reason: DenyReason }

// Only the actor that started the operation sees it; anything else is not found (CA28).
// Every read of an existing operation is audited. The entry names the operation as its resource and
// keeps operationId null, because that column allows a single entry per decision (P2-OP-06).
export const readContactOperation =
  ({ unitOfWork, clock }: { unitOfWork: ContactReadUnitOfWork; clock: Clock }) =>
  async (query: ReadContactOperationQuery): Promise<ReadContactOperationResult> => {
    return unitOfWork.run(async ({ operations, access, audit }) => {
      const organizationId = canonicalUuid(query.organizationId) ?? query.organizationId
      const operationId = canonicalUuid(query.operationId) ?? query.operationId
      const operation = await operations.find(organizationId, operationId)
      if (!operation) return { kind: "not-found" }

      const requestedBy = actorKey(query.actor)
      const recordAudit = (decision: "allowed" | "denied", reason: DenyReason | null) =>
        audit.record({
          organizationId,
          actorKey: requestedBy,
          action: OPERATION_READ_ACTION,
          resourceType: "operation",
          resourceId: operationId,
          decision,
          reason,
          operationId: null,
          traceId: query.traceId,
          occurredAt: clock.now(),
        })

      if (operation.actorKey !== requestedBy) {
        // Another actor, with or without grants, sees the same 404 as a missing operation (R7).
        await recordAudit("denied", "not_owner")
        return { kind: "not-found" }
      }

      const decision = await access.authorize({
        organizationId: organizationId,
        actor: query.actor,
        action: OPERATION_READ_ACTION,
        resource: {
          type: "operation",
          organizationId: organizationId,
          id: operationId,
          actorKey: operation.actorKey,
        },
      })
      if (!decision.allowed) {
        await recordAudit("denied", decision.reason)
        if (decision.reason === "not_owner" || decision.reason === "organization_mismatch") {
          return { kind: "not-found" }
        }
        return { kind: "denied", reason: decision.reason }
      }
      await recordAudit("allowed", null)
      return { kind: "found", operation }
    })
  }
