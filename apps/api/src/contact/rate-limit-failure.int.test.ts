import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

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

  const NOTHING = { messages: 0, operations: 0, events: 0, jobs: 0 }

  it("answers 503 without any effect when the store fails", async () => {
    await harness.database.pool.query("alter table app.contact_rate_limit rename to unavailable")
    try {
      const response = await submit()

      expect(response.statusCode).toBe(503)
      expect(response.json()).toEqual({ error: { code: "unavailable" } })
      expect(await effects()).toEqual(NOTHING)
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

  it("answers 503 within the time limit when the store does not respond", async () => {
    const holder = await harness.database.pool.connect()
    try {
      await holder.query("begin")
      await holder.query("lock table app.contact_rate_limit in access exclusive mode")
      const started = performance.now()

      const response = await submit()

      expect(response.statusCode).toBe(503)
      expect(performance.now() - started).toBeLessThan(4_000)
      expect(await effects()).toEqual(NOTHING)
    } finally {
      await holder.query("rollback")
      holder.release()
    }
    expect((await submit()).statusCode).toBe(202)
  })
})
