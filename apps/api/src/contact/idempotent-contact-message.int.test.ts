import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

import { useTestApp } from "../../test/use-test-app.ts"

const valid = {
  name: "Example Person",
  email: "person@example.com",
  message: "Hello, I would like to talk about a project.",
  locale: "en",
}

describe("POST /v1/contact-messages idempotency", () => {
  const harness = useTestApp()

  const submit = (key: string, payload: object) =>
    harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": key },
      payload,
    })

  const countFor = async (key: string) => {
    const result = await harness.database.pool.query<{
      operations: number
      messages: number
      events: number
      jobs: number
    }>(
      `select
         (select count(*)::int from app.operation where idempotency_key = $1) as operations,
         (select count(*)::int from app.contact_message m join app.operation o
            on o.organization_id = m.organization_id and o.resource_id = m.id
          where o.idempotency_key = $1) as messages,
         (select count(*)::int from app.domain_event e join app.operation o
            on o.organization_id = e.organization_id and o.id = e.operation_id
          where o.idempotency_key = $1) as events,
         (select count(*)::int from pgboss.job j join app.domain_event e on j.id = e.id
            join app.operation o on o.organization_id = e.organization_id and o.id = e.operation_id
          where o.idempotency_key = $1) as jobs`,
      [key]
    )
    return result.rows[0]
  }

  it("replays the same response for the same key and payload (CA4)", async () => {
    const key = randomUUID()
    const first = await submit(key, valid)
    const second = await submit(key, valid)

    expect(first.statusCode).toBe(202)
    expect(first.headers["idempotent-replayed"]).toBeUndefined()
    expect(second.statusCode).toBe(202)
    expect(second.headers["idempotent-replayed"]).toBe("true")
    expect(second.json()).toEqual(first.json())
    expect(await countFor(key)).toEqual({ operations: 1, messages: 1, events: 1, jobs: 1 })
  })

  it("rejects a different payload with the same key (CA4)", async () => {
    const key = randomUUID()
    const first = await submit(key, valid)
    const second = await submit(key, { ...valid, message: "A different message for the same key." })

    expect(first.statusCode).toBe(202)
    expect(second.statusCode).toBe(409)
    expect(second.json()).toEqual({ error: { code: "idempotency_conflict" } })
    expect(await countFor(key)).toEqual({ operations: 1, messages: 1, events: 1, jobs: 1 })
  })

  it("treats a payload that differs only by surrounding whitespace as the same request (CA4)", async () => {
    const key = randomUUID()
    const first = await submit(key, valid)
    const second = await submit(key, { ...valid, name: `  ${valid.name}  ` })

    expect(second.statusCode).toBe(202)
    expect(second.headers["idempotent-replayed"]).toBe("true")
    expect(second.json()).toEqual(first.json())
  })

  it("stores exactly one message for ten concurrent submissions with the same key (CA5)", async () => {
    const key = randomUUID()
    const responses = await Promise.all(Array.from({ length: 10 }, () => submit(key, valid)))

    expect(responses.map((response) => response.statusCode)).toEqual(Array(10).fill(202))
    const ids = new Set(responses.map((response) => response.json<{ id: string }>().id))
    expect(ids.size).toBe(1)
    const original = responses.filter(
      (response) => response.headers["idempotent-replayed"] === undefined
    )
    expect(original).toHaveLength(1)
    expect(
      responses.filter((response) => response.headers["idempotent-replayed"] === "true")
    ).toHaveLength(9)
    expect(await countFor(key)).toEqual({ operations: 1, messages: 1, events: 1, jobs: 1 })
  })
})
