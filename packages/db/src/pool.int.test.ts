import pg from "pg"
import { describe, expect, it, inject } from "vitest"

import { closePool, listenPoolErrors } from "./pool.ts"
import { cloneDatabase, dropDatabase, uniqueTestDatabaseName } from "./testing/index.ts"
import { setupTestDatabase } from "./testing/test-database.ts"

const waitFor = async <T>(probe: () => T | undefined, timeoutMs = 5_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error("Condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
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
})
