import { createHmac, randomUUID } from "node:crypto"

import type { FastifyInstance } from "fastify"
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
  })

  afterAll(async () => {
    await other?.close()
    await otherContext?.close()
  })

  it("refuses the 6th submission of a client whichever instance receives it", async () => {
    const statuses: number[] = []
    for (let index = 0; index < 6; index++) {
      const app = index % 2 === 0 ? harness.app : other
      statuses.push((await submitTo(app, "192.0.2.10")).statusCode)
    }

    expect(statuses).toEqual([202, 202, 202, 202, 202, 429])
    expect(await harness.countRows("app.contact_message")).toBe(5)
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

  it("deletes expired counts at startup and every 20 seconds without traffic", async () => {
    const { pool } = harness.database
    const addCount = (digit: string, expiresIn: string) =>
      pool.query(
        `insert into app.contact_rate_limit (client_key, hits, expires_at)
          values ($1, 5, now() + $2::interval)`,
        [digit.repeat(64), expiresIn]
      )
    const remaining = async () => {
      const { rows } = await pool.query<{ digit: string }>(
        `select left(client_key, 1) as digit from app.contact_rate_limit
          where client_key ~ '^(.)\\1{63}$' order by 1`
      )
      return rows.map((row) => row.digit).join("")
    }
    // vi.waitFor would advance the fake interval on every attempt.
    const waitForRemaining = (digits: string) =>
      waitFor(async () => ((await remaining()) === digits ? true : undefined), 5_000)

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const context = await createApiContext(harness.context.config, {
      telemetry: { logLevel: "silent" },
    })
    const app = await buildApp(context)
    try {
      await addCount("a", "-1 second")
      await addCount("b", "10 minutes")
      await app.ready()
      await waitForRemaining("b")

      await addCount("c", "-1 second")
      vi.advanceTimersByTime(19_999)
      expect(await remaining()).toBe("bc")
      vi.advanceTimersByTime(1)
      await waitForRemaining("b")

      await app.close()
      await addCount("d", "-1 second")
      vi.advanceTimersByTime(60_000)
      expect(await context.close()).toBe(true)
      expect(await remaining()).toBe("bd")
    } finally {
      await app.close()
      vi.useRealTimers()
      await context.close()
    }
  })
})
