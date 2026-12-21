import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

import { WEB_ORIGIN, setupTestApp } from "../../test/test-app.ts"

const submitPayload = {
  name: "Example Person",
  email: "person@example.com",
  message: "Hello, I would like to talk about a project.",
  locale: "en",
}

describe("administrative guards apply to the registered route scope", () => {
  const harness = setupTestApp()

  const submit = async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": randomUUID() },
      payload: submitPayload,
    })
    return response.json<{ id: string }>().id
  }

  it("rejects a state change from a disallowed origin even with an encoded equivalent URL", async () => {
    const messageId = await submit()
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    const before = {
      operations: await harness.countRows("app.operation"),
      events: await harness.countRows("app.domain_event"),
      jobs: await harness.countRows("pgboss.job"),
    }

    const response = await harness.app.inject({
      method: "POST",
      url: `/v1/%61dmin/contact-messages/${messageId}/erasure`,
      headers: {
        cookie: user.cookie,
        origin: "https://attacker.example.com",
        "idempotency-key": randomUUID(),
      },
      payload: { confirm: true },
    })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: { code: "origin_not_allowed" } })
    expect(response.headers["cache-control"]).toBe("no-store")
    expect({
      operations: await harness.countRows("app.operation"),
      events: await harness.countRows("app.domain_event"),
      jobs: await harness.countRows("pgboss.job"),
    }).toEqual(before)
  })

  it("sets no-store on successful and failing admin responses with an encoded equivalent URL", async () => {
    const messageId = await submit()
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    const created = await harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${messageId}/erasure`,
      headers: { cookie: user.cookie, origin: WEB_ORIGIN, "idempotency-key": randomUUID() },
      payload: { confirm: true },
    })
    expect(created.statusCode).toBe(202)
    const { operationId } = created.json<{ operationId: string }>()

    const read = await harness.app.inject({
      method: "GET",
      url: `/v1/%61dmin/operations/${operationId}?view=full`,
      headers: { cookie: user.cookie },
    })
    expect(read.statusCode).toBe(200)
    expect(read.headers["cache-control"]).toBe("no-store")

    const invalid = await harness.app.inject({
      method: "POST",
      url: `/v1/%61dmin/contact-messages/${messageId}/erasure`,
      headers: { cookie: user.cookie, origin: WEB_ORIGIN, "idempotency-key": randomUUID() },
      payload: { confirm: false },
    })
    expect(invalid.statusCode).toBe(400)
    expect(invalid.headers["cache-control"]).toBe("no-store")
  })

  it("does not apply admin guards to public routes", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { origin: "https://attacker.example.com", "idempotency-key": randomUUID() },
      payload: submitPayload,
    })

    expect(response.statusCode).toBe(202)
    expect(response.headers["cache-control"]).not.toBe("no-store")
  })
})
