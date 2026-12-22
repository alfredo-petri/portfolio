import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

import { CONTACT_RATE_LIMIT } from "../config.ts"
import { setupTestApp } from "../../test/test-app.ts"

const valid = {
  name: "Example Person",
  email: "person@example.com",
  message: "Hello, I would like to talk about a project.",
  locale: "en",
}

describe("POST /v1/contact-messages rate limit (CA7)", () => {
  const harness = setupTestApp({}, { contactRateLimit: CONTACT_RATE_LIMIT })

  const submit = (remoteAddress: string, key: string = randomUUID()) =>
    harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      remoteAddress,
      headers: { "idempotency-key": key },
      payload: valid,
    })

  const effects = async () => ({
    messages: await harness.countRows("app.contact_message"),
    operations: await harness.countRows("app.operation"),
    events: await harness.countRows("app.domain_event"),
    jobs: await harness.countRows("pgboss.job"),
  })

  it("uses the approved limit of 5 submissions every 10 minutes", () => {
    expect(CONTACT_RATE_LIMIT).toEqual({ max: 5, windowMs: 10 * 60 * 1000 })
  })

  it("answers 429 with Retry-After above the limit without storing anything, per client", async () => {
    const accepted = []
    for (let index = 0; index < 5; index++) accepted.push(await submit("192.0.2.10"))
    expect(accepted.map((response) => response.statusCode)).toEqual([202, 202, 202, 202, 202])
    const before = await effects()

    const limited = await submit("192.0.2.10")

    expect(limited.statusCode).toBe(429)
    expect(limited.json()).toEqual({ error: { code: "rate_limited" } })
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0)
    expect(limited.body).not.toContain("192.0.2.10")
    expect(await effects()).toEqual(before)

    const otherClient = await submit("192.0.2.20")
    expect(otherClient.statusCode).toBe(202)
  })

  it("counts idempotent replays toward the limit", async () => {
    const key = randomUUID()
    const responses = []
    for (let index = 0; index < 5; index++) responses.push(await submit("192.0.2.30", key))
    expect(responses.map((response) => response.statusCode)).toEqual([202, 202, 202, 202, 202])
    expect(
      responses.filter((response) => response.headers["idempotent-replayed"] === "true")
    ).toHaveLength(4)

    const limited = await submit("192.0.2.30", key)

    expect(limited.statusCode).toBe(429)
    expect(limited.json()).toEqual({ error: { code: "rate_limited" } })
  })
})
