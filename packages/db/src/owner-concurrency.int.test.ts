import { randomUUID } from "node:crypto"

import { drizzle } from "drizzle-orm/node-postgres"
import type pg from "pg"
import { describe, expect, it } from "vitest"

import { createAccessPolicy } from "@portfolio/access"
import { uuidv7 } from "@portfolio/shared-kernel"

import { createAuditLog, createGrantReader } from "./adapters/access.ts"
import { ActiveOwnerError, bootstrapOwner } from "./bootstrap.ts"
import { createDatabase } from "./database.ts"
import { revokeAccessGrant } from "./revoke-grant.ts"
import { setupTestDatabase } from "./testing/test-database.ts"

const clock = { now: () => new Date() }

describe("single owner under concurrency (P2-OP-02)", () => {
  const database = setupTestDatabase()

  const ownerInput = (organizationId: string, label: string) => ({
    organizationId,
    organizationName: "Concurrent Portfolio",
    email: `${label}-${organizationId}@example.com`,
    name: `Example ${label}`,
  })

  // Runs `work` while another session holds the organization row, then releases it. The mode lets
  // foreign keys through (key share), so only an explicit organization lock waits behind it.
  const behindOrganizationLock = async (
    organizationId: string,
    work: (holder: pg.PoolClient) => Promise<void>
  ) => {
    const holder = await database.pool.connect()
    try {
      await holder.query("begin")
      await holder.query("select 1 from app.organization where id = $1 for no key update", [
        organizationId,
      ])
      await work(holder)
      await holder.query("commit")
    } finally {
      await holder.query("rollback").catch(() => undefined)
      holder.release()
    }
  }

  const activeOwners = async (organizationId: string) => {
    const { rows } = await database.pool.query<{ email: string }>(
      `select u.email from app.access_grant g join auth.user u on u.id = g.user_id
        where g.organization_id = $1 and g.role = 'owner' and g.revoked_at is null
          and (g.expires_at is null or g.expires_at > now())`,
      [organizationId]
    )
    return rows.map((row) => row.email)
  }

  it("lets exactly one of two concurrent bootstraps with different emails win", async () => {
    const db = createDatabase({ client: database.pool })
    const organizationId = await database.createOrganization()
    const left = ownerInput(organizationId, "left")
    const right = ownerInput(organizationId, "right")
    let runs!: Promise<PromiseSettledResult<unknown>[]>

    await behindOrganizationLock(organizationId, async () => {
      runs = Promise.allSettled([bootstrapOwner(db, left), bootstrapOwner(db, right)])
      await database.waitForBlocked(2)
    })
    const results = await runs

    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"])
    const rejected = results.find((result) => result.status === "rejected")
    expect(rejected?.reason).toBeInstanceOf(ActiveOwnerError)
    const winner = results[0]?.status === "fulfilled" ? left : right
    const loser = winner === left ? right : left
    expect(await activeOwners(organizationId)).toEqual([winner.email])
    const users = await database.pool.query("select 1 from auth.user where email = $1", [
      loser.email,
    ])
    expect(users.rowCount).toBe(0)
  })

  it("keeps one owner when two bootstraps race to create the organization", async () => {
    const db = createDatabase({ client: database.pool })
    const organizationId = uuidv7()
    const holder = await database.pool.connect()
    let runs!: Promise<PromiseSettledResult<unknown>[]>
    try {
      await holder.query("begin")
      await holder.query("insert into app.organization (id, name) values ($1, 'Pending')", [
        organizationId,
      ])
      runs = Promise.allSettled([
        bootstrapOwner(db, ownerInput(organizationId, "left")),
        bootstrapOwner(db, ownerInput(organizationId, "right")),
      ])
      await database.waitForBlocked(2)
    } finally {
      await holder.query("rollback")
      holder.release()
    }

    const results = await runs
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"])
    expect(await activeOwners(organizationId)).toHaveLength(1)
  })

  it("replaces the owner when the revocation is ahead of the bootstrap", async () => {
    const db = createDatabase({ client: database.pool })
    const organizationId = await database.createOrganization()
    const first = await bootstrapOwner(db, ownerInput(organizationId, "first"))
    const next = ownerInput(organizationId, "next")
    let revoking!: Promise<unknown>
    let bootstrapping!: Promise<unknown>

    await behindOrganizationLock(organizationId, async () => {
      revoking = revokeAccessGrant(db, { organizationId, grantId: first.grantId })
      await database.waitForBlocked(1)
      bootstrapping = bootstrapOwner(db, next)
      await database.waitForBlocked(2)
    })

    expect(await revoking).toBe("revoked")
    expect(await bootstrapping).toMatchObject({ created: true })
    expect(await activeOwners(organizationId)).toEqual([next.email])
  })

  it("refuses the new owner when the bootstrap is ahead of the revocation", async () => {
    const db = createDatabase({ client: database.pool })
    const organizationId = await database.createOrganization()
    const first = await bootstrapOwner(db, ownerInput(organizationId, "first"))
    const next = ownerInput(organizationId, "next")
    let revoking!: Promise<unknown>
    let bootstrapping!: Promise<PromiseSettledResult<unknown>[]>

    await behindOrganizationLock(organizationId, async () => {
      bootstrapping = Promise.allSettled([bootstrapOwner(db, next)])
      await database.waitForBlocked(1)
      revoking = revokeAccessGrant(db, { organizationId, grantId: first.grantId })
      await database.waitForBlocked(2)
    })

    const [refused] = await bootstrapping
    expect(refused).toMatchObject({ status: "rejected", reason: { grantIds: [first.grantId] } })
    expect(await revoking).toBe("revoked")
    expect(await activeOwners(organizationId)).toEqual([])
    expect(await bootstrapOwner(db, next)).toMatchObject({ created: true })
    expect(await activeOwners(organizationId)).toEqual([next.email])
  })

  it("keeps the revocation waiting for the organization lock without any effect", async () => {
    const db = createDatabase({ client: database.pool })
    const organizationId = await database.createOrganization()
    const owner = await bootstrapOwner(db, ownerInput(organizationId, "first"))
    let revoking!: Promise<unknown>

    await behindOrganizationLock(organizationId, async () => {
      revoking = revokeAccessGrant(db, { organizationId, grantId: owner.grantId })
      await database.waitForBlocked(1)
      const state = await database.pool.query(
        `select revoked_at,
                (select count(*)::int from app.audit_entry where organization_id = $1) as audits
           from app.access_grant where organization_id = $1`,
        [organizationId]
      )
      expect(state.rows).toEqual([{ revoked_at: null, audits: 0 }])
    })

    expect(await revoking).toBe("revoked")
    expect(await activeOwners(organizationId)).toEqual([])
  })

  it("locks the organization before the grant, so authorizations go on meanwhile", async () => {
    const db = createDatabase({ client: database.pool })
    const organizationId = await database.createOrganization()
    const owner = await bootstrapOwner(db, ownerInput(organizationId, "first"))
    let revoking!: Promise<unknown>

    await behindOrganizationLock(organizationId, async () => {
      revoking = revokeAccessGrant(db, { organizationId, grantId: owner.grantId })
      revoking.catch(() => undefined)
      await database.waitForBlocked(1)
      // NOWAIT fails at once if the waiting revocation already holds the grant.
      const grant = await database.pool.query(
        "select id from app.access_grant where organization_id = $1 and id = $2 for share nowait",
        [organizationId, owner.grantId]
      )
      expect(grant.rows).toEqual([{ id: owner.grantId }])
    })

    expect(await revoking).toBe("revoked")
  })

  it("authorizes and audits with one grant query while the organization is locked", async () => {
    const organizationId = await database.createOrganization()
    const owner = await bootstrapOwner(
      createDatabase({ client: database.pool }),
      ownerInput(organizationId, "first")
    )
    const queries: string[] = []
    const db = drizzle({
      client: database.pool,
      logger: { logQuery: (query) => void queries.push(query) },
    })

    await behindOrganizationLock(organizationId, async () => {
      const grants = await createGrantReader(db).findForUser(organizationId, owner.userId)
      expect(grants.map((grant) => grant.id)).toEqual([owner.grantId])
      expect(queries).toHaveLength(1)
      expect(queries[0]).toMatch(/from "app"\."access_grant".* for share$/)
      await createAuditLog(db).record({
        organizationId,
        actorKey: `user:${owner.userId}`,
        action: "operation.read",
        resourceType: "operation",
        resourceId: randomUUID(),
        decision: "allowed",
        reason: null,
        operationId: null,
        traceId: null,
        occurredAt: clock.now(),
      })
    })
  })

  it("does not deadlock with an authorization that audits after locking the grant", async () => {
    const db = createDatabase({ client: database.pool })
    const organizationId = await database.createOrganization()
    const owner = await bootstrapOwner(db, ownerInput(organizationId, "first"))
    const operationId = randomUUID()
    let revoking!: Promise<unknown>

    const decision = await db.transaction(async (tx) => {
      const result = await createAccessPolicy(createGrantReader(tx), clock).authorize({
        organizationId,
        actor: { type: "user", userId: owner.userId },
        action: "operation.read",
        resource: {
          type: "operation",
          organizationId,
          id: operationId,
          actorKey: `user:${owner.userId}`,
        },
      })
      revoking = revokeAccessGrant(db, { organizationId, grantId: owner.grantId })
      revoking.catch(() => undefined)
      await database.waitForBlocked(1)
      // The audit foreign key needs the organization row while the revocation is waiting.
      await createAuditLog(tx).record({
        organizationId,
        actorKey: `user:${owner.userId}`,
        action: "operation.read",
        resourceType: "operation",
        resourceId: operationId,
        decision: "allowed",
        reason: null,
        operationId: null,
        traceId: null,
        occurredAt: clock.now(),
      })
      return result
    })

    expect(decision).toEqual({ allowed: true, grantId: owner.grantId })
    expect(await revoking).toBe("revoked")
    const audit = await database.pool.query(
      "select action from app.audit_entry where organization_id = $1 order by occurred_at",
      [organizationId]
    )
    expect(audit.rows).toEqual([{ action: "operation.read" }, { action: "access-grant.revoke" }])
  })
})
