import { randomUUID } from "node:crypto"

import { beforeAll, describe, expect, it } from "vitest"

import { setupTestApp } from "../../test/test-app.ts"

describe("POST /v1/contact-messages atomicity (CA6)", () => {
  const harness = setupTestApp()

  // Completing the operation is the last write, after the job was stored. The failure happens there,
  // on the main transaction, so a job sent through another connection would survive it.
  beforeAll(async () => {
    await harness.database.pool.query(`
      create function public.fail_completion() returns trigger language plpgsql as
      $$ begin raise exception 'failure after enqueue'; end $$;
      create trigger fail_completion after update on app.operation
        for each row when (new.status = 'succeeded') execute function public.fail_completion();
    `)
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
