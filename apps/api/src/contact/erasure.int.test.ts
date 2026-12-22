import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"

import { WEB_ORIGIN, setupTestApp } from "../../test/test-app.ts"

const submitPayload = (locale: "en" | "pt-BR" = "en") => ({
  name: "Example Person",
  email: "person@example.com",
  message: "Hello, I would like to talk about a project.",
  locale,
})

describe("contact message erasure and operations", () => {
  const harness = setupTestApp()

  const submit = async (locale: "en" | "pt-BR" = "en") => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": randomUUID() },
      payload: submitPayload(locale),
    })
    return response.json<{ id: string }>().id
  }

  const requestErasure = (
    messageId: string,
    cookie: string,
    key: string = randomUUID(),
    payload: unknown = { confirm: true }
  ) =>
    harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${messageId}/erasure`,
      headers: { cookie, origin: WEB_ORIGIN, "idempotency-key": key },
      payload: payload as object,
    })

  const stateFor = async (messageId: string) => {
    const result = await harness.database.pool.query(
      `select
         (select count(*)::int from app.operation where resource_id = $1 and action = 'contact-message.erase') as erasures,
         (select count(*)::int from app.domain_event where subject_id = $1 and type = 'contact.message-erasure-requested') as events,
         (select count(*)::int from pgboss.job where name = $2 and data->>'messageId' = $1::text) as jobs`,
      [messageId, QUEUES.contactErase]
    )
    return result.rows[0]
  }

  it("requires a session and permission before anything is created", async () => {
    const messageId = await submit()
    const anonymous = await harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${messageId}/erasure`,
      headers: { origin: WEB_ORIGIN, "idempotency-key": randomUUID() },
      payload: { confirm: true },
    })
    expect(anonymous.statusCode).toBe(401)
    expect(anonymous.headers["cache-control"]).toBe("no-store")

    const user = await harness.signIn()
    const forbidden = await requestErasure(messageId, user.cookie)
    expect(forbidden.statusCode).toBe(403)
    expect(forbidden.json()).toEqual({ error: { code: "forbidden" } })
    expect(await stateFor(messageId)).toEqual({ erasures: 0, events: 0, jobs: 0 })
  })

  it("requires explicit confirmation (CA11)", async () => {
    const messageId = await submit()
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")

    for (const payload of [{}, { confirm: false }, { confirm: "yes" }]) {
      const response = await requestErasure(messageId, user.cookie, randomUUID(), payload)
      expect(response.statusCode).toBe(400)
      expect(response.json()).toEqual({ error: { code: "confirmation_required" } })
    }
    const extra = await requestErasure(messageId, user.cookie, randomUUID(), {
      confirm: true,
      force: true,
    })
    expect(extra.statusCode).toBe(400)
    expect(extra.json()).toEqual({
      error: { code: "validation_failed", fields: [{ path: "", code: "unrecognized_keys" }] },
    })
    expect(await stateFor(messageId)).toEqual({ erasures: 0, events: 0, jobs: 0 })
  })

  it("accepts an authorized erasure and keeps the operation pending for the worker (CA12)", async () => {
    const messageId = await submit("pt-BR")
    const user = await harness.signIn()
    const grantId = await harness.grant(user.userId, "admin", ["pt-BR"])

    const response = await requestErasure(messageId, user.cookie)

    expect(response.statusCode).toBe(202)
    expect(response.headers["idempotent-replayed"]).toBeUndefined()
    const body = response.json<{ operationId: string; status: string }>()
    expect(body).toEqual({ operationId: expect.any(String), status: "pending" })
    expect(await stateFor(messageId)).toEqual({ erasures: 1, events: 1, jobs: 1 })
    const events = await harness.database.pool.query(
      "select type, payload, actor_type, actor_id from app.domain_event where subject_id = $1 and type = 'contact.message-erasure-requested'",
      [messageId]
    )
    expect(events.rows).toEqual([
      {
        type: "contact.message-erasure-requested",
        payload: { messageId },
        actor_type: "user",
        actor_id: user.userId,
      },
    ])
    const [job] = await harness.context.boss.findJobs(QUEUES.contactErase)
    expect(job?.id).toBe(body.operationId)
    expect(job?.data).toMatchObject({
      operationId: body.operationId,
      organizationId: harness.context.config.organizationId,
      messageId,
    })
    const [operation] = await harness.database.pool
      .query("select status, actor_key, resource_id from app.operation where id = $1", [
        body.operationId,
      ])
      .then((r) => r.rows)
    expect(operation).toEqual({
      status: "pending",
      actor_key: `user:${user.userId}`,
      resource_id: messageId,
    })
    expect(grantId).toBeTruthy()
  })

  it("does not reuse the key for a different resource (CA4b)", async () => {
    const x = await submit()
    const y = await submit()
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    const key = randomUUID()

    const first = await requestErasure(x, user.cookie, key)
    expect(first.statusCode).toBe(202)
    const { operationId } = first.json<{ operationId: string }>()

    const second = await requestErasure(y, user.cookie, key)

    expect(second.statusCode).toBe(409)
    expect(second.json()).toEqual({ error: { code: "idempotency_conflict" } })
    expect(second.body).not.toContain(operationId)
    expect(await stateFor(y)).toEqual({ erasures: 0, events: 0, jobs: 0 })
    expect(await stateFor(x)).toEqual({ erasures: 1, events: 1, jobs: 1 })
    const intact = await harness.database.pool.query(
      "select name, erased_at from app.contact_message where id = $1",
      [y]
    )
    expect(intact.rows).toEqual([{ name: "Example Person", erased_at: null }])
  })

  it("replays the pending response until the grant is revoked (CA4c)", async () => {
    const messageId = await submit()
    const user = await harness.signIn()
    const grantId = await harness.grant(user.userId, "owner", "all")
    const key = randomUUID()

    const first = await requestErasure(messageId, user.cookie, key)
    const { operationId } = first.json<{ operationId: string }>()

    const replay = await requestErasure(messageId, user.cookie, key)
    expect(replay.statusCode).toBe(202)
    expect(replay.headers["idempotent-replayed"]).toBe("true")
    expect(replay.json()).toEqual({ operationId, status: "pending" })
    expect(await stateFor(messageId)).toEqual({ erasures: 1, events: 1, jobs: 1 })

    await harness.revoke(grantId)
    const revoked = await requestErasure(messageId, user.cookie, key)
    expect(revoked.statusCode).toBe(403)
    expect(revoked.json()).toEqual({ error: { code: "forbidden" } })
    expect(revoked.body).not.toContain(operationId)
    expect(await stateFor(messageId)).toEqual({ erasures: 1, events: 1, jobs: 1 })
  })

  it("answers 404 for a missing message or another organization and 400 for a bad key", async () => {
    const root = await harness.signIn()
    await harness.grant(root.userId, "owner", "all")

    const otherOrganization = await harness.database.createOrganization()
    const otherMessage = randomUUID()
    await harness.database.pool.query(
      "insert into app.contact_message (organization_id, id, locale, name, email, message, received_at) values ($1, $2, 'en', 'x', 'x@example.com', 'Other organization message', now())",
      [otherOrganization, otherMessage]
    )
    const foreign = await requestErasure(otherMessage, root.cookie)
    expect(foreign.statusCode).toBe(404)
    expect(foreign.json()).toEqual({ error: { code: "not_found" } })
    const missing = await requestErasure(randomUUID(), root.cookie)
    expect(missing.statusCode).toBe(404)

    const local = await submit()
    const badKey = await requestErasure(local, root.cookie, "not-a-key")
    expect(badKey.statusCode).toBe(400)
    expect(await stateFor(local)).toEqual({ erasures: 0, events: 0, jobs: 0 })
  })

  it("shows an operation to its owner in the same organization only (CA28)", async () => {
    const messageId = await submit()
    const owner = await harness.signIn()
    const otherAdmin = await harness.signIn()
    await harness.grant(owner.userId, "owner", "all")
    await harness.grant(otherAdmin.userId, "owner", "all")
    const { operationId } = (await requestErasure(messageId, owner.cookie)).json<{
      operationId: string
    }>()

    const own = await harness.app.inject({
      method: "GET",
      url: `/v1/admin/operations/${operationId}`,
      headers: { cookie: owner.cookie },
    })
    expect(own.statusCode).toBe(200)
    expect(own.headers["cache-control"]).toBe("no-store")
    expect(own.json()).toEqual({
      id: operationId,
      action: "contact-message.erase",
      status: "pending",
      completedAt: null,
    })

    const otherActor = await harness.app.inject({
      method: "GET",
      url: `/v1/admin/operations/${operationId}`,
      headers: { cookie: otherAdmin.cookie },
    })
    expect(otherActor.statusCode).toBe(404)
    expect(otherActor.json()).toEqual({ error: { code: "not_found" } })

    const anonymous = await harness.app.inject({
      method: "GET",
      url: `/v1/admin/operations/${operationId}`,
    })
    expect(anonymous.statusCode).toBe(401)

    await harness.database.pool.query(
      "update app.access_grant set revoked_at = now() where user_id = $1",
      [owner.userId]
    )
    const noGrant = await harness.app.inject({
      method: "GET",
      url: `/v1/admin/operations/${operationId}`,
      headers: { cookie: owner.cookie },
    })
    expect(noGrant.statusCode).toBe(403)
  })

  it("returns the immutable 202 pending for a new key on an erased message while the operation is terminal succeeded (I5b, R5)", async () => {
    const messageId = await submit()
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    await requestErasure(messageId, user.cookie)
    const { eraseContactMessage } = await import("@portfolio/contact")
    const { createContactErasureUnitOfWork } = await import("@portfolio/db")
    const [job] = await harness.context.boss.findJobs<{
      operationId: string
      messageId: string
      requestedBy: string
    }>(QUEUES.contactErase, { where: { data: { messageId } } })
    await eraseContactMessage({
      unitOfWork: createContactErasureUnitOfWork(
        harness.context.db,
        harness.context.boss,
        harness.context.clock
      ),
      clock: harness.context.clock,
    })({
      organizationId: harness.context.config.organizationId,
      operationId: job!.data.operationId,
      messageId,
      requestedBy: job!.data.requestedBy,
    })
    const before = await stateFor(messageId)
    const key = randomUUID()

    const response = await requestErasure(messageId, user.cookie, key)

    expect(response.statusCode).toBe(202)
    expect(response.headers["idempotent-replayed"]).toBeUndefined()
    const body = response.json<{ operationId: string; status: string }>()
    expect(body).toEqual({ operationId: expect.any(String), status: "pending" })
    const operation = await harness.database.pool.query(
      "select status, result, response, completed_at is not null as completed from app.operation where id = $1",
      [body.operationId]
    )
    expect(operation.rows).toEqual([
      {
        status: "succeeded",
        result: { outcome: "already-erased" },
        response: { statusCode: 202, body },
        completed: true,
      },
    ])
    expect(await stateFor(messageId)).toEqual({ ...before, erasures: 2 })
    const replay = await requestErasure(messageId, user.cookie, key)
    expect(replay.statusCode).toBe(202)
    expect(replay.headers["idempotent-replayed"]).toBe("true")
    expect(replay.json()).toEqual(body)
    const read = await harness.app.inject({
      method: "GET",
      url: `/v1/admin/operations/${body.operationId}`,
      headers: { cookie: user.cookie },
    })
    expect(read.statusCode).toBe(200)
    expect(read.json()).toMatchObject({ id: body.operationId, status: "succeeded" })
  })

  it("replays the original 202 pending after the erasure completed (D-020)", async () => {
    const messageId = await submit()
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    const key = randomUUID()
    const created = await requestErasure(messageId, user.cookie, key)
    const { operationId } = created.json<{ operationId: string }>()
    const { eraseContactMessage } = await import("@portfolio/contact")
    const { createContactErasureUnitOfWork } = await import("@portfolio/db")
    const [job] = await harness.context.boss.findJobs<{
      operationId: string
      messageId: string
      requestedBy: string
    }>(QUEUES.contactErase, { where: { data: { messageId } } })
    await eraseContactMessage({
      unitOfWork: createContactErasureUnitOfWork(
        harness.context.db,
        harness.context.boss,
        harness.context.clock
      ),
      clock: harness.context.clock,
    })({
      organizationId: harness.context.config.organizationId,
      operationId: job!.data.operationId,
      messageId,
      requestedBy: job!.data.requestedBy,
    })

    const replay = await requestErasure(messageId, user.cookie, key)

    expect(replay.statusCode).toBe(202)
    expect(replay.headers["idempotent-replayed"]).toBe("true")
    expect(replay.json()).toEqual({ operationId, status: "pending" })
    const read = await harness.app.inject({
      method: "GET",
      url: `/v1/admin/operations/${operationId}`,
      headers: { cookie: user.cookie },
    })
    expect(read.json()).toMatchObject({ id: operationId, status: "succeeded" })
  })

  it("allows only one operation for concurrent erasure requests with the same key", async () => {
    const messageId = await submit()
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    const key = randomUUID()

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => requestErasure(messageId, user.cookie, key))
    )

    expect(responses.map((response) => response.statusCode)).toEqual(Array(10).fill(202))
    const ids = new Set(
      responses.map((response) => response.json<{ operationId: string }>().operationId)
    )
    expect(ids.size).toBe(1)
    expect(
      responses.filter((response) => response.headers["idempotent-replayed"] === undefined)
    ).toHaveLength(1)
    expect(
      responses.filter((response) => response.headers["idempotent-replayed"] === "true")
    ).toHaveLength(9)
    expect(await stateFor(messageId)).toEqual({ erasures: 1, events: 1, jobs: 1 })
  })

  it("answers 404 for an operation of another organization and for another actor without any grant (CA28, R7)", async () => {
    const messageId = await submit()
    const owner = await harness.signIn()
    await harness.grant(owner.userId, "owner", "all")
    const { operationId } = (await requestErasure(messageId, owner.cookie)).json<{
      operationId: string
    }>()

    const outsider = await harness.signIn()
    const withoutGrant = await harness.app.inject({
      method: "GET",
      url: `/v1/admin/operations/${operationId}`,
      headers: { cookie: outsider.cookie },
    })
    expect(withoutGrant.statusCode).toBe(404)
    expect(withoutGrant.json()).toEqual({ error: { code: "not_found" } })

    const otherOrganization = await harness.database.createOrganization()
    const foreignOperation = randomUUID()
    await harness.database.pool.query(
      `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key, request_hash, status, response, created_at)
       values ($1, $2, $3, 'contact-message.erase', 'contact-message', $4, $5, 'hash', 'pending', '{}', now())`,
      [otherOrganization, foreignOperation, `user:${owner.userId}`, messageId, randomUUID()]
    )
    const foreign = await harness.app.inject({
      method: "GET",
      url: `/v1/admin/operations/${foreignOperation}`,
      headers: { cookie: owner.cookie },
    })
    expect(foreign.statusCode).toBe(404)
    expect(foreign.json()).toEqual({ error: { code: "not_found" } })
  })

  it("canonicalizes uppercase UUIDs in the path and replay key and lets the worker complete the erasure", async () => {
    const messageId = await submit()
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    const key = randomUUID()

    const requested = await requestErasure(messageId.toUpperCase(), user.cookie, key.toUpperCase())
    expect(requested.statusCode).toBe(202)
    const body = requested.json<{ operationId: string; status: string }>()
    const replay = await requestErasure(messageId, user.cookie, key)
    expect(replay.statusCode).toBe(202)
    expect(replay.headers["idempotent-replayed"]).toBe("true")
    expect(replay.json()).toEqual(body)

    const [job] = await harness.context.boss.findJobs<{
      operationId: string
      messageId: string
      requestedBy: string
    }>(QUEUES.contactErase, { where: { data: { messageId } } })
    expect(job?.data.messageId).toBe(messageId)
    const { eraseContactMessage } = await import("@portfolio/contact")
    const { createContactErasureUnitOfWork } = await import("@portfolio/db")
    const result = await eraseContactMessage({
      unitOfWork: createContactErasureUnitOfWork(
        harness.context.db,
        harness.context.boss,
        harness.context.clock
      ),
      clock: harness.context.clock,
    })({
      organizationId: harness.context.config.organizationId,
      operationId: body.operationId,
      messageId: job!.data.messageId,
      requestedBy: job!.data.requestedBy,
    })
    expect(result).toEqual({ outcome: "erased", operationId: body.operationId })
  })
})

