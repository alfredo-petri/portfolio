import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"

import { setupTestApp } from "../../test/test-app.ts"

const validMessage = {
  name: "Example Person",
  email: "person@example.com",
  message: "Hello, I would like to talk about a project.",
  locale: "en",
}

describe("POST /v1/contact-messages", () => {
  const harness = setupTestApp()

  it("accepts a valid contact message and stores the message, its event and its notify job in one transaction", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": randomUUID() },
      payload: validMessage,
    })

    expect(response.statusCode).toBe(202)
    expect(response.headers["idempotent-replayed"]).toBeUndefined()
    const body = response.json<{ id: string; status: string }>()
    expect(body).toEqual({ id: expect.any(String), status: "received" })

    const messages = await harness.database.pool.query(
      "select organization_id, locale, name, email, message from app.contact_message where id = $1",
      [body.id]
    )
    expect(messages.rows).toEqual([
      {
        organization_id: harness.context.config.organizationId,
        locale: "en",
        name: validMessage.name,
        email: validMessage.email,
        message: validMessage.message,
      },
    ])

    const events = await harness.database.pool.query<{ id: string; payload: unknown }>(
      "select id, payload from app.domain_event where type = 'contact.message-received' and subject_id = $1",
      [body.id]
    )
    expect(events.rows).toHaveLength(1)
    const event = events.rows[0]!
    expect(event.payload).toEqual({ messageId: body.id, locale: "en" })

    const jobs = (
      await harness.database.pool.query<{ data: { eventId: string; messageId: string } }>(
        "select data from pgboss.job where name = $1 and id = $2",
        [QUEUES.contactNotify, event.id]
      )
    ).rows
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.data).toMatchObject({ eventId: event.id, messageId: body.id })
  })
  it.each([
    { name: "ab", message: "m".repeat(10) },
    { name: "a".repeat(100), message: "m".repeat(2000) },
  ])("accepts names and messages at the inclusive limits after trimming (%#)", async (limits) => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": randomUUID() },
      payload: { ...validMessage, name: `  ${limits.name}  `, message: ` ${limits.message} ` },
    })

    expect(response.statusCode).toBe(202)
    const { id } = response.json<{ id: string }>()
    const stored = await harness.database.pool.query(
      "select name, message from app.contact_message where id = $1",
      [id]
    )
    expect(stored.rows).toEqual([limits])
  })
})
