import { and, eq, gt, isNull, or, sql } from "drizzle-orm"

import { canonicalUuid, uuidv7 } from "@portfolio/shared-kernel"

import { insertGrant, lockOrganization } from "./adapters/access.ts"
import type { Database } from "./adapters/unit-of-work.ts"
import { accessGrant, organization } from "./schema/app.ts"
import { user } from "./schema/auth.ts"

export type BootstrapOwnerInput = {
  organizationId: string
  organizationName: string
  email: string
  name: string
}

export type BootstrapOwnerResult = {
  organizationId: string
  userId: string
  grantId: string
  created: boolean
}

// Another user holds the active owner grant. Carries grant ids only, so it is safe to print.
export class ActiveOwnerError extends Error {
  readonly grantIds: readonly string[]
  constructor(grantIds: readonly string[]) {
    super("Another owner grant is active")
    this.name = "ActiveOwnerError"
    this.grantIds = grantIds
  }
}

// Prepares the single initial organization and its owner. Sign-up stays closed: GitHub sign-in
// links to this user by email. Running it again changes nothing, and another email is refused
// before any write while an owner grant is active (P2-OP-02).
export const bootstrapOwner = (
  db: Database,
  input: BootstrapOwnerInput
): Promise<BootstrapOwnerResult> => {
  // D-025: the organization id must come from configuration (same id as the API).
  const organizationId = canonicalUuid(input.organizationId)
  if (!organizationId) {
    return Promise.reject(new Error("organizationId must be a UUID (PORTFOLIO_ORGANIZATION_ID)"))
  }
  return db.transaction(async (tx) => {
    await tx
      .insert(organization)
      .values({ id: organizationId, name: input.organizationName })
      .onConflictDoNothing()
    // Serializes bootstrap and revocation for the organization before checking the grants.
    await lockOrganization(tx, organizationId)

    const email = input.email.trim().toLowerCase()
    const [existing] = await tx.select({ id: user.id }).from(user).where(eq(user.email, email))
    const active = await tx
      .select({ id: accessGrant.id, userId: accessGrant.userId })
      .from(accessGrant)
      .where(
        and(
          eq(accessGrant.organizationId, organizationId),
          eq(accessGrant.role, "owner"),
          isNull(accessGrant.revokedAt),
          or(isNull(accessGrant.expiresAt), gt(accessGrant.expiresAt, sql`now()`))
        )
      )
      .orderBy(accessGrant.id)
    const others = active.filter((grant) => grant.userId !== existing?.id)
    if (others.length > 0) throw new ActiveOwnerError(others.map((grant) => grant.id))
    if (existing && active[0]) {
      return { organizationId, userId: existing.id, grantId: active[0].id, created: false }
    }

    await tx
      .insert(user)
      .values({ id: uuidv7(), name: input.name, email, emailVerified: true })
      .onConflictDoNothing({ target: user.email })
    const [owner] = await tx.select({ id: user.id }).from(user).where(eq(user.email, email))
    if (!owner) throw new Error("The owner user could not be created")

    const grantId = await insertGrant(tx, {
      organizationId,
      userId: owner.id,
      role: "owner",
      locales: "all",
      grantedBy: "bootstrap",
    })
    return { organizationId, userId: owner.id, grantId, created: true }
  })
}
