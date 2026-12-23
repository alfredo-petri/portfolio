import { randomUUID } from "node:crypto"

import { beforeAll, describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"
import { failAtCommit } from "@portfolio/db/testing"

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
      traceparent: null,
      traceId: null,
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
    const registered = await harness.database.pool.query(
      "select state, state_version, reason from app.erasure_registry where operation_id = $1",
      [body.operationId]
    )
    expect(registered.rows).toEqual([{ state: "done", state_version: 2, reason: null }])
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
      traceparent: null,
      traceId: null,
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
      traceparent: null,
      traceId: null,
    })
    expect(result).toEqual({ outcome: "erased", operationId: body.operationId })
  })
})

describe("trace and audit of administrative decisions (P2-OP-05, P2-OP-06)", () => {
  const harness = setupTestApp()
  const TRACE_ID = "a1".repeat(16)
  const TRACEPARENT = `00-${TRACE_ID}-${"b2".repeat(8)}-01`

  const submit = async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": randomUUID() },
      payload: submitPayload(),
    })
    return response.json<{ id: string }>().id
  }

  const call = (method: "GET" | "POST", path: string, cookie: string, traceparent?: string) =>
    harness.app.inject({
      method,
      url: `/v1/admin${path}`,
      headers: {
        cookie,
        origin: WEB_ORIGIN,
        "idempotency-key": randomUUID(),
        ...(traceparent ? { traceparent } : {}),
      },
      ...(method === "POST" ? { payload: { confirm: true } } : {}),
    })

  const auditOf = async (userId: string) => {
    const { rows } = await harness.database.pool.query(
      `select action, resource_type, resource_id, decision, reason, operation_id, trace_id
         from app.audit_entry where actor_key = $1 order by occurred_at, id`,
      [`user:${userId}`]
    )
    return rows
  }

  it("records the request trace in allowed and denied decisions and in the event", async () => {
    const messageId = await submit()
    const denied = await harness.signIn()
    const owner = await harness.signIn()
    const grantId = await harness.grant(owner.userId, "owner", "all")

    expect((await call("GET", "/contact-messages", denied.cookie, TRACEPARENT)).statusCode).toBe(
      403
    )
    const erasurePath = `/contact-messages/${messageId}/erasure`
    expect((await call("POST", erasurePath, denied.cookie, TRACEPARENT)).statusCode).toBe(403)

    expect((await call("GET", "/contact-messages", owner.cookie, TRACEPARENT)).statusCode).toBe(200)
    const erasure = await call("POST", erasurePath, owner.cookie, TRACEPARENT)
    expect(erasure.statusCode).toBe(202)
    const { operationId } = erasure.json<{ operationId: string }>()
    const operationPath = `/operations/${operationId}`
    expect((await call("GET", operationPath, denied.cookie, TRACEPARENT)).statusCode).toBe(404)
    await harness.revoke(grantId)
    expect((await call("GET", operationPath, owner.cookie, TRACEPARENT)).statusCode).toBe(403)

    const entry = (
      action: string,
      resourceId: string | null,
      decision: string,
      reason: string | null
    ) => ({
      action,
      resource_type: action === "operation.read" ? "operation" : "contact-message",
      resource_id: resourceId,
      decision,
      reason,
      operation_id: null,
      trace_id: TRACE_ID,
    })
    expect(await auditOf(denied.userId)).toEqual([
      entry("contact-message.read", null, "denied", "no_grant"),
      entry("contact-message.erase", messageId, "denied", "no_grant"),
      entry("operation.read", operationId, "denied", "not_owner"),
    ])
    expect(await auditOf(owner.userId)).toEqual([
      entry("contact-message.read", null, "allowed", null),
      entry("contact-message.erase", messageId, "allowed", null),
      entry("operation.read", operationId, "denied", "grant_revoked"),
    ])

    const events = await harness.database.pool.query<{ traceparent: string }>(
      "select traceparent from app.domain_event where operation_id = $1",
      [operationId]
    )
    expect(events.rows).toEqual([
      { traceparent: expect.stringMatching(new RegExp(`^00-${TRACE_ID}-[0-9a-f]{16}-01$`)) },
    ])
  })

  it("starts a new trace for a missing or malformed header instead of storing it", async () => {
    const user = await harness.signIn()
    await call("GET", "/contact-messages", user.cookie)
    await call("GET", "/contact-messages", user.cookie, "person@example.com")

    const traces = (await auditOf(user.userId)).map((row) => row.trace_id)
    expect(traces).toEqual([
      expect.stringMatching(/^[0-9a-f]{32}$/),
      expect.stringMatching(/^[0-9a-f]{32}$/),
    ])
    expect(new Set(traces).size).toBe(2)
  })

  it("answers 404 without an audit entry when the operation does not exist (P2-OP-06)", async () => {
    const owner = await harness.signIn()
    await harness.grant(owner.userId, "owner", "all")
    const before = await harness.countRows("app.audit_entry")

    const response = await call("GET", `/operations/${randomUUID()}`, owner.cookie, TRACEPARENT)

    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ error: { code: "not_found" } })
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(await harness.countRows("app.audit_entry")).toBe(before)
  })

  it("audits every authorized operation read without changing the response", async () => {
    const messageId = await submit()
    const owner = await harness.signIn()
    await harness.grant(owner.userId, "owner", "all")
    const erasure = await call("POST", `/contact-messages/${messageId}/erasure`, owner.cookie)
    const { operationId } = erasure.json<{ operationId: string }>()
    const read = () => call("GET", `/operations/${operationId}`, owner.cookie, TRACEPARENT)
    const reads = async () =>
      (await auditOf(owner.userId)).filter((row) => row.action === "operation.read")

    const first = await read()

    expect(first.statusCode).toBe(200)
    expect(first.headers["cache-control"]).toBe("no-store")
    expect(first.json()).toEqual({
      id: operationId,
      action: "contact-message.erase",
      status: "pending",
      completedAt: null,
    })
    const allowed = {
      action: "operation.read",
      resource_type: "operation",
      resource_id: operationId,
      decision: "allowed",
      reason: null,
      operation_id: null,
      trace_id: TRACE_ID,
    }
    expect(await reads()).toEqual([allowed])

    const repeated = await Promise.all([read(), read()])
    expect(repeated.map((response) => response.statusCode)).toEqual([200, 200])
    expect(repeated.map((response) => response.body)).toEqual([first.body, first.body])
    expect(await reads()).toEqual([allowed, allowed, allowed])
  })
})

