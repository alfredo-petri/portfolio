import { drizzle } from "drizzle-orm/node-postgres"
import { describe, expect, it } from "vitest"

import { setupTestDatabase } from "../testing/test-database.ts"
import { createGrantReader, insertGrant, revokeGrant } from "./access.ts"

describe("grant lock barrier (I7)", () => {
  const database = setupTestDatabase()

  it("a revocation waits for an authorization transaction holding FOR SHARE", async () => {
    const organizationId = await database.createOrganization()
    const db = drizzle({ client: database.pool })
    const userId = "user-barrier"
    const grantId = await insertGrant(db, {
      organizationId,
      userId,
      role: "admin",
      locales: ["pt-BR"],
      grantedBy: null,
    })

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let hasLock!: () => void
    const locked = new Promise<void>((resolve) => {
      hasLock = resolve
    })
    const authorizing = db.transaction(async (tx) => {
      const grants = await createGrantReader(tx).findForUser(organizationId, userId)
      hasLock()
      await gate
      return grants
    })
    await locked

    let revoked = false
    const revoking = revokeGrant(db, organizationId, grantId, new Date()).then(() => {
      revoked = true
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(revoked).toBe(false)

    release()
    expect(await authorizing).toHaveLength(1)
    await revoking
    expect(revoked).toBe(true)
    const row = await database.pool.query(
      "select revoked_at is not null as revoked from app.access_grant where id = $1",
      [grantId]
    )
    expect(row.rows).toEqual([{ revoked: true }])

    const afterRevoke = await createGrantReader(db).findForUser(organizationId, userId)
    expect(afterRevoke[0]?.revokedAt).not.toBeNull()
  })
})
