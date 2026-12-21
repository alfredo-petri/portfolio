import { and, eq, gt, isNull, or, sql } from "drizzle-orm"

import { uuidv7 } from "@portfolio/shared-kernel"

import { insertGrant } from "./adapters/access.ts"
import type { Database } from "./adapters/unit-of-work.ts"
import { accessGrant, organization } from "./schema/app.ts"
import { user } from "./schema/auth.ts"

export type BootstrapOwnerInput = {
  organizationId: string | null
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

// Prepares the single initial organization and its owner. Sign-up stays closed: GitHub sign-in
// links to this user by email. Running it again changes nothing.
export const bootstrapOwner = (
  db: Database,
  input: BootstrapOwnerInput
): Promise<BootstrapOwnerResult> =>
  db.transaction(async (tx) => {
    const organizationId = input.organizationId ?? uuidv7()
    await tx
      .insert(organization)
      .values({ id: organizationId, name: input.organizationName })
      .onConflictDoNothing()

    const email = input.email.trim().toLowerCase()
    await tx
      .insert(user)
      .values({ id: uuidv7(), name: input.name, email, emailVerified: true })
      .onConflictDoNothing({ target: user.email })
    const [owner] = await tx.select({ id: user.id }).from(user).where(eq(user.email, email))
    if (!owner) throw new Error("The owner user could not be created")

    const [active] = await tx
      .select({ id: accessGrant.id })
      .from(accessGrant)
      .where(
        and(
          eq(accessGrant.organizationId, organizationId),
          eq(accessGrant.userId, owner.id),
          eq(accessGrant.role, "owner"),
          isNull(accessGrant.revokedAt),
          or(isNull(accessGrant.expiresAt), gt(accessGrant.expiresAt, sql`now()`))
        )
      )
    if (active) return { organizationId, userId: owner.id, grantId: active.id, created: false }

    const grantId = await insertGrant(tx, {
      organizationId,
      userId: owner.id,
      role: "owner",
      locales: "all",
      grantedBy: "bootstrap",
    })
    return { organizationId, userId: owner.id, grantId, created: true }
  })
