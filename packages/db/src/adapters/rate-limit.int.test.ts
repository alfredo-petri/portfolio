import { describe, expect, it } from "vitest"

import { setupTestDatabase } from "../testing/test-database.ts"
import { createRateLimitStore } from "./rate-limit.ts"

const WINDOW_MS = 600_000

describe("contact rate limit store (D-032)", () => {
  const database = setupTestDatabase()

  // The window follows the database clock: time passes for a key when its row moves to the past.
  const advance = (clientKey: string, ms: number) =>
    database.pool.query(
      `update app.contact_rate_limit
          set expires_at = expires_at - $2 * interval '1 millisecond' where client_key = $1`,
      [clientKey, ms]
    )

  it("uses a table that is neither logged nor replicated", async () => {
    const { rows } = await database.pool.query(
      `select relname, relpersistence from pg_class
        where relnamespace = 'app'::regnamespace and relkind = 'r' and relpersistence <> 'p'`
    )
    expect(rows).toEqual([{ relname: "contact_rate_limit", relpersistence: "u" }])
  })

  it("keeps the first window until it ends and then ignores the expired count", async () => {
    const store = createRateLimitStore(database.pool)
    const key = "a".repeat(64)

    expect(await store.hit(key, WINDOW_MS)).toEqual({ hits: 1, ttlMs: WINDOW_MS })
    await advance(key, WINDOW_MS - 60_000)
    const last = await store.hit(key, WINDOW_MS)
    expect(last.hits).toBe(2)
    expect(last.ttlMs).toBeGreaterThan(0)
    expect(last.ttlMs).toBeLessThanOrEqual(60_000)

    await advance(key, 60_000)
    expect(await store.hit(key, WINDOW_MS)).toEqual({ hits: 1, ttlMs: WINDOW_MS })
    expect((await store.hit(key, WINDOW_MS)).hits).toBe(2)
  })

  it("deletes only expired counts and does not wait for a row in use", async () => {
    const store = createRateLimitStore(database.pool)
    const [expired, inUse, live] = ["b", "c", "d"].map((digit) => digit.repeat(64)) as [
      string,
      string,
      string,
    ]
    for (const key of [expired, inUse, live]) await store.hit(key, WINDOW_MS)
    await advance(expired, WINDOW_MS)
    await advance(inUse, WINDOW_MS)
    const keys = async () => {
      const { rows } = await database.pool.query<{ client_key: string }>(
        "select client_key from app.contact_rate_limit where client_key = any($1) order by 1",
        [[expired, inUse, live]]
      )
      return rows.map((row) => row.client_key)
    }

    const holder = await database.pool.connect()
    try {
      await holder.query("begin")
      await holder.query("select 1 from app.contact_rate_limit where client_key = $1 for update", [
        inUse,
      ])
      await store.deleteExpired()
      expect(await keys()).toEqual([inUse, live])
    } finally {
      await holder.query("rollback")
      holder.release()
    }

    await store.deleteExpired()
    expect(await keys()).toEqual([live])
  })

  it("refuses to store anything that is not a derived key", async () => {
    const store = createRateLimitStore(database.pool)
    await expect(store.hit("192.0.2.10", WINDOW_MS)).rejects.toMatchObject({ code: "23514" })
  })
})
