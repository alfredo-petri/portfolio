import { and, eq } from "drizzle-orm"

import type { AccessGrant, GrantReader, Role } from "@portfolio/access"
import { isLocale, uuidv7, type AuditLog, type Locale } from "@portfolio/shared-kernel"

import { accessGrant, auditEntry, organization } from "../schema/app.ts"
import type { Database, Transaction } from "./unit-of-work.ts"

const toLocales = (locales: string[] | null): Locale[] | "all" =>
  locales === null ? "all" : locales.filter(isLocale)

// Serializes owner changes (bootstrap and revocation) for one organization, before any grant lock.
// The mode must stay compatible with the key share lock of foreign keys: an authorization holds a
// grant and then writes audit and events, so a stronger lock here would deadlock with it. Returns
// false when the organization does not exist.
export const lockOrganization = async (
  tx: Transaction,
  organizationId: string
): Promise<boolean> => {
  const rows = await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .for("no key update")
  return rows.length > 0
}

// Locks the actor's grants for the rest of the transaction, so a concurrent revocation waits (I7).
export const createGrantReader = (executor: Database | Transaction): GrantReader => ({
  findForUser: async (organizationId, userId) => {
    const rows = await executor
      .select()
      .from(accessGrant)
      .where(and(eq(accessGrant.organizationId, organizationId), eq(accessGrant.userId, userId)))
      .for("share")
    return rows.map(
      (row): AccessGrant => ({
        organizationId: row.organizationId,
        id: row.id,
        userId: row.userId,
        role: row.role as Role,
        locales: toLocales(row.locales),
        expiresAt: row.expiresAt,
        revokedAt: row.revokedAt,
      })
    )
  },
})

export const createAuditLog = (executor: Database | Transaction): AuditLog => ({
  record: async (entry) => {
    const values = { ...entry, id: uuidv7(entry.occurredAt.getTime()) }
    if (entry.operationId === null) {
      await executor.insert(auditEntry).values(values)
      return
    }
    await executor.insert(auditEntry).values(values).onConflictDoNothing()
  },
})

export type NewGrant = {
  organizationId: string
  userId: string
  role: Role
  locales: Locale[] | "all"
  grantedBy: string | null
  expiresAt?: Date | null
}

export const insertGrant = async (
  executor: Database | Transaction,
  grant: NewGrant
): Promise<string> => {
  const id = uuidv7()
  await executor.insert(accessGrant).values({
    organizationId: grant.organizationId,
    id,
    userId: grant.userId,
    role: grant.role,
    locales: grant.locales === "all" ? null : grant.locales,
    grantedBy: grant.grantedBy,
    expiresAt: grant.expiresAt ?? null,
  })
  return id
}

export const revokeGrant = async (
  executor: Database | Transaction,
  organizationId: string,
  id: string,
  at: Date
): Promise<void> => {
  await executor
    .update(accessGrant)
    .set({ revokedAt: at })
    .where(and(eq(accessGrant.organizationId, organizationId), eq(accessGrant.id, id)))
}
