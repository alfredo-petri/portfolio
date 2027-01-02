import {
  actorKey,
  type Actor,
  type AuditLog,
  type Clock,
  type UnitOfWork,
} from "@portfolio/shared-kernel"

import {
  decideOwnOperation,
  projectAdminCapabilities,
  type AdminCapability,
} from "./admin-capabilities.ts"
import type { GrantReader } from "./ports.ts"

// The name of the audit entry only: reading the context is not a capability.
const AUDIT_ACTION = "admin-context.read"

export type AdminContextPorts = { grants: GrantReader; audit: AuditLog }

export type ReadAdminContextQuery = {
  organizationId: string
  actor: Extract<Actor, { type: "user" }>
  traceId: string | null
}

export type ReadAdminContextResult =
  | { kind: "found"; capabilities: AdminCapability[] }
  | { kind: "denied" }

// Reads the grants and records the decision in one unit of work: no audit, no answer.
export const readAdminContext =
  ({ unitOfWork, clock }: { unitOfWork: UnitOfWork<AdminContextPorts>; clock: Clock }) =>
  (query: ReadAdminContextQuery): Promise<ReadAdminContextResult> =>
    unitOfWork.run(async ({ grants, audit }) => {
      const found = await grants.findForUser(query.organizationId, query.actor.userId)
      const now = clock.now()
      const decision = decideOwnOperation(query, found, now)
      await audit.record({
        organizationId: query.organizationId,
        actorKey: actorKey(query.actor),
        action: AUDIT_ACTION,
        resourceType: "admin-context",
        resourceId: null,
        decision: decision.allowed ? "allowed" : "denied",
        reason: decision.allowed ? null : decision.reason,
        operationId: null,
        traceId: query.traceId,
        occurredAt: now,
      })
      if (!decision.allowed) return { kind: "denied" }
      return { kind: "found", capabilities: projectAdminCapabilities(query, found, now) }
    })
