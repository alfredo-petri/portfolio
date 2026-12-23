import { and, eq } from "drizzle-orm"

import { actorKey, canonicalUuid, type Clock } from "@portfolio/shared-kernel"

import { createAuditLog, lockOrganization, revokeGrant } from "./adapters/access.ts"
import type { Database } from "./adapters/unit-of-work.ts"
import { accessGrant } from "./schema/app.ts"

export const REVOKE_GRANT_ACTION = "access-grant.revoke"

export type RevokeAccessGrantInput = { organizationId: string; grantId: string }

export type RevokeAccessGrantResult = "revoked" | "already-revoked" | "not-found"

// Operator revocation (P2-OP-02). Takes the organization lock before the grant, like the
// bootstrap, so both serialize. A grant of another organization is indistinguishable from a
// missing one, and only an effective revocation is audited.
export const revokeAccessGrant = (
  db: Database,
  input: RevokeAccessGrantInput,
  clock: Clock = { now: () => new Date() }
): Promise<RevokeAccessGrantResult> => {
  const organizationId = canonicalUuid(input.organizationId)
  const grantId = canonicalUuid(input.grantId)
  if (!organizationId || !grantId) {
    return Promise.reject(new Error("organizationId and grantId must be UUIDs"))
  }
  return db.transaction(async (tx) => {
    if (!(await lockOrganization(tx, organizationId))) return "not-found"
    const [grant] = await tx
      .select({ revokedAt: accessGrant.revokedAt })
      .from(accessGrant)
      .where(and(eq(accessGrant.organizationId, organizationId), eq(accessGrant.id, grantId)))
      .for("update")
    if (!grant) return "not-found"
    if (grant.revokedAt) return "already-revoked"

    const now = clock.now()
    await revokeGrant(tx, organizationId, grantId, now)
    await createAuditLog(tx).record({
      organizationId,
      actorKey: actorKey({ type: "system", name: "revoke-grant" }),
      action: REVOKE_GRANT_ACTION,
      resourceType: "access-grant",
      resourceId: grantId,
      decision: "allowed",
      reason: "operator_confirmed",
      operationId: null,
      traceId: null,
      occurredAt: now,
    })
    return "revoked"
  })
}
