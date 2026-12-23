import { randomUUID } from "node:crypto"

import { beforeEach, describe, expect, it } from "vitest"

import { CONTACT_RATE_LIMIT } from "../config.ts"
import { setupTestApp } from "../../test/test-app.ts"

const CLIENT = "192.0.2.77"

describe("contact submission while the shared rate limit is unavailable (D-032)", () => {
  const logs: string[] = []
  const harness = setupTestApp(
    {
      contactRateLimit: CONTACT_RATE_LIMIT,
      contactRateLimitSecret: "test-rate-limit-secret-with-32-characters",
    },
    { logLevel: "info", logDestination: { write: (line) => void logs.push(line) } }
  )

  const submit = () =>
    harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      remoteAddress: CLIENT,
      headers: { "idempotency-key": randomUUID() },
      payload: {
        name: "Example Person",
        email: "person@example.com",
        message: "Hello, I would like to talk about a project.",
        locale: "en",
      },
    })

  const effects = async () => ({
    messages: await harness.countRows("app.contact_message"),
    operations: await harness.countRows("app.operation"),
    events: await harness.countRows("app.domain_event"),
    jobs: await harness.countRows("pgboss.job"),
  })

  beforeEach(async () => {
    logs.length = 0
    await harness.database.pool.query("delete from app.contact_rate_limit")
  })

  it("answers 503 without any effect when the store fails", async () => {
    const before = await effects()
    await harness.database.pool.query("alter table app.contact_rate_limit rename to unavailable")
    try {
      const response = await submit()

      expect(response.statusCode).toBe(503)
      expect(response.json()).toEqual({ error: { code: "unavailable" } })
      expect(await effects()).toEqual(before)
    } finally {
      await harness.database.pool.query("alter table app.unavailable rename to contact_rate_limit")
    }
    const failure = logs.map((line) => JSON.parse(line)).find((entry) => entry.reason)
    expect(failure).toMatchObject({
      event: "contact.rate-limit-unavailable",
      reason: "store_failed",
      error_code: "42P01",
      trace_id: expect.stringMatching(/^[0-9a-f]{32}$/),
    })
    expect(logs.join("")).not.toContain(CLIENT)
    expect(logs.join("")).not.toMatch(/insert into|unavailable rename/)
  })

  it("refuses in about 2 s while the table is locked and leaves nothing waiting or counted", async () => {
    const { pool } = harness.database
    const waiting = async () => {
      const { rows } = await pool.query<{ total: number }>(
        `select count(*)::int as total from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`
      )
      return rows[0]?.total
    }
    expect((await submit()).statusCode).toBe(202)
    const accepted = await effects()

    const holder = await pool.connect()
    try {
      await holder.query("begin")
      await holder.query("lock table app.contact_rate_limit in access exclusive mode")
      const started = performance.now()

      // More submissions than connections in the pool: the last ones also wait for a connection.
      const responses = await Promise.all(Array.from({ length: 15 }, submit))

      expect(responses.map((response) => response.statusCode)).toEqual(Array(15).fill(503))
      expect(performance.now() - started).toBeLessThan(3_500)
      expect(await waiting()).toBe(0)
      expect(await effects()).toEqual(accepted)
    } finally {
      await holder.query("rollback")
      holder.release()
    }

    expect((await submit()).statusCode).toBe(202)
    const counted = await pool.query("select hits from app.contact_rate_limit")
    expect(counted.rows).toEqual([{ hits: 2 }])
  })
})
