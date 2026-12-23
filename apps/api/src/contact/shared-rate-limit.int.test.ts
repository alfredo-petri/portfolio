import { createHmac, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"

import type { FastifyInstance } from "fastify"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { buildApp } from "../app.ts"
import { CONTACT_RATE_LIMIT } from "../config.ts"
import { createApiContext, type ApiContext } from "../context.ts"
import { waitFor } from "../../test/api-process.ts"
import { setupTestApp } from "../../test/test-app.ts"

const SECRET = "test-rate-limit-secret-with-32-characters"

const valid = {
  name: "Example Person",
  email: "person@example.com",
  message: "Hello, I would like to talk about a project.",
  locale: "en",
}

const submitTo = (app: FastifyInstance, remoteAddress: string) =>
  app.inject({
    method: "POST",
    url: "/v1/contact-messages",
    remoteAddress,
    headers: { "idempotency-key": randomUUID() },
    payload: valid,
  })

const addCounts = (pool: pg.Pool, prefix: string, total: number, expiresIn: string) =>
  pool.query(
    `insert into app.contact_rate_limit (client_key, hits, expires_at)
      select $1 || lpad(n::text, 63, '0'), 5, now() + $3::interval from generate_series(1, $2) n`,
    [prefix, total, expiresIn]
  )

// How many of the counts added with each prefix are still there, such as { a: 1 }.
const remainingCounts = async (pool: pg.Pool): Promise<Record<string, number>> => {
  const { rows } = await pool.query<{ prefix: string; total: number }>(
    `select left(client_key, 1) as prefix, count(*)::int as total from app.contact_rate_limit
      where client_key ~ '^[a-f]0{50}' group by 1`
  )
  return Object.fromEntries(rows.map(({ prefix, total }) => [prefix, total]))
}

// vi.waitFor would advance the fake interval on every attempt.
const waitForCounts = (pool: pg.Pool, expected: Record<string, number>) =>
  waitFor(
    async () => (isDeepStrictEqual(await remainingCounts(pool), expected) ? true : undefined),
    5_000
  )

describe("contact rate limit shared by two API instances (D-032, T15, T32)", () => {
  const harness = setupTestApp({
    contactRateLimit: CONTACT_RATE_LIMIT,
    contactRateLimitSecret: SECRET,
  })
  let otherContext: ApiContext
  let other: FastifyInstance

  beforeAll(async () => {
    otherContext = await createApiContext(harness.context.config, {
      telemetry: { logLevel: "silent" },
    })
    other = await buildApp(otherContext)

    // The barrier below counts blocked sessions, so no cleanup may run during the tests: the first
    // one of each instance ends here, and its interval belongs to fake timers that never advance.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    try {
      for (const app of [harness.app, other]) {
        await addCounts(harness.database.pool, "a", 1, "-1 second")
        await app.ready()
        await waitForCounts(harness.database.pool, {})
      }
    } finally {
      vi.useRealTimers()
    }
  })

  afterAll(async () => {
    await other?.close()
    await otherContext?.close()
  })

  it("refuses the 6th submission of a client whichever instance receives it", async () => {
    const before = await harness.countRows("app.contact_message")
    const statuses: number[] = []
    for (let index = 0; index < 6; index++) {
      const app = index % 2 === 0 ? harness.app : other
      statuses.push((await submitTo(app, "192.0.2.10")).statusCode)
    }

    expect(statuses).toEqual([202, 202, 202, 202, 202, 429])
    expect(await harness.countRows("app.contact_message")).toBe(before + 5)
  })

  // The lock lets reads through and stops every write, so all submissions reach the count together.
  const submitTogether = async (remoteAddress: string, perInstance: number) => {
    const holder = await harness.database.pool.connect()
    try {
      await holder.query("begin")
      await holder.query("lock table app.contact_rate_limit in exclusive mode")
      const responses = [harness.app, other].flatMap((app) =>
        Array.from({ length: perInstance }, () => submitTo(app, remoteAddress))
      )
      const settled = Promise.all(responses)
      await harness.database.waitForBlocked(perInstance * 2)
      await holder.query("commit")
      return (await settled).map((response) => response.statusCode).sort()
    } finally {
      await holder.query("rollback").catch(() => undefined)
      holder.release()
    }
  }

  it("never admits more than the limit when submissions arrive together", async () => {
    const before = await harness.countRows("app.contact_message")

    const firstWindow = await submitTogether("192.0.2.20", 6)
    expect(firstWindow).toEqual([...Array(5).fill(202), ...Array(7).fill(429)])

    expect(await submitTogether("192.0.2.20", 3)).toEqual(Array(6).fill(429))
    expect(await harness.countRows("app.contact_message")).toBe(before + 5)

    // The same race when the window has ended and its row is still there.
    await harness.database.pool.query(
      "update app.contact_rate_limit set expires_at = now() - interval '1 second'"
    )
    expect(await submitTogether("192.0.2.20", 6)).toEqual(firstWindow)
    expect(await harness.countRows("app.contact_message")).toBe(before + 10)
  })

  it("stores only the derived key and groups IPv6 clients by /64", async () => {
    const derive = (client: string) => createHmac("sha256", SECRET).update(client).digest("hex")
    const hits = async (client: string) => {
      const { rows } = await harness.database.pool.query<{ hits: number }>(
        "select hits from app.contact_rate_limit where client_key = $1",
        [derive(client)]
      )
      return rows[0]?.hits
    }

    await submitTo(harness.app, "192.0.2.30")
    await submitTo(harness.app, "2001:db8:1:2::1")
    await submitTo(other, "2001:db8:1:2:ffff::2")

    expect(await hits("192.0.2.30")).toBe(1)
    expect(await hits("2001:db8:1:2::")).toBe(2)
    const { rows } = await harness.database.pool.query<{ row: string }>(
      "select contact_rate_limit::text as row from app.contact_rate_limit"
    )
    expect(rows.map(({ row }) => row).join()).not.toMatch(/192\.0\.2|2001:db8/)
  })

  it("restarts the counts when the secret changes", async () => {
    const context = await createApiContext(
      { ...harness.context.config, contactRateLimitSecret: `rotated-${SECRET}` },
      { telemetry: { logLevel: "silent" } }
    )
    const rotated = await buildApp(context)
    try {
      for (let index = 0; index < 6; index++) await submitTo(harness.app, "192.0.2.40")
      expect((await submitTo(other, "192.0.2.40")).statusCode).toBe(429)
      expect((await submitTo(rotated, "192.0.2.40")).statusCode).toBe(202)
    } finally {
      await rotated.close()
      await context.close()
    }
  })
})

