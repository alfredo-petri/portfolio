import { drizzle } from "drizzle-orm/node-postgres"
import { describe, expect, it } from "vitest"

import { bootstrapOwner } from "./bootstrap.ts"
import { setupTestDatabase } from "./testing/test-database.ts"

describe("bootstrapOwner (RF11)", () => {
  const database = setupTestDatabase()

  it("creates the organization, the owner and one active owner grant, idempotently", async () => {
    const db = drizzle({ client: database.pool })
    const input = {
      organizationId: null,
      organizationName: "Example Portfolio",
      email: " Owner@Example.com ",
      name: "Example Owner",
    }

    const first = await bootstrapOwner(db, input)
    const second = await bootstrapOwner(db, { ...input, organizationId: first.organizationId })

    expect(first.created).toBe(true)
    expect(second).toEqual({ ...first, created: false })
    const grants = await database.pool.query(
      "select role, locales, revoked_at from app.access_grant where organization_id = $1",
      [first.organizationId]
    )
    expect(grants.rows).toEqual([{ role: "owner", locales: null, revoked_at: null }])
    const users = await database.pool.query("select email from auth.user")
    expect(users.rows).toEqual([{ email: "owner@example.com" }])
  })
})
