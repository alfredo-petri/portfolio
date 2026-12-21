import { randomUUID } from "node:crypto"

import type { FastifyInstance } from "fastify"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"

import { buildApp } from "../app.ts"
import { createApiContext, type ApiContext } from "../context.ts"
import { useTestDatabase } from "@portfolio/db/testing/vitest"

const validMessage = {
  name: "Example Person",
  email: "person@example.com",
  message: "Hello, I would like to talk about a project.",
  locale: "en",
}

describe("POST /v1/contact-messages", () => {
  const database = useTestDatabase()
  let context: ApiContext
  let app: FastifyInstance

  beforeAll(async () => {
    const organizationId = await database.createOrganization()
    context = await createApiContext({
      databaseUrl: database.url,
      organizationId,
      operationHashSecret: "test-operation-hash-secret",
      serviceVersion: "0.0.0-test",
    })
    app = await buildApp(context)
  })

  afterAll(async () => {
    await app?.close()
    await context?.close()
  })

  it("accepts a valid contact message and stores the message, its event and its notify job in one transaction", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": randomUUID() },
      payload: validMessage,
    })

    expect(response.statusCode).toBe(202)
    expect(response.headers["idempotent-replayed"]).toBeUndefined()
    const body = response.json<{ id: string; status: string }>()
    expect(body).toEqual({ id: expect.any(String), status: "received" })

    const messages = await database.pool.query(
      "select organization_id, locale, name, email, message from app.contact_message where id = $1",
      [body.id]
    )
    expect(messages.rows).toEqual([
      {
        organization_id: context.config.organizationId,
        locale: "en",
        name: validMessage.name,
        email: validMessage.email,
        message: validMessage.message,
      },
    ])

    const events = await database.pool.query<{ id: string; payload: unknown }>(
      "select id, payload from app.domain_event where type = 'contact.message-received' and subject_id = $1",
      [body.id]
    )
    expect(events.rows).toHaveLength(1)
    const event = events.rows[0]!
    expect(event.payload).toEqual({ messageId: body.id, locale: "en" })

    const jobs = await context.boss.findJobs<{ eventId: string; messageId: string }>(
      QUEUES.contactNotify,
      { where: { id: event.id } }
    )
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.data).toMatchObject({ eventId: event.id, messageId: body.id })
  })
})