describe("contact message erasure unexpected failure", () => {
  const harness = setupTestApp({
    decorateJobs: (jobs) => ({
      enqueue: async (...args) => {
        await jobs.enqueue(...args)
        if (args[0] === "contact.erase") throw new Error("failure after enqueue")
      },
    }),
  })

  it("answers 500 internal_error with no-store when the transaction fails unexpectedly", async () => {
    const submitted = await harness.app.inject({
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
    expect(submitted.statusCode).toBe(202)
    const messageId = submitted.json<{ id: string }>().id
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    const before = {
      operations: await harness.countRows("app.operation"),
      events: await harness.countRows("app.domain_event"),
      jobs: await harness.countRows("pgboss.job"),
    }

    const response = await harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${messageId}/erasure`,
      headers: { cookie: user.cookie, origin: WEB_ORIGIN, "idempotency-key": randomUUID() },
      payload: { confirm: true },
    })

    expect(response.statusCode).toBe(500)
    expect(response.json()).toEqual({ error: { code: "internal_error" } })
    expect(response.headers["cache-control"]).toBe("no-store")
    expect({
      operations: await harness.countRows("app.operation"),
      events: await harness.countRows("app.domain_event"),
      jobs: await harness.countRows("pgboss.job"),
    }).toEqual(before)
  })
})
