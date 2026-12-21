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

  it("replaces an expired or revoked owner grant instead of treating it as active", async () => {
    const db = drizzle({ client: database.pool })
    const input = {
      organizationId: null,
      organizationName: "Example Portfolio",
      email: "owner-expiry@example.com",
      name: "Example Owner",
    }
    const first = await bootstrapOwner(db, input)
    await database.pool.query(
      "update app.access_grant set expires_at = now() - interval '1 minute' where organization_id = $1",
      [first.organizationId]
    )
    const second = await bootstrapOwner(db, { ...input, organizationId: first.organizationId })
    expect(second.created).toBe(true)
    expect(second.grantId).not.toBe(first.grantId)

    await database.pool.query(
      "update app.access_grant set revoked_at = now() where organization_id = $1",
      [first.organizationId]
    )
    const third = await bootstrapOwner(db, { ...input, organizationId: first.organizationId })
    expect(third.created).toBe(true)
    const active = await database.pool.query(
      "select count(*)::int as total from app.access_grant where organization_id = $1 and revoked_at is null and (expires_at is null or expires_at > now())",
      [first.organizationId]
    )
    expect(active.rows).toEqual([{ total: 1 }])
  })

  // Pending principal decision: should the CLI require PORTFOLIO_ORGANIZATION_ID?
  it.skip("is idempotent when the organization id is omitted (awaits decision on CLI requirement)", async () => {
    const db = drizzle({ client: database.pool })
    const input = {
      organizationId: null,
      organizationName: "Example Portfolio Semantics",
      email: "owner-omitted@example.com",
      name: "Example Owner",
    }
    const first = await bootstrapOwner(db, input)
    const second = await bootstrapOwner(db, input)
    expect(second.organizationId).toBe(first.organizationId)
    expect(second.created).toBe(false)
    const organizations = await database.pool.query(
      "select count(*)::int as total from app.organization where name = $1",
      [input.organizationName]
    )
    expect(organizations.rows).toEqual([{ total: 1 }])
  })
})
