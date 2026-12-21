import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

import { CONTACT_RATE_LIMIT } from "../config.ts"
import { useTestApp } from "../../test/use-test-app.ts"

const valid = {
  name: "Example Person",
  email: "person@example.com",
  message: "Hello, I would like to talk about a project.",
  locale: "en",
}

describe("POST /v1/contact-messages rate limit (CA7)", () => {
  const harness = useTestApp({}, { contactRateLimit: CONTACT_RATE_LIMIT })

  const submit = (remoteAddress: string) =>
    harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      remoteAddress,
      headers: { "idempotency-key": randomUUID() },
      payload: valid,
    })

  it("uses the approved limit of 5 submissions every 10 minutes", () => {
    expect(CONTACT_RATE_LIMIT).toEqual({ max: 5, windowMs: 10 * 60 * 1000 })
  })

  it("answers 429 with Retry-After above the limit without storing anything, per client", async () => {
    const accepted = []
    for (let index = 0; index < 5; index++) accepted.push(await submit("192.0.2.10"))
    expect(accepted.map((response) => response.statusCode)).toEqual([202, 202, 202, 202, 202])
    const before = await harness.countRows("app.contact_message")

    const limited = await submit("192.0.2.10")

    expect(limited.statusCode).toBe(429)
    expect(limited.json()).toEqual({ error: { code: "rate_limited" } })
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0)
    expect(limited.body).not.toContain("192.0.2.10")
    expect(await harness.countRows("app.contact_message")).toBe(before)

    const otherClient = await submit("192.0.2.20")
    expect(otherClient.statusCode).toBe(202)
  })
})
