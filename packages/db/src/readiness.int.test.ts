import { createServer, type Server, type Socket } from "node:net"

import pg from "pg"
import { PgBoss } from "pg-boss"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { PGBOSS_SCHEMA } from "./queues.ts"
import { isDatabaseReady } from "./readiness.ts"
import { useTestDatabase } from "./testing/use-test-database.ts"

describe("isDatabaseReady", () => {
  const database = useTestDatabase()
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
})
