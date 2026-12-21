import { createServer, type Server, type Socket } from "node:net"

import pg from "pg"
import { PgBoss } from "pg-boss"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { PGBOSS_SCHEMA } from "./queues.ts"
import { isDatabaseReady } from "./readiness.ts"
import { setupTestDatabase } from "./testing/test-database.ts"

describe("isDatabaseReady", () => {
  const database = setupTestDatabase()
  let boss: PgBoss
  let silentServer: Server
  const sockets = new Set<Socket>()
  let silentPort = 0

  beforeAll(async () => {
    boss = new PgBoss({
      connectionString: database.url,
      schema: PGBOSS_SCHEMA,
      migrate: false,
      supervise: false,
      schedule: false,
      registerInstance: false,
      max: 2,
    })
    boss.on("error", () => undefined)
    await boss.start()

    // Accepts connections and never answers, like a database that stopped responding.
    silentServer = createServer((socket) => {
      sockets.add(socket)
    })
    await new Promise<void>((resolve) => silentServer.listen(0, "127.0.0.1", resolve))
    const address = silentServer.address()
    silentPort = typeof address === "object" && address ? address.port : 0
  })

  afterAll(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => silentServer.close(() => resolve()))
    await boss?.stop({ graceful: false })
  })

  it("is ready against a migrated database", async () => {
    expect(await isDatabaseReady(database.pool, boss)).toBe(true)
  })

  it("gives up within the deadline when the database does not answer", async () => {
    const hanging = new pg.Pool({
      connectionString: `postgres://example:example@127.0.0.1:${silentPort}/example`,
      connectionTimeoutMillis: 60_000,
    })
    hanging.on("error", () => undefined)
    const started = performance.now()

    const ready = await isDatabaseReady(hanging, boss, { timeoutMs: 300 })

    expect(ready).toBe(false)
    expect(performance.now() - started).toBeLessThan(2_000)
    for (const socket of sockets) socket.destroy()
    await hanging.end().catch(() => undefined)
  })

  it("uses a 2 second deadline by default", async () => {
    const hanging = new pg.Pool({
      connectionString: `postgres://example:example@127.0.0.1:${silentPort}/example`,
      connectionTimeoutMillis: 60_000,
    })
    hanging.on("error", () => undefined)
    const started = performance.now()

    expect(await isDatabaseReady(hanging, boss)).toBe(false)

    const elapsed = performance.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(1_900)
    expect(elapsed).toBeLessThan(3_000)
    for (const socket of sockets) socket.destroy()
    await hanging.end().catch(() => undefined)
  })

  it("cancels a blocked readiness query on the server at the deadline", async () => {
    const locker = await database.pool.connect()
    await locker.query("begin")
    await locker.query("lock table drizzle.__drizzle_migrations in access exclusive mode")
    try {
      expect(await isDatabaseReady(database.pool, boss, { timeoutMs: 300 })).toBe(false)
      await new Promise((resolve) => setTimeout(resolve, 300))
      const waiting = await locker.query(
        "select count(*)::int as total from pg_stat_activity where pid <> pg_backend_pid() and datname = current_database() and state = 'active' and query like '%__drizzle_migrations%'"
      )
      expect(waiting.rows).toEqual([{ total: 0 }])
    } finally {
      await locker.query("rollback")
      locker.release()
    }
    expect(await isDatabaseReady(database.pool, boss)).toBe(true)
  })

  it("gives up within the deadline when getQueues never answers", async () => {
    const hangingBoss = {
      getQueues: () => new Promise(() => undefined),
    } as unknown as PgBoss
    const started = performance.now()

    expect(await isDatabaseReady(database.pool, hangingBoss, { timeoutMs: 300 })).toBe(false)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("cancels a blocked queue-existence query at the deadline so probes do not accumulate", async () => {
    const locker = await database.pool.connect()
    await locker.query("begin")
    await locker.query("lock table pgboss.queue in access exclusive mode")
    try {
      expect(await isDatabaseReady(database.pool, boss, { timeoutMs: 300 })).toBe(false)
      await new Promise((resolve) => setTimeout(resolve, 300))
      const waiting = await database.pool.query(
        "select count(*)::int as total from pg_stat_activity where pid <> pg_backend_pid() and datname = current_database() and state = 'active' and query like '%queue%'"
      )
      expect(waiting.rows).toEqual([{ total: 0 }])
    } finally {
      await locker.query("rollback")
      locker.release()
    }
  })
})
