import { randomUUID } from "node:crypto"
import { connect, createServer, type Socket } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"

import pg from "pg"
import { describe, expect, it, vi } from "vitest"

import { closePool, insertGrant, listenPoolErrors, safeErrorCode } from "@portfolio/db"

import { WEB_ORIGIN, setupTestApp } from "../../test/test-app.ts"
import { buildApp } from "../app.ts"
import type { ApiContext } from "../context.ts"
import { createAdminContextStore, type AdminContextStore } from "./admin-context-store.ts"

type Locales = ("en" | "pt-BR")[]

const OPERATION = { action: "operation.read", locales: null }
const capabilities = (...locales: Locales) => [
  { action: "contact-message.read", locales },
  { action: "contact-message.erase", locales },
  OPERATION,
]

const audit = (decision: "allowed" | "denied", reason: string | null) => ({
  action: "admin-context.read",
  resource_type: "admin-context",
  resource_id: null,
  decision,
  reason,
  operation_id: null,
})

type Faults = {
  deliveryMs?: number
  answerMs?: number
  loseCommit?: boolean
  fragmented?: boolean
}

// First byte of what is not SQL: the startup, which begins with its length, the answers to the
// authentication ("p") and the end of the connection ("X"). Simple queries ("Q") and every step of
// the extended ones are all the rest.
const NOT_SQL = new Set([0x00, 0x70, 0x58])

// Real TCP relay to PostgreSQL, on loopback. It delays the delivery of the first BEGIN or its
// answer, drops every answer from the first COMMIT on, or takes what the client sends byte by byte.
// It only counts messages: nothing that passes is kept or shown.
const startRelay = async (databaseUrl: string, faults: Faults) => {
  const target = new URL(databaseUrl)
  const sockets = new Set<Socket>()
  let sqlMessages = 0
  let opened = 0
  let sentAfterOpening = 0
  let commitLost = false
  const server = createServer((client) => {
    const upstream = connect(Number(target.port || 5432), target.hostname)
    let delivery = Promise.resolve()
    let answers = Promise.resolve()
    let answerMs = 0
    let silent = false
    for (const socket of [client, upstream]) {
      sockets.add(socket)
      socket.on("error", () => socket.destroy())
      socket.on("close", () => sockets.delete(socket))
    }
    const forward = (message: Buffer) => {
      const isSql = !NOT_SQL.has(message[0]!)
      if (isSql) sqlMessages++
      // Only the text of a simple query is looked at, never a password message.
      const text = message[0] === 0x51 ? message.toString("utf8", 5) : ""
      let deliveryMs = 0
      if (text.startsWith("begin isolation level repeatable read;")) {
        opened++
        if (opened === 1) {
          deliveryMs = faults.deliveryMs ?? 0
          answerMs = faults.answerMs ?? 0
        }
      } else if (opened > 0 && isSql) {
        sentAfterOpening++
      }
      if (faults.loseCommit && !commitLost && text === "commit\0") {
        commitLost = true
        silent = true
      }
      delivery = delivery.then(async () => {
        if (deliveryMs > 0) await sleep(deliveryMs)
        if (!upstream.destroyed) upstream.write(message)
      })
    }
    // TCP may split or join messages, so only whole ones go on. The first has no type byte.
    let pending = Buffer.alloc(0)
    let started = false
    const receive = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      for (;;) {
        const header = started ? 1 : 0
        if (pending.length < header + 4) return
        const length = header + pending.readInt32BE(header)
        if (pending.length < length) return
        started = true
        forward(pending.subarray(0, length))
        pending = pending.subarray(length)
      }
    }
    client.on("data", (chunk: Buffer) => {
      const size = faults.fragmented ? 1 : chunk.length
      for (let start = 0; start < chunk.length; start += size) {
        receive(chunk.subarray(start, start + size))
      }
    })
    upstream.on("data", (chunk: Buffer) => {
      const delayMs = answerMs
      answerMs = 0
      answers = answers.then(async () => {
        if (delayMs > 0) await sleep(delayMs)
        if (!silent && !client.destroyed) client.write(chunk)
      })
    })
    // What was already on its way still reaches the server before the end of the connection.
    client.on("close", () => void delivery.then(() => upstream.end()))
    upstream.on("close", () => void answers.then(() => client.end()))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  const url = new URL(databaseUrl)
  url.hostname = "127.0.0.1"
  url.port = String(typeof address === "object" && address ? address.port : 0)
  return {
    url: url.toString(),
    sqlMessages: () => sqlMessages,
    opened: () => opened,
    sentAfterOpening: () => sentAfterOpening,
    close: async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      await closed
    },
  }
}

