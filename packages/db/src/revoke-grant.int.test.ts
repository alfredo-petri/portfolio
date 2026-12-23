import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

import { createAccessPolicy } from "@portfolio/access"
import { uuidv7 } from "@portfolio/shared-kernel"

import { createGrantReader } from "./adapters/access.ts"
import { bootstrapOwner } from "./bootstrap.ts"
import { createDatabase } from "./database.ts"
import { revokeAccessGrant } from "./revoke-grant.ts"
import { setupTestDatabase } from "./testing/test-database.ts"

const NOW = new Date("2026-12-22T12:00:00.000Z")
const clock = { now: () => NOW }

describe("revokeAccessGrant (P2-OP-02)", () => {
  const database = setupTestDatabase()

  const createOwner = async () => {
    const organizationId = uuidv7()
    const email = `owner-${organizationId}@example.com`
    const owner = await bootstrapOwner(createDatabase({ client: database.pool }), {
      organizationId,
      organizationName: "Example Portfolio",
      email,
      name: "Example Owner",
    })
    return { ...owner, email }
  }

  const snapshot = async (organizationId: string) => {
    const grants = await database.pool.query(
      "select id, revoked_at from app.access_grant where organization_id = $1 order by id",
      [organizationId]
    )
    const audit = await database.pool.query(
      "select * from app.audit_entry where organization_id = $1 order by occurred_at, id",
      [organizationId]
    )
    return { grants: grants.rows, audit: audit.rows }
  }

  it("revokes the grant, audits it without personal data and stops authorizing the owner", async () => {
    const db = createDatabase({ client: database.pool })
    const { organizationId, userId, grantId, email } = await createOwner()
    const authorize = () =>
      createAccessPolicy(createGrantReader(db), clock).authorize({
        organizationId,
        actor: { type: "user", userId },
        action: "contact-message.read",
        resource: { type: "contact-message", organizationId, locale: "en" },
      })
    expect(await authorize()).toEqual({ allowed: true, grantId })

    const result = await revokeAccessGrant(
      db,
      { organizationId: organizationId.toUpperCase(), grantId: grantId.toUpperCase() },
      clock
    )

    expect(result).toBe("revoked")
    expect(await authorize()).toEqual({ allowed: false, reason: "grant_revoked" })
    const state = await snapshot(organizationId)
    expect(state.grants).toEqual([{ id: grantId, revoked_at: NOW }])
    expect(state.audit).toEqual([
      {
        organization_id: organizationId,
        id: expect.any(String),
        actor_key: "system:revoke-grant",
        action: "access-grant.revoke",
        resource_type: "access-grant",
        resource_id: grantId,
        decision: "allowed",
        reason: "operator_confirmed",
        operation_id: null,
        trace_id: null,
        occurred_at: NOW,
      },
    ])
    expect(JSON.stringify(state.audit)).not.toContain(email)
    expect(JSON.stringify(state.audit)).not.toContain(userId)
  })

  it("keeps the first revocation and adds no audit when it runs again", async () => {
    const db = createDatabase({ client: database.pool })
    const { organizationId, grantId } = await createOwner()
    await revokeAccessGrant(db, { organizationId, grantId }, clock)
    const before = await snapshot(organizationId)

    expect(await revokeAccessGrant(db, { organizationId, grantId })).toBe("already-revoked")

    expect(await snapshot(organizationId)).toEqual(before)
  })

  it("changes nothing for a missing grant, another organization or an invalid id", async () => {
    const db = createDatabase({ client: database.pool })
    const own = await createOwner()
    const other = await createOwner()
    const { organizationId } = own
    const before = [await snapshot(organizationId), await snapshot(other.organizationId)]

    expect(await revokeAccessGrant(db, { organizationId, grantId: randomUUID() })).toBe("not-found")
    expect(await revokeAccessGrant(db, { organizationId, grantId: other.grantId })).toBe(
      "not-found"
    )
    expect(
      await revokeAccessGrant(db, { organizationId: randomUUID(), grantId: own.grantId })
    ).toBe("not-found")
    await expect(revokeAccessGrant(db, { organizationId, grantId: "not-a-uuid" })).rejects.toThrow(
      "must be UUIDs"
    )

    expect([await snapshot(organizationId), await snapshot(other.organizationId)]).toEqual(before)
  })
})