describe("erasure of the same message id in two organizations (P2-OP-09)", () => {
  const harness = setupTestApp()

  const insertMessage = (organizationId: string, id: string) =>
    harness.database.pool.query(
      `insert into app.contact_message (organization_id, id, locale, name, email, message, received_at)
       values ($1, $2, 'en', 'Example Person', 'person@example.com', 'Homonymous message', now())`,
      [organizationId, id]
    )

  const requestErasure = (messageId: string, cookie: string) =>
    harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${messageId}/erasure`,
      headers: { cookie, origin: WEB_ORIGIN, "idempotency-key": randomUUID() },
      payload: { confirm: true },
    })

  const stateOf = async (organizationId: string, messageId: string) => {
    const { rows } = await harness.database.pool.query(
      `select
         (select row_to_json(m) from app.contact_message m
           where organization_id = $1 and id = $2) as message,
         (select count(*)::int from app.operation
           where organization_id = $1 and resource_id = $2) as operations,
         (select count(*)::int from app.domain_event
           where organization_id = $1 and subject_id = $2) as events,
         (select count(*)::int from app.audit_entry
           where organization_id = $1 and resource_id = $2) as audits,
         (select count(*)::int from pgboss.job
           where data->>'organizationId' = $1::text and data->>'messageId' = $2::text) as jobs`,
      [organizationId, messageId]
    )
    return rows[0]
  }

  it("requests the erasure only in the caller's organization", async () => {
    const own = harness.context.config.organizationId
    const other = await harness.database.createOrganization()
    const messageId = randomUUID()
    await insertMessage(own, messageId)
    await insertMessage(other, messageId)
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    await harness.grant(user.userId, "owner", "all", other)
    const untouched = await stateOf(other, messageId)

    expect((await requestErasure(messageId, user.cookie)).statusCode).toBe(202)

    expect(await stateOf(own, messageId)).toMatchObject({
      operations: 1,
      events: 1,
      audits: 1,
      jobs: 1,
    })
    expect(await stateOf(other, messageId)).toEqual(untouched)
    expect(untouched).toMatchObject({ operations: 0, events: 0, audits: 0, jobs: 0 })
  })

  it("answers 404 when the id exists only in the other organization", async () => {
    const other = await harness.database.createOrganization()
    const messageId = randomUUID()
    await insertMessage(other, messageId)
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    await harness.grant(user.userId, "owner", "all", other)
    const untouched = await stateOf(other, messageId)

    const response = await requestErasure(messageId, user.cookie)

    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ error: { code: "not_found" } })
    expect(await stateOf(other, messageId)).toEqual(untouched)
  })
})

describe("erasure registry of the requests (Spec 004, 8.1)", () => {
  const harness = setupTestApp()

  it("registers a confirmed request as pending with its first sequence", async () => {
    const submitted = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": randomUUID() },
      payload: submitPayload(),
    })
    const messageId = submitted.json<{ id: string }>().id
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")

    const response = await harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${messageId}/erasure`,
      headers: { cookie: user.cookie, origin: WEB_ORIGIN, "idempotency-key": randomUUID() },
      payload: { confirm: true },
    })

    expect(response.statusCode).toBe(202)
    const { operationId } = response.json<{ operationId: string }>()
    const { rows } = await harness.database.pool.query("select * from app.erasure_registry")
    expect(rows).toEqual([
      {
        organization_id: harness.context.config.organizationId,
        operation_id: operationId,
        message_id: messageId,
        state: "pending",
        state_version: 1,
        reason: null,
        occurred_at: expect.any(Date),
        sequence: "1",
      },
    ])
  })
})

describe("contact message erasure unexpected failure", () => {
  const harness = setupTestApp()

  beforeAll(async () => {
    await failAtCommit(
      harness.database.pool,
      "app.operation",
      "new.action = 'contact-message.erase'"
    )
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