describe("GET /v1/admin/context", () => {
  const logs: string[] = []
  const harness = setupTestApp({}, { logDestination: { write: (line) => void logs.push(line) } })

  const query = async <T extends object>(sql: string, values: unknown[] = []) =>
    (await harness.database.pool.query<T>(sql, values)).rows

  const get = (url: string, cookie?: string) =>
    harness.app.inject({ method: "GET", url, headers: cookie ? { cookie } : {} })
  const readContext = (cookie?: string) => get("/v1/admin/context", cookie)

  // In no order: two entries of the same millisecond have no defined one.
  const audits = (userId: string) =>
    query(
      `select action, resource_type, resource_id, decision, reason, operation_id
         from app.audit_entry where actor_key = $1 and action = 'admin-context.read'`,
      [`user:${userId}`]
    )

  const countContextAudits = async () => {
    const [row] = await query<{ total: number }>(
      "select count(*)::int as total from app.audit_entry where action = 'admin-context.read'"
    )
    return row?.total
  }

  const businessRows = async () => ({
    operations: await harness.countRows("app.operation"),
    events: await harness.countRows("app.domain_event"),
    jobs: await harness.countRows("pgboss.job"),
  })

  const sessionTimes = async (userId: string) => {
    const [row] = await query<{ expires_at: Date; expires: string; updated: string }>(
      `select expires_at, expires_at::text as expires, updated_at::text as updated
         from auth.session where user_id = $1`,
      [userId]
    )
    return {
      expiresAt: row!.expires_at.toISOString(),
      expires: row!.expires,
      updated: row!.updated,
    }
  }

  const expectError = async (cookie: string | undefined, status: number, code: string) => {
    const response = await readContext(cookie)
    expect(response.statusCode).toBe(status)
    expect(response.json()).toEqual({ error: { code } })
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["set-cookie"]).toBeUndefined()
  }

  const expectCapabilities = async (cookie: string, expected: unknown[]) => {
    const response = await readContext(cookie)
    expect(response.statusCode).toBe(200)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.json<{ capabilities: unknown[] }>().capabilities).toEqual(expected)
  }

  const signInAdmin = async (locales: Locales) => {
    const user = await harness.signIn()
    const grantId = await harness.grant(user.userId, "admin", locales)
    return { ...user, grantId }
  }

  // Resolves only when the removal of the session is stored.
  const signOut = async ({ userId, cookie }: { userId: string; cookie: string }) => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/auth/sign-out",
      headers: { cookie, origin: WEB_ORIGIN },
    })
    expect(response.statusCode).toBe(200)
    expect(await query("select id from auth.session where user_id = $1", [userId])).toEqual([])
  }

  it("forbids a session without a grant and audits the refusal", async () => {
    const user = await harness.signIn()
    const before = await businessRows()

    await expectError(user.cookie, 403, "forbidden")

    expect(await audits(user.userId)).toEqual([audit("denied", "no_grant")])
    expect(await businessRows()).toEqual(before)
  })

  it("answers only capabilities and the session expiry to an admin in pt-BR", async () => {
    const user = await signInAdmin(["pt-BR"])
    const before = await businessRows()
    const startedAt = Date.now()

    const response = await readContext(user.cookie)

    expect(response.statusCode).toBe(200)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["set-cookie"]).toBeUndefined()
    expect(response.json()).toEqual({
      capabilities: capabilities("pt-BR"),
      expiresAt: (await sessionTimes(user.userId)).expiresAt,
    })
    expect(await audits(user.userId)).toEqual([audit("allowed", null)])
    const [entry] = await query<{ trace_id: string; occurred_at: Date }>(
      "select trace_id, occurred_at from app.audit_entry where actor_key = $1",
      [`user:${user.userId}`]
    )
    expect(entry?.trace_id).toMatch(/^[0-9a-f]{32}$/)
    expect(entry?.occurred_at.getTime()).toBeGreaterThanOrEqual(startedAt)
    expect(entry?.occurred_at.getTime()).toBeLessThanOrEqual(Date.now())
    expect(await businessRows()).toEqual(before)
  })

  // A locked row keeps the locker in `xmax`; an inserted one keeps its author in `xmin`.
  it("locks the grants and writes the audit in one transaction", async () => {
    const user = await signInAdmin(["en"])

    await expectCapabilities(user.cookie, capabilities("en"))

    const rows = await query<{ locker: string; author: string }>(
      `select g.xmax::text as locker, a.xmin::text as author
         from app.access_grant g
         join app.audit_entry a on a.organization_id = g.organization_id
        where g.id = $1 and a.actor_key = $2`,
      [user.grantId, `user:${user.userId}`]
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]?.locker).toBe(rows[0]?.author)
  })

  it("requires a session and audits nothing without one", async () => {
    const before = await countContextAudits()

    await expectError(undefined, 401, "unauthenticated")
    await expectError("better-auth.session_token=unknown.signature", 401, "unauthenticated")

    expect(await countContextAudits()).toBe(before)
  })

  it("covers both locales for an owner with a restricted list", async () => {
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", ["pt-BR"])

    await expectCapabilities(user.cookie, capabilities("en", "pt-BR"))
  })

  it("unions the locales of active admin grants and ignores a revoked owner", async () => {
    const user = await harness.signIn()
    await harness.revoke(await harness.grant(user.userId, "owner", "all"))
    await harness.grant(user.userId, "admin", ["pt-BR"])
    await expectCapabilities(user.cookie, capabilities("pt-BR"))

    await harness.grant(user.userId, "admin", ["en"])
    await expectCapabilities(user.cookie, capabilities("en", "pt-BR"))
  })

  it("forbids an expired grant and a grant of another organization", async () => {
    const user = await harness.signIn()
    await insertGrant(harness.fixtureDb, {
      organizationId: harness.context.config.organizationId,
      userId: user.userId,
      role: "owner",
      locales: "all",
      grantedBy: null,
      expiresAt: new Date(Date.now() - 1_000),
    })
    const otherOrganization = await harness.database.createOrganization()
    await harness.grant(user.userId, "owner", "all", otherOrganization)

    await expectError(user.cookie, 403, "forbidden")

    expect(await audits(user.userId)).toEqual([audit("denied", "grant_expired")])
  })

  it("keeps apart two subjects and two organizations that share grant ids", async () => {
    const organizationId = harness.context.config.organizationId
    const otherOrganization = await harness.database.createOrganization()
    const twin = async (userId: string, own: Locales, other: Locales) => {
      const id = await harness.grant(userId, "admin", own)
      const otherId = await harness.grant(userId, "admin", other, otherOrganization)
      await query("update app.access_grant set id = $1 where organization_id = $2 and id = $3", [
        id,
        otherOrganization,
        otherId,
      ])
      const rows = await query<{ organization_id: string }>(
        "select organization_id from app.access_grant where id = $1",
        [id]
      )
      expect(rows.map((row) => row.organization_id).sort()).toEqual(
        [organizationId, otherOrganization].sort()
      )
    }
    const first = await harness.signIn()
    const second = await harness.signIn()
    await twin(first.userId, ["pt-BR"], ["en"])
    await twin(second.userId, ["en"], ["pt-BR"])

    await expectCapabilities(first.cookie, capabilities("pt-BR"))
    await expectCapabilities(second.cookie, capabilities("en"))
  })

  it("offers no contact action to an admin without locales, as the list does", async () => {
    const user = await signInAdmin([])

    await expectCapabilities(user.cookie, [OPERATION])
    expect((await get("/v1/admin/contact-messages", user.cookie)).statusCode).toBe(403)
  })

  it("reads the grants again after a revocation", async () => {
    const user = await signInAdmin(["pt-BR"])
    await expectCapabilities(user.cookie, capabilities("pt-BR"))
    expect(await audits(user.userId)).toEqual([audit("allowed", null)])

    await harness.revoke(user.grantId)

    await expectError(user.cookie, 403, "forbidden")
    const recorded = await audits(user.userId)
    expect(recorded).toHaveLength(2)
    expect(recorded).toEqual(
      expect.arrayContaining([audit("allowed", null), audit("denied", "grant_revoked")])
    )
    expect((await get("/v1/admin/contact-messages", user.cookie)).statusCode).toBe(403)
  })

  it("stops answering after sign-out and after the session expires", async () => {
    const signedOut = await signInAdmin(["en"])
    await expectCapabilities(signedOut.cookie, capabilities("en"))
    await signOut(signedOut)
    await expectError(signedOut.cookie, 401, "unauthenticated")

    const expired = await signInAdmin(["en"])
    await expectCapabilities(expired.cookie, capabilities("en"))
    await query(
      "update auth.session set expires_at = now() - interval '1 second' where user_id = $1",
      [expired.userId]
    )
    await expectError(expired.cookie, 401, "unauthenticated")
    // Better Auth removes the expired session, and the 401 keeps that removal.
    const kept = await query("select id from auth.session where user_id = $1", [expired.userId])
    expect(kept).toEqual([])

    expect(await audits(signedOut.userId)).toEqual([audit("allowed", null)])
    expect(await audits(expired.userId)).toEqual([audit("allowed", null)])
  })

  it("does not renew a session that is due, unlike the routes of P2", async () => {
    const user = await signInAdmin(["en"])
    // Due: Better Auth renews once less than `expiresIn - updateAge` (6 of 7 days) is left.
    await query(
      `update auth.session
          set expires_at = now() + interval '1 hour', updated_at = now() - interval '2 days'
        where user_id = $1`,
      [user.userId]
    )
    const due = await sessionTimes(user.userId)

    const response = await readContext(user.cookie)

    expect(response.statusCode).toBe(200)
    expect(response.json<{ expiresAt: string }>().expiresAt).toBe(due.expiresAt)
    expect(response.headers["set-cookie"]).toBeUndefined()
    expect(await sessionTimes(user.userId)).toEqual(due)

    // The control that the session was due: a route of P2 renews it, as before.
    expect((await get("/v1/admin/contact-messages", user.cookie)).statusCode).toBe(200)
    expect((await sessionTimes(user.userId)).expires).not.toBe(due.expires)
  })

  it("refuses a field sent by the client without reading any grant", async () => {
    const user = await signInAdmin(["en"])

    const response = await get("/v1/admin/context?disableRefresh=false", user.cookie)

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({
      error: { code: "validation_failed", fields: [{ path: "query", code: "invalid_query" }] },
    })
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(await audits(user.userId)).toEqual([])
  })

  it("changes no state for an absent, null or foreign origin", async () => {
    const user = await signInAdmin(["en"])
    const before = await businessRows()
    const session = await sessionTimes(user.userId)

    for (const origin of [undefined, "null", "https://attacker.example.com"]) {
      const response = await harness.app.inject({
        method: "GET",
        url: "/v1/admin/context",
        headers: { cookie: user.cookie, ...(origin ? { origin } : {}) },
      })
      expect(response.statusCode).toBe(200)
      expect(response.headers["access-control-allow-origin"]).toBeUndefined()
    }
    // The guard of P2 on state changes, with the literal `null` origin.
    const erasure = await harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${randomUUID()}/erasure`,
      headers: { cookie: user.cookie, origin: "null", "idempotency-key": randomUUID() },
      payload: { confirm: true },
    })
    expect(erasure.statusCode).toBe(403)
    expect(erasure.json()).toEqual({ error: { code: "origin_not_allowed" } })

    expect(await businessRows()).toEqual(before)
    expect(await sessionTimes(user.userId)).toEqual(session)
  })

  it("does not let operation.read reach the operation of another actor", async () => {
    const submitted = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": randomUUID() },
      payload: {
        name: "Example Person",
        email: "person@example.com",
        message: "Hello, I would like to talk.",
        locale: "en",
      },
    })
    const author = await signInAdmin(["en"])
    const requested = await harness.app.inject({
      method: "POST",
      url: `/v1/admin/contact-messages/${submitted.json<{ id: string }>().id}/erasure`,
      headers: { cookie: author.cookie, origin: WEB_ORIGIN, "idempotency-key": randomUUID() },
      payload: { confirm: true },
    })
    expect(requested.statusCode).toBe(202)
    const operation = `/v1/admin/operations/${requested.json<{ operationId: string }>().operationId}`
    const other = await harness.signIn()
    await harness.grant(other.userId, "owner", "all")

    await expectCapabilities(other.cookie, capabilities("en", "pt-BR"))
    expect((await get(operation, author.cookie)).statusCode).toBe(200)
    expect((await get(operation, other.cookie)).statusCode).toBe(404)
  })

  it.each([
    ["sessions", "auth", "session"],
    ["grants", "app", "access_grant"],
    ["audit entries", "app", "audit_entry"],
  ])("answers 503 while the %s cannot be used", async (_store, schema, table) => {
    const user = await signInAdmin(["en"])
    await expectCapabilities(user.cookie, capabilities("en"))

    await query(`alter table ${schema}.${table} rename to unavailable`)
    try {
      await expectError(user.cookie, 503, "unavailable")
    } finally {
      await query(`alter table ${schema}.unavailable rename to ${table}`)
    }

    await expectCapabilities(user.cookie, capabilities("en"))
    expect(await audits(user.userId)).toEqual([audit("allowed", null), audit("allowed", null)])
  })

  it("logs a failure of Better Auth in the trace of the request, without its content", async () => {
    const user = await signInAdmin(["en"])
    const traceId = randomUUID().replaceAll("-", "")

    await query("alter table auth.session rename to unavailable")
    logs.length = 0
    try {
      const response = await harness.app.inject({
        method: "GET",
        url: "/v1/admin/context",
        headers: { cookie: user.cookie, traceparent: `00-${traceId}-${"1".repeat(16)}-01` },
      })
      expect(response.statusCode).toBe(503)
      expect(response.json()).toEqual({ error: { code: "unavailable" } })
    } finally {
      await query("alter table auth.unavailable rename to session")
    }

    const entries = logs.map((line) => JSON.parse(line))
    const refused = entries.find(({ event }) => event === "admin-context.unavailable")
    expect(refused).toMatchObject({
      reason: "session_read_failed",
      error_code: "42P01",
      trace_id: traceId,
      span_id: expect.stringMatching(/^[0-9a-f]{16}$/),
    })
    const fromBetterAuth = entries.filter(({ event }) => event === "auth.log")
    expect(fromBetterAuth.length).toBeGreaterThan(0)
    for (const entry of fromBetterAuth) {
      expect(entry).toMatchObject({ trace_id: traceId, span_id: refused.span_id })
    }
    // The error that Better Auth logs carries the statement and the session token.
    const token = decodeURIComponent(user.cookie.slice(user.cookie.indexOf("=") + 1)).split(".")[0]!
    for (const content of [token, user.userId, "select ", "Failed query", "does not exist"]) {
      expect(logs.join("")).not.toContain(content)
    }
  })

  it("answers 503 when the transaction fails at commit", async () => {
    const user = await signInAdmin(["en"])
    await expectCapabilities(user.cookie, capabilities("en"))

    await query(`
      create function public.refuse_context_commit() returns trigger language plpgsql as
      $$ begin raise exception 'failure at commit'; end $$;
      create constraint trigger refuse_context_commit after insert on app.audit_entry
        deferrable initially deferred
        for each row when (new.action = 'admin-context.read')
        execute function public.refuse_context_commit();
    `)
    try {
      await expectError(user.cookie, 503, "unavailable")
    } finally {
      await query(`
        drop trigger refuse_context_commit on app.audit_entry;
        drop function public.refuse_context_commit();
      `)
    }

    await expectCapabilities(user.cookie, capabilities("en"))
    expect(await audits(user.userId)).toEqual([audit("allowed", null), audit("allowed", null)])
  })

  it.each([
    ["the sessions are", "lock table auth.session in access exclusive mode"],
    ["the grants are", "select 1 from app.access_grant for update"],
    ["the audit is", "lock table app.audit_entry in share mode"],
  ])("answers 503 and frees the pool while %s locked", async (_store, lock) => {
    const user = await signInAdmin(["en"])
    await expectCapabilities(user.cookie, capabilities("en"))
    const ready = async () => (await get("/health/ready")).statusCode
    const { pool } = harness.context

    const holder = await harness.database.pool.connect()
    try {
      await holder.query("begin")
      await holder.query(lock)
      const started = performance.now()

      // More requests than connections in the pool: the last ones wait for a connection.
      const requests = Promise.all(Array.from({ length: 15 }, () => readContext(user.cookie)))
      await vi.waitFor(() => expect(pool.waitingCount).toBeGreaterThan(0), { interval: 5 })
      // Queued behind them, a request of another route still gets its connection in time.
      expect(await ready()).toBe(200)

      for (const response of await requests) {
        expect(response.statusCode).toBe(503)
        expect(response.json()).toEqual({ error: { code: "unavailable" } })
        expect(response.headers["cache-control"]).toBe("no-store")
      }
      expect(performance.now() - started).toBeLessThan(3_000)

      // The lock is still held, and no statement is left waiting for it.
      await harness.database.waitForBlocked(0)
      expect(pool.waitingCount).toBe(0)
      expect(await ready()).toBe(200)
    } finally {
      await holder.query("rollback")
      holder.release()
    }

    expect(await audits(user.userId)).toEqual([audit("allowed", null)])
    await expectCapabilities(user.cookie, capabilities("en"))
    expect(await audits(user.userId)).toEqual([audit("allowed", null), audit("allowed", null)])
  })

  it("keeps two sessions apart while both transactions are open", async () => {
    const first = await signInAdmin(["en"])
    const second = await signInAdmin(["pt-BR"])
    const sessions = [first, second]
    const expiries = await Promise.all(
      sessions.map(async ({ userId }) => (await sessionTimes(userId)).expiresAt)
    )

    // Both have read their session and grants when they wait here to write the audit.
    const holder = await harness.database.pool.connect()
    let requests: Promise<Awaited<ReturnType<typeof readContext>>[]>
    try {
      await holder.query("begin")
      await holder.query("lock table app.audit_entry in share mode")
      requests = Promise.all(sessions.map(({ cookie }) => readContext(cookie)))
      await harness.database.waitForBlocked(2)
    } finally {
      await holder.query("rollback")
      holder.release()
    }

    expect((await requests).map((response) => response.json())).toEqual([
      { capabilities: capabilities("en"), expiresAt: expiries[0] },
      { capabilities: capabilities("pt-BR"), expiresAt: expiries[1] },
    ])
    for (const { userId } of sessions) {
      expect(await audits(userId)).toEqual([audit("allowed", null)])
    }
  })

  type Auxiliary = {
    context: ApiContext
    store: AdminContextStore
    relay: Awaited<ReturnType<typeof startRelay>>
    // Keeps the only connection for `ms`, so that the next request queues for it.
    occupy: (ms: number) => Promise<number>
  }

  // An API context whose pool has one connection, through the relay. Whatever fails in `work`, the
  // connection goes back once and the pool and the relay are closed.
  const withRelay = async (faults: Faults, work: (auxiliary: Auxiliary) => Promise<void>) => {
    const relay = await startRelay(harness.database.apiUrl, faults)
    const pool = new pg.Pool({
      connectionString: relay.url,
      max: 1,
      connectionTimeoutMillis: 2_000,
    })
    const stopPoolErrors = listenPoolErrors(pool, () => undefined)
    let free = () => {}
    const occupy = async (ms: number) => {
      const client = await pool.connect()
      let held = true
      free = () => {
        if (held) client.release()
        held = false
      }
      const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid")
      setTimeout(free, ms)
      return rows[0]!.pid
    }
    try {
      const context = { ...harness.context, pool }
      await work({ context, store: createAdminContextStore(context), relay, occupy })
    } finally {
      free()
      await closePool(pool)
      stopPoolErrors()
      await relay.close()
    }
  }

  // `lock` may also be a change: `work` can commit it, and otherwise it is rolled back.
  const whileLocked = async (
    lock: string,
    work: (holder: number, commit: () => Promise<unknown>) => Promise<void>
  ) => {
    const holder = await harness.database.pool.connect()
    try {
      await holder.query("begin")
      await holder.query(lock)
      const { rows } = await holder.query<{ pid: number }>("select pg_backend_pid() as pid")
      await work(rows[0]!.pid, () => holder.query("commit"))
    } finally {
      await holder.query("rollback").finally(() => holder.release())
    }
  }

  // What the route does in its transaction: session, grants and audit.
  const readAndAudit = (store: AdminContextStore, user: { userId: string; cookie: string }) =>
    store.run(async () => {
      const session = await store.auth.api.getSession({
        headers: new Headers({ cookie: user.cookie }),
        query: { disableCookieCache: true, disableRefresh: true },
      })
      const { organizationId } = harness.context.config
      const grants = await store.ports.grants.findForUser(organizationId, user.userId)
      await store.ports.audit.record({
        organizationId,
        actorKey: `user:${user.userId}`,
        action: "admin-context.read",
        resourceType: "admin-context",
        resourceId: null,
        decision: "allowed",
        reason: null,
        operationId: null,
        traceId: null,
        occurredAt: new Date(),
      })
      return { userId: session?.user.id, grants: grants.map(({ id }) => id) }
    })

  // The backend itself and every lock that it held or wanted.
  const tracesOf = async (pid: number) => {
    const { rows } = await harness.database.adminPool.query(
      `select pid from pg_stat_activity where pid = $1
       union all select pid from pg_locks where pid = $1`,
      [pid]
    )
    return rows
  }

  // Samples the backend until its first absence, which must be known by the deadline. The server
  // limit already ends before it, by the time reserved for the opening: that is the room to
  // observe, and nothing is added to the deadline.
  const expectEndedBy = async (backend: number, deadline: number) => {
    for (;;) {
      const askedAt = performance.now()
      const traces = await tracesOf(backend)
      if (traces.length === 0) {
        if (performance.now() <= deadline) return
        throw new Error("inconclusive: the end of the backend was only observed after the deadline")
      }
      if (askedAt >= deadline) throw new Error("the backend outlived the deadline")
      await sleep(10)
    }
  }

  const READ_SESSION = /^select .* from "auth"\."session"/
  const LOCK_GRANTS = /^select .* from "app"\."access_grant" .* for share/
  const WRITE_AUDIT = /^insert into "app"\."audit_entry"/

  // This backend waits at this statement, and only for this holder.
  const waitUntilBlocked = async (backend: number, holder: number, statement: RegExp) => {
    const blocked = await vi.waitFor(
      async () => {
        const { rows } = await harness.database.adminPool.query<{
          query: string
          blockers: number[]
        }>(
          `select query, pg_blocking_pids(pid) as blockers from pg_stat_activity
            where pid = $1 and wait_event_type = 'Lock'`,
          [backend]
        )
        expect(rows, `the backend never waited at ${statement}`).toHaveLength(1)
        return rows[0]
      },
      { timeout: 1_000, interval: 10 }
    )
    expect(blocked).toEqual({ query: expect.stringMatching(statement), blockers: [holder] })
  }

  type Response = Awaited<ReturnType<typeof readContext>>
  type Route = Auxiliary & {
    read: (cookie: string, headers?: Record<string, string>) => Promise<Response>
  }

  // The route itself, over the only connection of the relay.
  const withRoute = (faults: Faults, work: (route: Route) => Promise<void>) =>
    withRelay(faults, async (auxiliary) => {
      const app = await buildApp(auxiliary.context)
      const read: Route["read"] = async (cookie, headers) =>
        app.inject({ method: "GET", url: "/v1/admin/context", headers: { ...headers, cookie } })
      try {
        await app.ready()
        logs.length = 0
        await work({ ...auxiliary, read })
      } finally {
        await app.close()
      }
    })

  const expectUnavailable = (response: Response, failure: Record<string, string>) => {
    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({ error: { code: "unavailable" } })
    expect(response.headers["cache-control"]).toBe("no-store")
    const logged = logs.map((line) => JSON.parse(line)).find((entry) => entry.reason)
    expect(logged).toMatchObject({ event: "admin-context.unavailable", ...failure })
  }

  const BLOCK_COMMIT = `
    create function public.wait_at_commit() returns trigger language plpgsql as
    $$ begin perform pg_advisory_xact_lock(5051); return null; end $$;
    create constraint trigger wait_at_commit after insert on app.audit_entry
      deferrable initially deferred
      for each row when (new.action = 'admin-context.read')
      execute function public.wait_at_commit();
  `
  const UNBLOCK_COMMIT = `
    drop trigger if exists wait_at_commit on app.audit_entry;
    drop function if exists public.wait_at_commit();
  `

  it.each([
    {
      stage: "the session",
      lock: "lock table auth.session in access exclusive mode",
      statement: READ_SESSION,
    },
    {
      stage: "the grants",
      lock: "select 1 from app.access_grant for update",
      statement: LOCK_GRANTS,
    },
    {
      stage: "the audit",
      lock: "lock table app.audit_entry in share mode",
      statement: WRITE_AUDIT,
    },
    {
      stage: "the commit",
      lock: "select pg_advisory_xact_lock(5051)",
      statement: /^commit$/,
    },
  ])(
    "ends in the server, within the budget, a transaction blocked at $stage",
    async ({ stage, lock, statement }) => {
      const user = await signInAdmin(["en"])

      await withRelay({ answerMs: 100 }, async ({ store, occupy }) => {
        try {
          if (stage === "the commit") await query(BLOCK_COMMIT)
          await whileLocked(lock, async (holder) => {
            const backend = await occupy(300)
            const deadline = performance.now() + 1_000
            const outcome = readAndAudit(store, user).catch((error: unknown) => error)

            await waitUntilBlocked(backend, holder, statement)

            // The holder still has its lock: only the limit in the server can end the wait.
            await expectEndedBy(backend, deadline)
            expect(safeErrorCode(await outcome)).toBe("25P04")
          })
        } finally {
          await query(UNBLOCK_COMMIT)
        }

        expect(await audits(user.userId)).toEqual([])
        expect(await readAndAudit(store, user)).toEqual({
          userId: user.userId,
          grants: [user.grantId],
        })
        expect(await audits(user.userId)).toEqual([audit("allowed", null)])
      })
    }
  )

  it.each([
    ["BEGIN is delivered late", { deliveryMs: 400 }],
    ["the answer to BEGIN is late", { answerMs: 400 }],
  ])("discards the connection after a queue when %s", async (_case, faults) => {
    const user = await signInAdmin(["en"])

    await withRelay(faults, async ({ store, relay, occupy }) => {
      const backend = await occupy(300)

      await expect(readAndAudit(store, user)).rejects.toMatchObject({ reason: "admission_failed" })

      // The server may still receive the BEGIN that was on its way. It ends with nothing else, but
      // with no promise of when: the timeout is only that of the test.
      await vi.waitFor(async () => expect(await tracesOf(backend)).toEqual([]), {
        timeout: 5_000,
        interval: 20,
      })
      expect(relay.opened()).toBe(1)
      expect(relay.sentAfterOpening()).toBe(0)
      expect(await audits(user.userId)).toEqual([])

      await readAndAudit(store, user)
      expect(await audits(user.userId)).toEqual([audit("allowed", null)])
    })
  })

  it.each([
    ["whole", false],
    ["fragmented", true],
  ])(
    "keeps without any SQL a connection that the queue gives too late, in %s traffic",
    async (_traffic, fragmented) => {
      const user = await signInAdmin(["en"])

      await withRelay({ fragmented }, async ({ context, store, relay, occupy }) => {
        const backend = await occupy(900)
        // The query of control goes last on the only connection: once it is answered, whatever was
        // sent before it was counted, even if nobody waited for it.
        const sqlMessagesDuring = async (work: () => Promise<unknown>) => {
          const before = relay.sqlMessages()
          await work()
          const { rows } = await context.pool.query("select pg_backend_pid() as pid")
          expect(rows).toEqual([{ pid: backend }])
          return relay.sqlMessages() - before - 1
        }

        const late = () =>
          expect(readAndAudit(store, user)).rejects.toMatchObject({ reason: "admission_failed" })
        expect(await sqlMessagesDuring(late)).toBe(0)
        expect(await audits(user.userId)).toEqual([])

        // The same count does see a stray SELECT, in each of the two protocols.
        let stray: Promise<unknown> | undefined
        const simple = async () => {
          stray = context.pool.query("select 1")
        }
        expect(await sqlMessagesDuring(simple)).toBe(1)
        await stray
        const extended = () => context.pool.query("select $1::int", [1])
        expect(await sqlMessagesDuring(extended)).toBeGreaterThan(0)
      })
    }
  )

  it("answers 503 without capabilities when the commit is stored but not confirmed", async () => {
    const user = await signInAdmin(["en"])
    const traceId = randomUUID().replaceAll("-", "")
    const traceparent = `00-${traceId}-${"1".repeat(16)}-01`

    await withRoute({ loseCommit: true }, async ({ read }) => {
      const response = await read(user.cookie, { traceparent })

      expectUnavailable(response, { reason: "commit_unconfirmed", trace_id: traceId })
      // PostgreSQL did commit: only its answer was lost. The trace leads from the log to the audit.
      expect(await audits(user.userId)).toEqual([audit("allowed", null)])
      const stored = await query("select trace_id from app.audit_entry where actor_key = $1", [
        `user:${user.userId}`,
      ])
      expect(stored).toEqual([{ trace_id: traceId }])
    })
  })

  it("does not mix a session from before a logout with a revocation from after it", async () => {
    const user = await signInAdmin(["en"])

    await withRoute({}, async ({ occupy, read }) => {
      const revocation = `update app.access_grant set revoked_at = now() where id = '${user.grantId}'`
      await whileLocked(revocation, async (holder, commit) => {
        const backend = await occupy(0)
        const reading = read(user.cookie)
        await waitUntilBlocked(backend, holder, LOCK_GRANTS)

        await signOut(user)
        await commit()

        // A conflict between snapshots, and not the deadline.
        expectUnavailable(await reading, { reason: "transaction_failed", error_code: "40001" })
      })
    })

    expect(await audits(user.userId)).toEqual([])
    await expectError(user.cookie, 401, "unauthenticated")
    expect(await audits(user.userId)).toEqual([])
  })

  it("answers as before the revocation and the logout when it locks the grants first", async () => {
    const user = await signInAdmin(["en"])

    await withRoute({}, async ({ occupy, read }) => {
      await whileLocked("lock table app.audit_entry in share mode", async (holder, commit) => {
        const backend = await occupy(0)
        const reading = read(user.cookie)
        await waitUntilBlocked(backend, holder, WRITE_AUDIT)

        const revoking = harness.revoke(user.grantId)
        await vi.waitFor(
          async () => {
            const { rows } = await harness.database.adminPool.query(
              "select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
              [backend]
            )
            expect(rows, "the revocation never waited for the context").toHaveLength(1)
          },
          { timeout: 1_000, interval: 10 }
        )
        await signOut(user)
        await commit()

        const response = await reading
        expect(response.statusCode).toBe(200)
        expect(response.json()).toMatchObject({ capabilities: capabilities("en") })
        await revoking
      })
    })

    expect(await audits(user.userId)).toEqual([audit("allowed", null)])
    await expectError(user.cookie, 401, "unauthenticated")
    expect(await audits(user.userId)).toEqual([audit("allowed", null)])
  })

  it.each([
    {
      change: "renewed",
      sql: "update auth.session set expires_at = now() + interval '7 days'",
      next: 200,
    },
    { change: "removed", sql: "delete from auth.session", next: 401 },
  ])(
    "answers 503 once when the expired session that it removes is being $change",
    async ({ sql, next }) => {
      const user = await signInAdmin(["en"])
      await query(
        "update auth.session set expires_at = now() - interval '1 second' where user_id = $1",
        [user.userId]
      )

      await withRoute({}, async ({ occupy, read }) => {
        await whileLocked(`${sql} where user_id = '${user.userId}'`, async (holder, commit) => {
          const backend = await occupy(0)
          const reading = read(user.cookie)
          await waitUntilBlocked(backend, holder, /^delete from "auth"\."session"/)

          await commit()

          expectUnavailable(await reading, { reason: "session_read_failed", error_code: "40001" })
        })
      })

      expect(await audits(user.userId)).toEqual([])
      expect((await readContext(user.cookie)).statusCode).toBe(next)
    }
  )
})