describe("contact rate limit cleanup that fails (D-032)", () => {
  const logs: string[] = []
  const harness = setupTestApp(
    { contactRateLimit: CONTACT_RATE_LIMIT, contactRateLimitSecret: SECRET },
    { logLevel: "info", logDestination: { write: (line) => void logs.push(line) } }
  )
  const failures = () =>
    logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === "contact.rate-limit-cleanup-failed")

  it("reports the failure without data and deletes the counts on the next run", async () => {
    const { pool } = harness.database
    await addCounts(pool, "e", 1, "-1 second")
    await pool.query("alter table app.contact_rate_limit rename to unavailable")
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    try {
      await harness.app.ready()
      await waitFor(async () => (failures().length > 0 ? true : undefined), 5_000)
      await pool.query("alter table app.unavailable rename to contact_rate_limit")
      expect(await remainingCounts(pool)).toEqual({ e: 1 })

      vi.advanceTimersByTime(20_000)
      await waitForCounts(pool, {})
    } finally {
      vi.useRealTimers()
    }
    expect(failures()).toEqual([
      expect.objectContaining({
        error_code: "42P01",
        trace_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        msg: "expired rate limit counts were not deleted",
      }),
    ])
    expect(logs.join("")).not.toMatch(/delete from|e0{20}/)
  })
})

describe("contact rate limit cleanup (D-032)", () => {
  const harness = setupTestApp({
    contactRateLimit: CONTACT_RATE_LIMIT,
    contactRateLimitSecret: SECRET,
  })

  it("deletes every expired count at startup and every 20 seconds without traffic", async () => {
    const { app, context, database } = harness
    const { pool } = database
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    try {
      // More than one batch.
      await addCounts(pool, "a", 2_500, "-1 second")
      await addCounts(pool, "b", 1, "10 minutes")
      await app.ready()
      await waitForCounts(pool, { b: 1 })

      await addCounts(pool, "c", 1, "-1 second")
      vi.advanceTimersByTime(19_999)
      expect(await remainingCounts(pool)).toEqual({ b: 1, c: 1 })
      vi.advanceTimersByTime(1)
      await waitForCounts(pool, { b: 1 })

      await app.close()
      await addCounts(pool, "d", 1, "-1 second")
      vi.advanceTimersByTime(60_000)
      expect(await context.close()).toBe(true)
      expect(await remainingCounts(pool)).toEqual({ b: 1, d: 1 })
    } finally {
      vi.useRealTimers()
    }
  })
})
