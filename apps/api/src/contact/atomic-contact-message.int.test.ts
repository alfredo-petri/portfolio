import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

import { setupTestApp } from "../../test/test-app.ts"

describe("POST /v1/contact-messages atomicity (CA6)", () => {
  // The real enqueue runs inside the transaction before the failure, so the job must roll back too.
  const harness = setupTestApp({
    decorateJobs: (jobs) => ({
      enqueue: async (...args) => {
        await jobs.enqueue(...args)
        throw new Error("failure after enqueue")
      },
    }),
  })

  it("rolls back the message, operation, event and the already enqueued job when the transaction fails", async () => {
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
