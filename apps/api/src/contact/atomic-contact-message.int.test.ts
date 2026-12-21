import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

import { useTestApp } from "../../test/use-test-app.ts"

describe("POST /v1/contact-messages atomicity (CA6)", () => {
  const harness = useTestApp({
    decorateJobs: () => ({
      enqueue: async () => {
        throw new Error("queue unavailable")
      },
    }),
  })

  it("rolls back the message, operation and event when the notify job cannot be enqueued", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": randomUUID() },
      payload: {
        name: "Example Person",
        email: "person@example.com",
        message: "Hello, I would like to talk about a project.",
        locale: "en",
      },
    })

    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({ error: { code: "unavailable" } })
    expect(await harness.countRows("app.contact_message")).toBe(0)
    expect(await harness.countRows("app.operation")).toBe(0)
    expect(await harness.countRows("app.domain_event")).toBe(0)
    expect(await harness.countRows("pgboss.job")).toBe(0)
  })
})
