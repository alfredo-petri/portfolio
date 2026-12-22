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

  it("sets no-store with an allowed origin across 401, 404 and 409 responses", async () => {
    const x = await submit()
    const y = await submit()
    const key = randomUUID()
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")

    const unauthorized = await harness.app.inject({
      method: "GET",
      url: "/v1/admin/contact-messages",
    })
    expect(unauthorized.statusCode).toBe(401)
    expect(unauthorized.headers["cache-control"]).toBe("no-store")

    const notFound = await harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${randomUUID()}/erasure`,
      headers: { cookie: user.cookie, origin: WEB_ORIGIN, "idempotency-key": randomUUID() },
      payload: { confirm: true },
    })
    expect(notFound.statusCode).toBe(404)
    expect(notFound.headers["cache-control"]).toBe("no-store")

    const missingOperation = await harness.app.inject({
      method: "GET",
      url: `/v1/admin/operations/${randomUUID()}`,
      headers: { cookie: user.cookie },
    })
    expect(missingOperation.statusCode).toBe(404)
    expect(missingOperation.headers["cache-control"]).toBe("no-store")

    const accepted = await harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${x}/erasure`,
      headers: { cookie: user.cookie, origin: WEB_ORIGIN, "idempotency-key": key },
      payload: { confirm: true },
    })
    expect(accepted.statusCode).toBe(202)
    expect(accepted.headers["cache-control"]).toBe("no-store")

    const replay = await harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${x}/erasure`,
      headers: { cookie: user.cookie, origin: WEB_ORIGIN, "idempotency-key": key },
      payload: { confirm: true },
    })
    expect(replay.statusCode).toBe(202)
    expect(replay.headers["idempotent-replayed"]).toBe("true")
    expect(replay.headers["cache-control"]).toBe("no-store")

    const conflict = await harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${y}/erasure`,
      headers: { cookie: user.cookie, origin: WEB_ORIGIN, "idempotency-key": key },
      payload: { confirm: true },
    })
    expect(conflict.statusCode).toBe(409)
    expect(conflict.headers["cache-control"]).toBe("no-store")
  })

  it("returns no-store 404 not_found for unknown admin routes and encoded equivalents, leaving public 404 unchanged", async () => {
    for (const url of [
      "/v1/admin/unknown",
      "/v1/%61dmin/unknown",
      "/v1/admin/operations/example/extra",
      "/v1/%61dmin/operations/example/extra",
    ]) {
      const response = await harness.app.inject({ method: "GET", url })
      expect(response.statusCode).toBe(404)
      expect(response.json()).toEqual({ error: { code: "not_found" } })
      expect(response.headers["cache-control"]).toBe("no-store")
    }

    const publicUnknown = await harness.app.inject({ method: "GET", url: "/unknown" })
    expect(publicUnknown.statusCode).toBe(404)
    expect(publicUnknown.json()).toEqual({ error: { code: "not_found" } })
    expect(publicUnknown.headers["cache-control"]).toBeUndefined()
  })

  it("rejects an administrative erasure body over 16 KiB with 413 and no effect", async () => {
    const messageId = await submit()
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")

    const before = {
      operations: await harness.countRows("app.operation"),
      events: await harness.countRows("app.domain_event"),
    }
    const response = await harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${messageId}/erasure`,
      headers: { cookie: user.cookie, origin: WEB_ORIGIN, "idempotency-key": randomUUID() },
      payload: { confirm: true, padding: "x".repeat(17 * 1024) },
    })

    expect(response.statusCode).toBe(413)
    expect(response.json()).toEqual({ error: { code: "payload_too_large" } })
    expect(response.headers["cache-control"]).toBe("no-store")
    expect({
      operations: await harness.countRows("app.operation"),
      events: await harness.countRows("app.domain_event"),
    }).toEqual(before)
  })
})
