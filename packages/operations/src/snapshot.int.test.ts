import { randomUUID } from "node:crypto"

import pg from "pg"
import { inject, describe, expect, it } from "vitest"

import { createEmptyDatabase, dropDatabase, uniqueTestDatabaseName } from "@portfolio/db/testing"
import { closePool, listenPoolErrors } from "@portfolio/db"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { PostgresClock } from "./clock.ts"
import { detectEmptyDatabase, openSnapshot, readMigrationsHash } from "./snapshot.ts"

describe("PostgreSQL snapshot and baseline reads (Spec 004, 8.1/13 T13)", () => {
  const database = setupTestDatabase()

  it("reads counts, migration hash, erasure sequence and snapshotAt from one snapshot transaction", async () => {
    const organizationId = await database.createOrganization()
    await database.pool.query(
      `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
          idempotency_key, request_hash, status, created_at)
        values ($1, $2, 'user:owner', 'contact-message.erase', 'contact-message', $3, $4, 'hash',
          'pending', now())`,
      [organizationId, randomUUID(), randomUUID(), randomUUID()]
    )
    await database.pool.query(
      `insert into app.contact_rate_limit (client_key, hits, expires_at)
        values (repeat('a', 64), 3, now() + interval '10 minutes')`
    )
    const before = (await database.pool.query<{ now: Date }>("select clock_timestamp() as now"))
      .rows[0]!.now
    const snapshot = await openSnapshot({
      connectionString: database.backupUrl,
      clock: new PostgresClock(database.pool),
    })
    const after = (await database.pool.query<{ now: Date }>("select clock_timestamp() as now"))
      .rows[0]!.now
    try {
      expect(snapshot.snapshotId).not.toBe("")
      expect(snapshot.snapshotAt.getTime()).toBeGreaterThanOrEqual(before.getTime())
      expect(snapshot.snapshotAt.getTime()).toBeLessThanOrEqual(after.getTime())
      expect(snapshot.counts["app.organization"]).toBe("1")
      expect(snapshot.counts["app.operation"]).toBe("1")
      expect(snapshot.counts["app.erasure_registry"]).toBe("1")
      expect(snapshot.counts["pgboss.queue"]).toMatch(/^[1-9][0-9]*$/)
      expect(Object.hasOwn(snapshot.counts, "app.contact_rate_limit")).toBe(false)
      expect(snapshot.migrationsHash).toMatch(/^[0-9a-f]{32}$/)
      const { rows } = await database.pool.query<{ hash: string }>(
        "select md5(string_agg(hash, ',' order by id)) as hash from drizzle.__drizzle_migrations"
      )
      expect(snapshot.migrationsHash).toBe(rows[0]!.hash)
      const sequence = await database.pool.query<{ sequence: string }>(
        "select coalesce(max(sequence), 0)::text as sequence from app.erasure_registry"
      )
      expect(snapshot.erasureSequence).toBe(sequence.rows[0]!.sequence)
      expect(snapshot.hasErasureRegistry).toBe(true)

      // Written after the snapshot was fixed: it must not appear in this snapshot.
      await database.createOrganization()

      // A second lookup of the snapshot tables is still not affected by the later commit.
      const { rows: orgCount } = await snapshot.client.query<{ count: string }>(
        "select count(*)::text as count from app.organization"
      )
      expect(orgCount[0]!.count).toBe("1")
    } finally {
      await snapshot.commit()
    }
  })

  it("recognises an empty first-deploy database and keeps migrated ones non-empty", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_empty")
    const url = await createEmptyDatabase(adminUrl, name)
    const pool = new pg.Pool({ connectionString: url, max: 1 })
    listenPoolErrors(pool, () => undefined)
    try {
      expect(await detectEmptyDatabase(pool)).toBe(true)
      await pool.query("create schema app")
      expect(await detectEmptyDatabase(pool)).toBe(true)
      await pool.query("create table app.anything (id integer)")
      expect(await detectEmptyDatabase(pool)).toBe(false)
      await pool.query("drop schema app cascade")
      expect(await detectEmptyDatabase(pool)).toBe(true)
      await pool.query(`
        create schema drizzle;
        create table drizzle.__drizzle_migrations (
          id serial primary key, hash text not null, created_at bigint
        );
      `)
      expect(await detectEmptyDatabase(pool)).toBe(true)
      expect(await readMigrationsHash(pool)).toBe("d41d8cd98f00b204e9800998ecf8427e")
      await pool.query("drop schema drizzle cascade")
      expect(await detectEmptyDatabase(database.pool)).toBe(false)
    } finally {
      await closePool(pool)
      await dropDatabase(adminUrl, name)
    }
  })
})
