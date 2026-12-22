import { randomUUID } from "node:crypto"

import { afterEach, describe, expect, it } from "vitest"

import { setupTestApp } from "../../test/test-app.ts"

const valid = {
  name: "Example Person",
  email: "person@example.com",
  message: "Hello, I would like to talk about a project.",
  locale: "en",
}

describe("POST /v1/contact-messages validation", () => {
  const harness = setupTestApp()

  const submit = (payload: unknown, headers: Record<string, string> = {}) =>
    harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": randomUUID(), ...headers },
      payload: payload as object,
    })

  afterEach(async () => {
    expect(await harness.countRows("app.contact_message")).toBe(0)
    expect(await harness.countRows("app.domain_event")).toBe(0)
    expect(await harness.countRows("app.operation")).toBe(0)
    expect(await harness.countRows("pgboss.job")).toBe(0)
  })

  it.each([
    ["name", "a", "too_small"],
    ["name", "a".repeat(101), "too_big"],
    ["message", "m".repeat(9), "too_small"],
    ["message", "m".repeat(2001), "too_big"],
  ])(
    "rejects %s outside the inclusive limit without storing anything (%#)",
    async (field, value, code) => {
      const response = await submit({ ...valid, [field]: value })

      expect(response.statusCode).toBe(400)
      expect(response.json()).toEqual({
        error: { code: "validation_failed", fields: [{ path: field, code }] },
      })
      if (value.length > 3) expect(response.body).not.toContain(value)
    }
  )

  it.each([
    [
      "an invalid email",
      { ...valid, email: "person-at-example" },
      [{ path: "email", code: "invalid_format" }],
    ],
    ["an unknown field", { ...valid, phone: "000" }, [{ path: "", code: "unrecognized_keys" }]],
    [
      "an unsupported locale",
      { ...valid, locale: "fr" },
      [{ path: "locale", code: "invalid_value" }],
    ],
  ])("rejects %s", async (_label, payload, fields) => {
    const response = await submit(payload)

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: { code: "validation_failed", fields } })
    expect(response.body).not.toContain("person-at-example")
  })

  it.each([
    ["missing", undefined],
    ["not a UUID", "key-1"],
    ["a UUID v1", "6ba7b810-9dad-11d1-80b4-00c04fd430c8"],
  ])("rejects an Idempotency-Key that is %s", async (_label, key) => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: key === undefined ? {} : { "idempotency-key": key },
      payload: valid,
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({
      error: {
        code: "validation_failed",
        fields: [{ path: "Idempotency-Key", code: "invalid_header" }],
      },
    })
  })

  it("rejects malformed JSON with the error envelope", async () => {
    const response = await submit('{"name": "Example', { "content-type": "application/json" })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({
      error: { code: "validation_failed", fields: [{ path: "", code: "invalid_json" }] },
    })
  })

  it("rejects a body larger than 16 KiB", async () => {
    const response = await submit({ ...valid, message: "m".repeat(17 * 1024) })

    expect(response.statusCode).toBe(413)
    expect(response.json()).toEqual({ error: { code: "payload_too_large" } })
  })

  it("rejects a body that is not JSON", async () => {
    const response = await submit("name=Example", { "content-type": "text/plain" })

    expect(response.statusCode).toBe(415)
    expect(response.json()).toEqual({ error: { code: "unsupported_media_type" } })
  })

  it("answers unknown routes with not_found", async () => {
    const response = await harness.app.inject({ method: "GET", url: "/v1/unknown" })

    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ error: { code: "not_found" } })
  })
})
