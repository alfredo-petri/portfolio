import pg from "pg"
import { describe, expect, it, inject } from "vitest"

import { closePool, listenPoolErrors } from "./pool.ts"
import { cloneDatabase, dropDatabase, uniqueTestDatabaseName } from "./testing/index.ts"
import { closeTestDatabase, setupTestDatabase } from "./testing/test-database.ts"

const waitFor = async <T>(probe: () => T | undefined, timeoutMs = 5_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error("Condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const within = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T | "timeout"> => {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const delayClientEnds = (pool: pg.Pool, delayMs: number): void => {
  pool.on("connect", (client) => {
    const originalEnd = client.end.bind(client)
    client.end = ((...args: unknown[]) => {
      const callback = typeof args[0] === "function" ? (args[0] as () => void) : undefined
      setTimeout(() => {
        if (callback) callback()
        else void originalEnd()
      }, delayMs)
    }) as unknown as pg.PoolClient["end"]
  })
}

describe("pool error handling and teardown", () => {
  const database = setupTestDatabase()

  it("reports an idle connection error once and keeps the pool usable", async () => {
    const pool = new pg.Pool({ connectionString: database.url, max: 2 })
    const errors: Error[] = []
    listenPoolErrors(pool, (error) => errors.push(error))
    try {
      const result = await pool.query<{ pid: number }>("select pg_backend_pid() as pid")
      await database.pool.query("select pg_terminate_backend($1)", [result.rows[0]!.pid])
      await waitFor(() => (errors.length >= 1 ? true : undefined))
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(errors).toHaveLength(1)
      expect(errors[0]?.message).toContain("terminating connection")
      expect((await pool.query<{ ok: number }>("select 1 as ok")).rows).toEqual([{ ok: 1 }])
    } finally {
      await closePool(pool)
    }
  })

  it("reports a checked-out connection error once without crashing the process", async () => {
    const pool = new pg.Pool({ connectionString: database.url, max: 2 })
    const errors: Error[] = []
    listenPoolErrors(pool, (error) => errors.push(error))
    try {
      const client = await pool.connect()
      try {
        const pid = await client.query<{ pid: number }>("select pg_backend_pid() as pid")
        await client.query("begin")
        await database.pool.query("select pg_terminate_backend($1)", [pid.rows[0]!.pid])
        await waitFor(() => (errors.length >= 1 ? true : undefined))
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(errors).toHaveLength(1)
      } finally {
        client.release(true)
      }
      expect((await pool.query<{ ok: number }>("select 1 as ok")).rows).toEqual([{ ok: 1 }])
    } finally {
      await closePool(pool)
    }
  })

  it("waits for pool sockets to close before DROP DATABASE, without swallowing query errors", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const template = inject("templateDatabase")
    const name = uniqueTestDatabaseName()
    const url = await cloneDatabase(adminUrl, template, name)
    const pool = new pg.Pool({ connectionString: url, max: 2 })
    const errors: Error[] = []
    listenPoolErrors(pool, (error) => errors.push(error))
    await pool.query("select pg_backend_pid()")
    await expect(pool.query("select * from app.table_that_does_not_exist")).rejects.toThrow()

    await closePool(pool)
    await dropDatabase(adminUrl, name)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(errors).toEqual([])
  })

  it("resolves false within timeout when a checked-out client is never returned", async () => {
    const pool = new pg.Pool({ connectionString: database.url, max: 1 })
    listenPoolErrors(pool, () => undefined)
    const client = await pool.connect()
    try {
      await client.query("select 1")
      const started = performance.now()
      const result = await within(closePool(pool, { timeoutMs: 100 }), 800)
      expect(result).toBe(false)
      expect(performance.now() - started).toBeLessThan(800)
    } finally {
      client.release()
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  })

  it("tracks clients already being removed instead of trusting totalCount", async () => {
    const pool = new pg.Pool({ connectionString: database.url, max: 1 })
    listenPoolErrors(pool, () => undefined)
    delayClientEnds(pool, 300)
    await pool.query("select 1")
    const ending = pool.end()
    expect(pool.totalCount).toBe(0)
    try {
      expect(await within(closePool(pool, { timeoutMs: 30 }), 500)).toBe(false)
      await ending
      expect(await within(closePool(pool, { timeoutMs: 20 }), 500)).toBe(false)
    } finally {
      await ending
      await new Promise((resolve) => setTimeout(resolve, 350))
    }
    expect(await closePool(pool, { timeoutMs: 500 })).toBe(true)
  })

  it("returns true for a pool that is already ended with no remaining clients", async () => {
    const pool = new pg.Pool({ connectionString: database.url, max: 1 })
    listenPoolErrors(pool, () => undefined)
    await pool.query("select 1")
    await pool.end()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await closePool(pool, { timeoutMs: 50 })).toBe(true)
  })

  it("refuses to drop a test database when closePool returns false", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const template = inject("templateDatabase")
    const name = uniqueTestDatabaseName()
    const url = await cloneDatabase(adminUrl, template, name)
    const pool = new pg.Pool({ connectionString: url, max: 1 })
    listenPoolErrors(pool, () => undefined)
    const client = await pool.connect()
    try {
      await expect(closeTestDatabase(adminUrl, name, pool, { timeoutMs: 50 })).rejects.toThrow(
        "Test database pool did not close in time"
      )
      const stillExists = await database.pool.query<{ total: number }>(
        "select count(*)::int as total from pg_database where datname = $1",
        [name]
      )
      expect(stillExists.rows).toEqual([{ total: 1 }])
    } finally {
      client.release(true)
      await within(closePool(pool, { timeoutMs: 500 }), 800)
      await dropDatabase(adminUrl, name)
    }
  })
})
