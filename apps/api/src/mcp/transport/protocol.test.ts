import { getEventListeners, once } from "node:events"
import { IncomingMessage, ServerResponse, STATUS_CODES } from "node:http"
import type { Socket } from "node:net"
import { duplexPair, PassThrough, Readable, Writable } from "node:stream"
import { isDeepStrictEqual } from "node:util"

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server"
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify"
import pino, { type Logger } from "pino"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { createSessions } from "../../../test/session-store.fixture.ts"
import type {
  Arrivals,
  AuthorizationResolver,
  AuthorizationResult,
  SessionBinding,
  Timer,
} from "./ports.ts"
import {
  createArrivals,
  createMcpHttp1Host,
  readMcpBody,
  registerMcpTransport,
  type McpTransportOptions,
} from "./routes.ts"

const ORIGIN = "https://portfolio.invalid"
const RESOURCE = `${ORIGIN}/mcp/portfolio`
const RESOURCE_METADATA = `${ORIGIN}/.well-known/oauth-protected-resource/mcp/portfolio`
const VERSION = "2025-11-25"
const EXPIRES_AT = new Date("2099-01-01T00:00:00.000Z")

const holder = (suffix: string) => ({
  reference: `reference-${suffix}`,
  authorizationId: `private-authorization-${suffix}`,
  organizationId: "organization-1",
  subjectId: `subject-${suffix}`,
  clientId: "client-1",
})
const GRANTS = new Map<string, AuthorizationResult>(
  ["a", "b"].map((suffix) => [
    `synthetic-token-${suffix}`,
    { kind: "authorized", ...holder(suffix), expiresAt: EXPIRES_AT },
  ])
)

// `synthetic-token-other` is the authorization of `a` with the given fields changed.
const resolveOther =
  (changed: Partial<ReturnType<typeof holder>>): AuthorizationResolver =>
  async ({ token }) => {
    if (token === "synthetic-token-other") {
      return { kind: "authorized", ...holder("a"), ...changed, expiresAt: EXPIRES_AT }
    }
    return GRANTS.get(token) ?? { kind: "unauthenticated" }
  }

// Tools and nothing else, with no notice of changes in their list.
const isToolsOnly = (capabilities: unknown) =>
  [{ tools: {} }, { tools: { listChanged: false } }].some((accepted) =>
    isDeepStrictEqual(capabilities, accepted)
  )

// A monotonic clock that only moves when the test says so.
const createClock = () => {
  const scheduled = new Set<{ at: number; expire: () => void }>()
  const delays: number[] = []
  let now = 1_000
  let reads = 0
  const lags = new Map<number, number>()
  const timer: Timer = {
    now: () => {
      const at = now
      now += lags.get(++reads) ?? 0
      return at
    },
    alarm: (at, expire) => {
      const task = { at, expire }
      scheduled.add(task)
      delays.push(at - now)
      return () => void scheduled.delete(task)
    },
  }
  // `pass` moves the time without running a timer, as when an answer gets there first.
  const pass = (ms: number) => {
    now += ms
  }
  const advance = (ms: number) => {
    pass(ms)
    for (const task of scheduled) {
      if (task.at > now) continue
      scheduled.delete(task)
      task.expire()
    }
  }
  // Time that passes right after a read, with no timer run, as when the process is preempted.
  const passAfterRead = (read: number, ms: number) => {
    lags.set(read, ms)
  }
  // The first read of a request is its arrival.
  const passAfterArrival = (ms: number) => passAfterRead(1, ms)
  const resolverDelays = () => delays.slice(1)
  return { timer, scheduled, resolverDelays, pass, advance, passAfterRead, passAfterArrival }
}

// Experimental values, for the tests only.
const LIMITS = {
  requestMs: 1_750,
  resolveMs: 250,
  maxPendingResolutions: 2,
  maxPendingClosures: 2,
  maxPendingContinuations: 2,
  maxPendingOpenings: 2,
  sessionTtlMs: 300_000,
}
const SERVER_INFO = { name: "portfolio-test", version: "0.0.0" }
const settle = () => new Promise((resolve) => setImmediate(resolve))

// The experimental host: it marks the arrival of each request first. `prepare` runs after that and
// before the transport is registered, for hooks of the host that the transport inherits.
const start = async (
  resolve?: AuthorizationResolver,
  timer?: Timer,
  prepare?: (app: FastifyInstance, arrivals: Arrivals) => void,
  marked = true,
  logger?: FastifyBaseLogger
) => {
  const resolved: Parameters<AuthorizationResolver>[0][] = []
  // Room for every session that a test opens: a full store is only for the test that asks for it.
  const sessions = createSessions(16)
  const app = Fastify(
    logger
      ? { loggerInstance: logger, logController: new LogController({ disableRequestLogging: true }) }
      : {}
  )
  onTestFinished(() => app.close())
  const arrivals = createArrivals(timer)
  if (marked) app.addHook("onRequest", arrivals.mark)
  prepare?.(app, arrivals)
  await registerMcpTransport(app, {
    origin: ORIGIN,
    clients: [],
    serverInfo: SERVER_INFO,
    authorize: async (input) => {
      resolved.push(input)
      if (resolve) return resolve(input)
      return GRANTS.get(input.token) ?? { kind: "unauthenticated" }
    },
    sessions: sessions.store,
    limits: LIMITS,
    arrivals,
    clock: { now: () => sessions.control.now },
  })
  await app.ready()
  const { store, opened, control } = sessions
  return { app, resolved, store, opened, control }
}

// An array is the same header in several lines, which injection keeps in `rawHeaders` as Node does.
const post = (
  app: FastifyInstance,
  message: object,
  headers: Record<string, string | string[]> = {}
) =>
  app.inject({
    method: "POST",
    url: "/mcp/portfolio",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    },
    payload: JSON.stringify(message),
  })

const initialize = (protocolVersion = VERSION) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" },
  },
})
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" }

const expectInputError = (response: Awaited<ReturnType<typeof post>>, code: -32700 | -32600) => {
  expect(response.statusCode).toBe(400)
  expect(response.headers["cache-control"]).toBe("no-store")
  expect(response.headers["content-type"]).toBe("application/json")
  expect(response.headers["content-length"]).toBe(String(Buffer.byteLength(response.body)))
  expect(response.headers).not.toHaveProperty("www-authenticate")
  expect(response.headers).not.toHaveProperty("mcp-session-id")
  expect(response.json()).toStrictEqual({
    jsonrpc: "2.0",
    id: null,
    error: { code, message: code === -32700 ? "Parse error" : "Invalid Request" },
  })
}

// The whole answer to an `initialize` that opened a session.
const expectOpened = (
  response: Awaited<ReturnType<typeof post>>,
  sessionId = "session-1",
  id: number | string = 1
) => {
  expect(response.statusCode).toBe(200)
  expect(response.headers["mcp-session-id"]).toBe(sessionId)
  expect(response.headers["cache-control"]).toBe("no-store")
  expect(response.headers["content-type"]).toBe("application/json")
  expect(response.headers["content-length"]).toBe(String(Buffer.byteLength(response.body)))
  expect(response.headers).not.toHaveProperty("www-authenticate")
  expect(response.json()).toStrictEqual({
    jsonrpc: "2.0",
    id,
    result: {
      protocolVersion: VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
    },
  })
}

// The servers of the SDK that the route makes, one for each call that it hands over.
const watchSdk = () => {
  const real = { connect: McpServer.prototype.connect, close: McpServer.prototype.close }
  const dispatched = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest")
  const connect = vi.spyOn(McpServer.prototype, "connect")
  const close = vi.spyOn(McpServer.prototype, "close")
  const restore = () => {
    for (const spy of [dispatched, connect, close]) spy.mockRestore()
  }
  onTestFinished(restore)
  return { real, dispatched, connect, close, restore }
}

// The client of the SDK over its Streamable HTTP transport, with the route answering in memory.
// Nothing leaves the origin and no redirect is followed. `rewrite` changes the initialize result.
const createClient = (app: FastifyInstance, rewrite?: (result: object) => object) => {
  const exchanges: { method: string; status: number }[] = []
  const refused: string[] = []
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    authProvider: { token: async () => "synthetic-token-a" },
    fetch: async (input, init) => {
      const url = new URL(input)
      const method = (init?.method ?? "GET") as "GET" | "POST" | "DELETE"
      if (url.origin !== ORIGIN) {
        refused.push(url.href)
        throw new Error("The request left the origin of the test")
      }
      const response = await app.inject({
        method,
        url: `${url.pathname}${url.search}`,
        headers: Object.fromEntries(new Headers(init?.headers)),
        ...(typeof init?.body === "string" ? { payload: init.body } : {}),
      })
      exchanges.push({ method, status: response.statusCode })
      if (response.statusCode >= 300 && response.statusCode < 400) {
        refused.push(url.href)
        throw new Error("The test follows no redirect")
      }

      const headers = new Headers()
      for (const [name, value] of Object.entries(response.headers)) {
        if (value !== undefined) headers.set(name, String(value))
      }
      let body = response.body
      if (rewrite && method === "POST" && response.statusCode === 200) {
        const message = response.json()
        body = JSON.stringify({ ...message, result: rewrite(message.result) })
        headers.delete("content-length")
      }
      return new Response(body === "" ? null : body, { status: response.statusCode, headers })
    },
  })
  const client = new Client({ name: "portfolio-protocol-test", version: "1.0.0" })
  onTestFinished(() => client.close())
  return { client, transport, exchanges, refused }
}

const bearer = (suffix: string) => ({ authorization: `Bearer synthetic-token-${suffix}` })
const inSession = (suffix: string, sessionId: string) => ({
  ...bearer(suffix),
  "mcp-session-id": sessionId,
  "mcp-protocol-version": VERSION,
})

describe("MCP authorization of each request (C04)", () => {
  it.each<[string, Record<string, string>]>([
    ["no credential", {}],
    ["a session cookie", { cookie: "session=synthetic-token-a" }],
    ["another scheme", { authorization: "Basic c3ludGhldGljOnN5bnRoZXRpYw==" }],
    ["a token under another scheme", { authorization: "Token synthetic-token-a" }],
    ["an empty Bearer", { authorization: "Bearer" }],
    ["a Bearer with only spaces", { authorization: "Bearer   " }],
    ["a comma between tokens", { authorization: "Bearer synthetic-token-a,synthetic-token-b" }],
    ["a trailing comma", { authorization: "Bearer synthetic-token-a," }],
    ["two terms", { authorization: "Bearer synthetic-token-a synthetic-token-b" }],
    ["no space after the scheme", { authorization: "Bearersynthetic-token-a" }],
    ["a tab after the scheme", { authorization: "Bearer\tsynthetic-token-a" }],
    ["a quoted token", { authorization: 'Bearer "synthetic-token-a"' }],
    ["padding before the end", { authorization: "Bearer synthetic=token" }],
    ["padding alone", { authorization: "Bearer ==" }],
  ])("answers a POST with %s with 401 and the canonical challenge", async (_case, headers) => {
    const { app, resolved, opened } = await start()

    const response = await post(app, initialize(), headers)

    expect(response.statusCode).toBe(401)
    expect(response.headers["www-authenticate"]).toBe(
      `Bearer resource_metadata="${RESOURCE_METADATA}"`
    )
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers).not.toHaveProperty("mcp-session-id")
    expect(resolved).toEqual([])
    expect(opened()).toEqual([])
  })

  it.each<[string, string[]]>([
    ["the same line twice", ["Bearer synthetic-token-a", "Bearer synthetic-token-a"]],
    ["two different tokens", ["Bearer synthetic-token-a", "Bearer synthetic-token-b"]],
    ["another scheme second", ["Bearer synthetic-token-a", "Basic c3ludGhldGljOnN5bnRoZXRpYw=="]],
    ["an empty line second", ["Bearer synthetic-token-a", ""]],
  ])("answers Authorization with %s with the canonical 401", async (_case, lines) => {
    const { app, resolved, opened } = await start()

    const response = await post(app, initialize(), { Authorization: lines })

    expect(response.statusCode).toBe(401)
    expect(response.headers["www-authenticate"]).toBe(
      `Bearer resource_metadata="${RESOURCE_METADATA}"`
    )
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers).not.toHaveProperty("mcp-session-id")
    expect(resolved).toEqual([])
    expect(opened()).toEqual([])
  })

  // Injection lowercases header names, while a real server keeps them as sent: this hook gives each
  // line another casing before the transport reads them.
  it.each<[string, string[], number, number]>([
    ["one line", ["Bearer synthetic-token-unknown"], 1, 1],
    ["two lines", ["Bearer synthetic-token-unknown", "Bearer synthetic-token-unknown"], 2, 0],
  ])("counts Authorization in any casing: %s", async (_case, lines, renamed, calls) => {
    let seen = 0
    const { app, resolved } = await start(undefined, undefined, (instance) => {
      instance.addHook("onRequest", async ({ raw }) => {
        raw.rawHeaders.forEach((name, index) => {
          if (index % 2 !== 0 || name !== "authorization") return
          raw.rawHeaders[index] = seen++ === 0 ? "Authorization" : "AUTHORIZATION"
        })
      })
    })

    const response = await post(app, initialize(), { authorization: lines })

    expect(seen).toBe(renamed)
    expect(response.statusCode).toBe(401)
    expect(resolved).toHaveLength(calls)
  })

  it.each<[string, Record<string, string | string[]>]>([
    ["the own origin", { origin: ORIGIN }],
    [
      "an origin with two credentials",
      { origin: ORIGIN, authorization: ["Bearer synthetic-token-a", "Bearer synthetic-token-b"] },
    ],
    ["another origin with a token", { origin: "https://attacker.invalid", ...bearer("a") }],
    ["a null origin", { origin: "null" }],
    ["an empty origin", { origin: "" }],
  ])("refuses %s with 403 while no origin is allowed", async (_case, headers) => {
    const { app, resolved, opened } = await start()

    const response = await post(app, initialize(), headers)

    expect(response.statusCode).toBe(403)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers).not.toHaveProperty("www-authenticate")
    expect(response.headers).not.toHaveProperty("mcp-session-id")
    expect(resolved).toEqual([])
    expect(opened()).toEqual([])
  })

  it("refuses an Origin before looking at the media type or the body", async () => {
    const { app } = await start()

    const response = await app.inject({
      method: "POST",
      url: "/mcp/portfolio",
      headers: { origin: ORIGIN, "content-type": "text/xml" },
      payload: "<not-json",
    })

    expect(response.statusCode).toBe(403)
    expect(response.headers["cache-control"]).toBe("no-store")
  })

  it("refuses an unknown token and gives the resolver only the token and the resource", async () => {
    const { app, resolved, opened } = await start()

    const response = await post(app, initialize(), {
      authorization: "Bearer synthetic-token-unknown",
      host: "attacker.invalid",
      "x-organization-id": "organization-2",
      "x-user-id": "subject-b",
    })

    expect(response.statusCode).toBe(401)
    expect(response.headers["www-authenticate"]).toBe(
      `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`
    )
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.body).not.toContain("synthetic-token-unknown")
    expect(resolved).toStrictEqual([
      { token: "synthetic-token-unknown", resource: RESOURCE, signal: expect.any(AbortSignal) },
    ])
    expect(opened()).toEqual([])
  })

  it("answers 403 with the minimum public scope when the token does not reach it", async () => {
    const { app, opened } = await start(async () => ({ kind: "insufficient-scope" }))

    const response = await post(app, initialize(), bearer("a"))

    expect(response.statusCode).toBe(403)
    expect(response.headers["www-authenticate"]).toBe(
      'Bearer error="insufficient_scope", scope="portfolio:operation:read", ' +
        `resource_metadata="${RESOURCE_METADATA}"`
    )
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(opened()).toEqual([])
  })

  it.each<[string, AuthorizationResolver]>([
    ["says that it is unavailable", async () => ({ kind: "unavailable" })],
    [
      "fails",
      async () => {
        throw new Error("synthetic-private-detail")
      },
    ],
  ])("answers 503, never 401, when the resolver %s", async (_case, resolve) => {
    const { app, opened } = await start(resolve)

    const response = await post(app, initialize(), bearer("a"))

    expect(response.statusCode).toBe(503)
    expect(response.headers).not.toHaveProperty("www-authenticate")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.body).not.toContain("synthetic-private-detail")
    expect(opened()).toEqual([])
  })

  it("hands the resolver a token with every character that RFC 6750 allows", async () => {
    const { app, resolved } = await start()
    const token = "aZ09-._~+/=="

    const response = await post(app, initialize(), { authorization: `bEARER   ${token}` })

    expect(response.statusCode).toBe(401)
    expect(response.headers["www-authenticate"]).toBe(
      `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`
    )
    expect(resolved).toStrictEqual([
      { token, resource: RESOURCE, signal: expect.any(AbortSignal) },
    ])
  })

  it("asks the resolver again on every request", async () => {
    let revoked = false
    const { app, resolved } = await start(async ({ token }) => {
      const grant = revoked ? undefined : GRANTS.get(token)
      return grant ?? { kind: "unauthenticated" }
    })
    await post(app, initialize(), bearer("a"))
    revoked = true

    const response = await post(app, initialize(), bearer("a"))

    expect(response.statusCode).toBe(401)
    expect(response.headers["www-authenticate"]).toBe(
      `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`
    )
    expect(resolved).toHaveLength(2)
  })

  it("opens one session for a well formed token authorized in time", async () => {
    const { app, resolved, opened } = await start()

    const response = await post(app, initialize(), bearer("a"))

    expectOpened(response)
    expect(resolved).toStrictEqual([
      { token: "synthetic-token-a", resource: RESOURCE, signal: expect.any(AbortSignal) },
    ])
    expect(opened()).toHaveLength(1)
  })

  it("reports malformed JSON without opening a session after admitting the headers", async () => {
    const entries: string[] = []
    const logger = pino({ level: "trace" }, { write: (line: string) => entries.push(line) })
    const onSend = vi.fn()
    const { app, resolved, opened } = await start(
      undefined,
      undefined,
      (instance) => {
        instance.addHook("onSend", async () => {
          onSend()
        })
      },
      true,
      logger
    )

    const response = await app.inject({
      method: "POST",
      url: "/mcp/portfolio",
      headers: {
        ...bearer("a"),
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      payload: '{"id":"synthetic-private",',
    })

    expectInputError(response, -32700)
    expect(resolved).toStrictEqual([
      { token: "synthetic-token-a", resource: RESOURCE, signal: expect.any(AbortSignal) },
    ])
    expect(onSend).not.toHaveBeenCalled()
    expect(entries).toEqual([])
    expect(opened()).toEqual([])
  })

  it("answers 503 when the resolver has not answered in 250 ms, and not before", async () => {
    const clock = createClock()
    const { app, opened, resolved } = await start(() => new Promise<never>(() => {}), clock.timer)
    let status: number | undefined
    const answer = post(app, initialize(), bearer("a")).then((response) => {
      status = response.statusCode
      return response
    })
    await vi.waitFor(() => expect(resolved).toHaveLength(1))

    clock.advance(249)
    await new Promise((resolve) => setImmediate(resolve))
    expect(status).toBeUndefined()
    clock.advance(1)
    const response = await answer

    expect(response.statusCode).toBe(503)
    expect(response.headers).not.toHaveProperty("www-authenticate")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(clock.resolverDelays()).toEqual([250])
    expect(clock.scheduled.size).toBe(0)
    expect(opened()).toEqual([])
  })

  it.each<[string, AuthorizationResult]>([
    ["a valid", { kind: "authorized", ...holder("a"), expiresAt: EXPIRES_AT }],
    ["a refusing", { kind: "unauthenticated" }],
  ])("answers 503 to %s answer that only arrives at the deadline", async (_case, result) => {
    const clock = createClock()
    const { app } = await start(async () => {
      clock.pass(250)
      return result
    }, clock.timer)

    const response = await post(app, initialize(), bearer("a"))

    expect(response.statusCode).toBe(503)
    expect(response.headers).not.toHaveProperty("www-authenticate")
    expect(clock.scheduled.size).toBe(0)
  })

  it("releases the timer of a resolver that answers in time", async () => {
    const clock = createClock()
    const { app } = await start(async () => {
      clock.pass(249)
      return { kind: "unauthenticated" }
    }, clock.timer)

    const response = await post(app, initialize(), bearer("a"))

    expect(response.statusCode).toBe(401)
    expect(clock.resolverDelays()).toEqual([250])
    expect(clock.scheduled.size).toBe(0)
  })

  it("keeps the deadline with the clock of the system when none is given", async () => {
    const { app } = await start(() => new Promise<never>(() => {}))
    const before = performance.now()

    const response = await post(app, initialize(), bearer("a"))

    expect(response.statusCode).toBe(503)
    expect(performance.now() - before).toBeGreaterThanOrEqual(240)
  })
})

const postTo = (app: FastifyInstance, url: string, headers: Record<string, string>) =>
  app.inject({
    method: "POST",
    url,
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    },
    payload: JSON.stringify(initialize()),
  })

describe("MCP path as it was sent (C04)", () => {
  it.each([
    "/mcp/%70ortfolio",
    "/mcp/portfoli%6F",
    "/%6Dcp/portfolio",
    "/mcp/%70ortfolio?next=/mcp/portfolio",
  ])("closes %s, which Fastify routes here, before anything else", async (url) => {
    const { app, resolved, opened } = await start()

    const sent: Record<string, string>[] = [{}, bearer("a"), { origin: ORIGIN }]
    for (const headers of sent) {
      const response = await postTo(app, url, headers)

      expect(response.statusCode).toBe(404)
      expect(response.headers["cache-control"]).toBe("no-store")
      expect(response.headers).not.toHaveProperty("www-authenticate")
      expect(response.headers).not.toHaveProperty("mcp-session-id")
    }
    expect(resolved).toEqual([])
    expect(opened()).toEqual([])
  })

  it("keeps the query apart from the path and from the resource", async () => {
    const { app, resolved } = await start()

    const response = await postTo(app, "/mcp/portfolio?resource=%68ttps://attacker.invalid", {
      authorization: "Bearer synthetic-token-unknown",
    })

    expect(response.statusCode).toBe(401)
    expect(response.headers["www-authenticate"]).toBe(
      `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`
    )
    expect(resolved[0]?.resource).toBe(RESOURCE)
  })
})

describe("MCP media and framing admission (C04)", () => {
  type HeaderOverrides = Record<string, string | string[] | null>
  // Only a whole `initialize`, accent included, gets past the message boundary and opens.
  const { params, ...envelope } = initialize()
  const clientInfo = { ...params.clientInfo, name: "é" }
  const message = JSON.stringify({ ...envelope, params: { ...params, clientInfo } })
  const exactBody = Buffer.from(message + " ".repeat(16_384 - Buffer.byteLength(message)))
  const splitCharacter = exactBody.indexOf(0xc3) + 1
  const initializeBody = Buffer.from(JSON.stringify(initialize()))
  const send = (
    app: FastifyInstance,
    overrides: HeaderOverrides,
    credentials: Record<string, string> = bearer("a"),
    payload: Buffer | Readable = initializeBody
  ) => {
    const headers: Record<string, string | string[]> = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...credentials,
    }
    for (const [name, value] of Object.entries(overrides)) {
      if (value === null) delete headers[name]
      else headers[name] = value
    }
    // Injection adds Content-Length to a Buffer even when Transfer-Encoding is present.
    const transferOnly =
      headers["transfer-encoding"] !== undefined && headers["content-length"] === undefined
    return app.inject({
      method: "POST",
      url: "/mcp/portfolio?query=synthetic-private",
      headers,
      payload:
        transferOnly && Buffer.isBuffer(payload)
          ? Readable.from([payload], { objectMode: false })
          : payload,
    })
  }

  it.each<[string, HeaderOverrides, number, Buffer?]>([
    ["literal JSON and SSE media headers", {}, 200],
    ["JSON with UTF-8", { "content-type": 'Application/JSON; Charset="UTF-8"' }, 200],
    ["identity coding", { "content-encoding": "Identity" }, 200],
    ["identity coding with leading and trailing OWS", { "content-encoding": "\t Identity \t" }, 200],
    ["an interior tab in the content coding", { "content-encoding": "iden\ttity" }, 415],
    ["non-OWS after the content coding", { "content-encoding": "identity\u00a0" }, 415],
    ["missing Content-Type", { "content-type": null }, 415],
    ["a JSON-like type", { "content-type": "application/json-extra" }, 415],
    ["non-UTF-8 content", { "content-type": "application/json; charset=iso-8859-1" }, 415],
    ["ambiguous charset", { "content-type": "application/json; charset=utf-8; charset=ascii" }, 415],
    ["two Content-Type lines", { "content-type": ["application/json", "application/json"] }, 415],
    ["unsupported content coding", { "content-encoding": "gzip" }, 415],
    ["two content coding lines", { "content-encoding": ["identity", "identity"] }, 415],
    ["missing Accept", { accept: null }, 406],
    [
      "case, weights and two Accept lines",
      { accept: ["Application/JSON; Q=0.125", "TEXT/Event-Stream;q=1.000"] },
      200,
    ],
    [
      "quoted separators in another range",
      { accept: 'text/plain; note="x,\\"y;z", application/json, text/event-stream' },
      200,
    ],
    ["q=0 with a wildcard", { accept: "application/json;q=0.000, */*;q=1, text/event-stream" }, 406],
    ["invalid weight", { accept: "application/json;q=1.001, text/event-stream" }, 406],
    ["duplicate weight", { accept: "application/json;q=0;q=1, text/event-stream" }, 406],
    ["wildcards instead of explicit media", { accept: "application/*, text/*" }, 406],
    [
      "false suffixes and substrings",
      { accept: "application/jsonl, custom/text-event-stream, text/event-stream-extra" },
      406,
    ],
    [
      "types inside a quoted parameter",
      { accept: 'text/plain; note="x, application/json, text/event-stream, y"' },
      406,
    ],
    [
      "unterminated quoted parameter",
      { accept: 'application/json, text/event-stream; note="synthetic-private' },
      406,
    ],
    ["16 KiB exactly", { "content-length": "16384" }, 200, exactBody],
    ["16 KiB with leading zeros", { "content-length": "00016384" }, 200, exactBody],
    ["16 KiB with leading and trailing OWS", { "content-length": " \t16384\t " }, 200, exactBody],
    ["a length containing only OWS", { "content-length": " \t " }, 400],
    ["OWS inside the length", { "content-length": " \t16 \t384\t " }, 400],
    ["non-OWS before the length", { "content-length": "\t\u00a016384 " }, 400],
    ["a vertical tab after the length", { "content-length": "16384\u000b " }, 400],
    ["one byte over 16 KiB", { "content-length": "16385" }, 413],
    ["one byte over 16 KiB with OWS", { "content-length": "\t 16385 \t" }, 413],
    ["a very large decimal", { "content-length": "9".repeat(320) }, 413],
    ["a signed length", { "content-length": "+1" }, 400],
    ["a length in exponent notation", { "content-length": "1e4" }, 400],
    ["two identical length lines", { "content-length": ["0", "0"] }, 400],
    ["a comma-delimited length", { "content-length": "0, 0" }, 400],
    ["single chunked framing", { "transfer-encoding": "Chunked" }, 200],
    ["chunked framing with leading and trailing OWS", { "transfer-encoding": " \tChunked\t " }, 200],
    ["an interior space in the transfer coding", { "transfer-encoding": "chun ked" }, 400],
    ["non-OWS before the transfer coding", { "transfer-encoding": "\u00a0chunked" }, 400],
    ["both framing headers", { "content-length": "16385", "transfer-encoding": "chunked" }, 400],
    ["two transfer-coding lines", { "transfer-encoding": ["chunked", "chunked"] }, 400],
    ["unsupported transfer coding", { "transfer-encoding": "gzip, chunked" }, 400],
  ])("admits or refuses %s without invoking the Fastify parser", async (_case, headers, status, payload) => {
    const parsed = vi.fn()
    let rawHeaders: string[] = []
    const { app, resolved, opened } = await start(undefined, undefined, (instance) => {
      instance.addHook("onRequest", async (request) => {
        rawHeaders = [...request.raw.rawHeaders]
      })
      instance.addHook("preParsing", async (_request, _reply, payload) => {
        parsed()
        return payload
      })
    })

    const response = await send(app, headers, undefined, payload)

    const rawValues = (name: string) =>
      rawHeaders.filter((_, index) => index % 2 === 1 && rawHeaders[index - 1] === name)
    const lines = (value: HeaderOverrides[string] | undefined) => (value == null ? [] : [value].flat())
    const transferEncoding = headers["transfer-encoding"]
    const contentLength =
      headers["content-length"] ??
      (transferEncoding == null ? String((payload ?? initializeBody).length) : undefined)
    expect(rawValues("transfer-encoding")).toEqual(lines(transferEncoding))
    expect(rawValues("content-length")).toEqual(lines(contentLength))
    expect(response.statusCode).toBe(status)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["www-authenticate"]).toBeUndefined()
    if (status === 200) expectOpened(response)
    else {
      expect(response.headers["content-length"]).toBe("0")
      expect(response.body).toBe("")
    }
    expect(JSON.stringify(response.headers)).not.toContain("synthetic-")
    expect(resolved).toHaveLength(1)
    expect(opened()).toHaveLength(status === 200 ? 1 : 0)
    expect(parsed).not.toHaveBeenCalled()
  })

  it("accepts zero framing bytes but reports a JSON parse error for the empty message", async () => {
    const { app, resolved, opened } = await start()

    const response = await send(app, { "content-length": "0" }, undefined, Buffer.alloc(0))

    expectInputError(response, -32700)
    expect(resolved).toHaveLength(1)
    expect(opened()).toEqual([])
  })

  it.each<[string, Record<string, string>, number]>([
    ["missing Bearer", {}, 0],
    ["malformed Bearer", { authorization: "Bearer synthetic,private" }, 0],
    ["unrecognized Bearer", bearer("unknown"), 1],
  ])("preserves the challenge for %s even on bad media and framing", async (_case, credentials, calls) => {
    const { app, resolved, opened } = await start()
    const response = await send(
      app,
      {
        accept: null,
        "content-type": "text/plain",
        "content-length": "16385",
        "transfer-encoding": "chunked",
      },
      credentials
    )

    expect(response.statusCode).toBe(401)
    expect(response.headers["www-authenticate"]).toBe(
      `Bearer ${calls === 1 ? 'error="invalid_token", ' : ""}resource_metadata="${RESOURCE_METADATA}"`
    )
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.body).toBe("")
    expect(resolved).toHaveLength(calls)
    expect(opened()).toEqual([])
  })

  it.each<[HeaderOverrides, number]>([
    [{ "content-length": "0, 0" }, 400],
    [{ accept: null }, 406],
    [{ "content-length": "16385" }, 413],
    [{ "content-encoding": "gzip" }, 415],
    [{ "content-length": " \t16 \t384\t " }, 400],
    [{ "content-length": "\t 16385 \t" }, 413],
    [{ "content-encoding": "identity\u00a0" }, 415],
    [{}, 200],
  ])("checks the absolute deadline when a %s admission is ready to emit", async (headers, status) => {
    for (const elapsed of [1_749, 1_750]) {
      const clock = createClock()
      const { app, opened } = await start(undefined, clock.timer, (instance) => {
        instance.addHook("onRequest", async (_request, reply) => {
          const names = reply.raw.getHeaderNames.bind(reply.raw)
          vi.spyOn(reply.raw, "getHeaderNames").mockImplementationOnce(() => {
            const prepared = names()
            clock.pass(elapsed)
            return prepared
          })
        })
      })
      const response = await send(app, headers)
      const opens = status === 200 && elapsed === 1_749

      expect(response.statusCode).toBe(elapsed === 1_750 ? 503 : status)
      expect(response.headers["cache-control"]).toBe("no-store")
      expect(response.headers["www-authenticate"]).toBeUndefined()
      if (opens) expectOpened(response)
      else {
        expect(response.body).toBe("")
        expect(response.headers).not.toHaveProperty("mcp-session-id")
      }
      expect(opened()).toHaveLength(opens ? 1 : 0)
      expect(clock.scheduled.size).toBe(0)
    }
  })

  it.each<[string, HeaderOverrides, Record<string, string>, number]>([
    ["Origin", { origin: ORIGIN }, bearer("a"), 403],
    ["invalid Bearer", {}, bearer("unknown"), 401],
    ["unsupported media", { "content-type": "text/plain" }, bearer("a"), 415],
    ["oversized declaration", { "content-length": "16385" }, bearer("a"), 413],
  ])("does not start the body stream when refusing %s", async (_case, headers, credentials, status) => {
    const read = vi.fn((stream: Readable) => stream.push(null))
    const payload = new Readable({
      read() {
        read(this)
      },
    })
    const { app, opened } = await start()

    const response = await send(app, headers, credentials, payload)

    expect(response.statusCode).toBe(status)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.body).toBe("")
    expect(read).not.toHaveBeenCalled()
    expect(opened()).toEqual([])
  })

  it.each<[string, HeaderOverrides, Buffer[], number]>([
    [
      "split UTF-8 at the byte limit",
      { "transfer-encoding": "chunked" },
      [exactBody.subarray(0, splitCharacter), exactBody.subarray(splitCharacter)],
      200,
    ],
    ["fewer bytes than declared", { "content-length": "4" }, [Buffer.from("é")], 400],
    ["more bytes than declared", { "content-length": "1" }, [Buffer.from("é")], 400],
    ["an extra byte past the limit", { "transfer-encoding": "chunked" }, [exactBody, Buffer.of(1)], 413],
  ])("counts %s on the admitted stream", async (_case, headers, fragments, status) => {
    const { app, opened } = await start()
    const read = vi.fn()
    const payload = Readable.from(
      (async function* () {
        for (const fragment of fragments) {
          read()
          yield fragment
          await settle()
        }
      })(),
      { objectMode: false }
    )

    const response = await send(app, headers, undefined, payload)

    expect(response.statusCode).toBe(status)
    expect(response.headers["cache-control"]).toBe("no-store")
    if (status === 200) expectOpened(response)
    else {
      expect(response.headers["content-type"]).toBeUndefined()
      expect(response.body).toBe("")
    }
    expect(read).toHaveBeenCalledTimes(fragments.length)
    expect(opened()).toHaveLength(status === 200 ? 1 : 0)
  })

  it("hands off the exact bytes without decoding or rereading the stream", async () => {
    const clock = createClock()
    const fragments = [Buffer.of(0xc3), Buffer.of(0xa9, 0xff, 0x00)]
    const read = vi.fn()
    const payload = Readable.from(
      (async function* () {
        for (const fragment of fragments) {
          read()
          yield fragment
          await settle()
        }
      })(),
      { objectMode: false }
    )
    let collected: Awaited<ReturnType<typeof readMcpBody>>
    const { app } = await start(undefined, clock.timer, (instance) => {
      instance.addHook("onRequest", async (request, reply) => {
        if (request.routeOptions.url !== "/byte-boundary") return
        collected = await readMcpBody(request.raw, reply.raw, 4, clock.timer, 2_750)
        return reply.code(204).send()
      })
      instance.post("/byte-boundary", async () => {
        throw new Error("The test must use the POST byte reader")
      })
    })

    const response = await app.inject({ method: "POST", url: "/byte-boundary", payload })

    expect(response.statusCode).toBe(204)
    expect(collected).toEqual(Buffer.of(0xc3, 0xa9, 0xff, 0x00))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it.each([
    "overflow",
    "alarm",
    "late alarm",
    "late end",
    "reply close",
    "input close",
    "read error",
  ] as const)(
    "stops an unfinished body on %s and ignores late events",
    async (outcome) => {
      const clock = createClock()
      const payload = new PassThrough()
      const listeners = (input: IncomingMessage, output: ServerResponse) => [
        ...["data", "end", "error", "close"].flatMap((event) => input.listeners(event)),
        ...["finish", "error", "close"].flatMap((event) => output.listeners(event)),
      ]
      const entered = Promise.withResolvers<{
        input: IncomingMessage
        output: ServerResponse
        initial: ReturnType<typeof listeners>
      }>()
      const { app, opened } = await start(undefined, clock.timer, (instance) => {
        instance.addHook("onRequest", async (request, reply) => {
          entered.resolve({
            input: request.raw,
            output: reply.raw,
            initial: listeners(request.raw, reply.raw),
          })
        })
      })
      const done = send(app, { "transfer-encoding": "chunked" }, undefined, payload).then(
        (response) => ({ response }),
        (error: unknown) => ({ error })
      )
      try {
        const { input, output, initial } = await entered.promise
        const writes = vi.spyOn(output, "writeHead")
        payload.write("synthetic-private-fragment")
        await settle()
        expect(writes).not.toHaveBeenCalled()
        expect(input.listenerCount("data")).toBe(1)
        const readerListeners = listeners(input, output).filter(
          (listener) => !initial.includes(listener)
        )

        if (outcome === "overflow") payload.write(Buffer.alloc(64 * 1024))
        if (outcome === "alarm") clock.advance(1_750)
        if (outcome === "late alarm") {
          clock.pass(1_750)
          payload.write("one more fragment")
        }
        if (outcome === "late end") {
          clock.pass(1_750)
          payload.end()
        }
        if (outcome === "reply close") output.destroy()
        if (outcome === "input close") input.emit("close")
        if (outcome === "read error") input.emit("error", new Error("synthetic-private-error"))

        const result = await done
        if (outcome === "reply close" || outcome === "input close") {
          expect(result).toMatchObject({ error: { code: "LIGHT_ECONNRESET" } })
          expect(writes).not.toHaveBeenCalled()
        } else {
          const status = outcome === "overflow" ? 413 : outcome === "read error" ? 400 : 503
          expect(result).toMatchObject({
            response: {
              statusCode: status,
              body: "",
              headers: { "cache-control": "no-store", "content-length": "0" },
            },
          })
          expect(writes).toHaveBeenCalledTimes(1)
        }
        expect(payload.writableEnded).toBe(outcome === "late end")
        const remaining = listeners(input, output)
        for (const listener of readerListeners) expect(remaining).not.toContain(listener)
        const count = writes.mock.calls.length
        if (outcome === "read error") payload.end()
        else payload.destroy(new Error("synthetic-private-late-error"))
        await settle()
        expect(writes).toHaveBeenCalledTimes(count)
        expect(clock.scheduled.size).toBe(0)
        expect(opened()).toEqual([])
      } finally {
        payload.destroy()
      }
    }
  )
})

describe("MCP single-message boundary (C04)", () => {
  const request = { jsonrpc: "2.0", id: "synthetic-private-id", method: "synthetic-private-method" }
  const send = (app: FastifyInstance, payload: Buffer | string) =>
    app.inject({
      method: "POST",
      url: "/mcp/portfolio?private=synthetic-private",
      headers: {
        ...bearer("a"),
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      payload,
    })

  it.each([
    ["whitespace", " \r\n\t"],
    ["two JSON documents", `${JSON.stringify(request)}{}`],
    [
      "invalid UTF-8 inside an otherwise valid string",
      Buffer.concat([Buffer.from('{"jsonrpc":"2.0","method":"'), Buffer.of(0xff), Buffer.from('"}')]),
    ],
    [
      "an incomplete UTF-8 code point at the byte limit",
      Buffer.concat([Buffer.alloc(16_383, 32), Buffer.of(0xc3)]),
    ],
  ] as const)("reports a parse error for %s", async (_case, payload) => {
    const { app, opened } = await start()

    expectInputError(await send(app, payload), -32700)
    expect(opened()).toEqual([])
  })

  it.each([
    ["null", "null"],
    ["primitive", "true"],
    ["batch", JSON.stringify([request])],
    ["response", '{"jsonrpc":"2.0","id":1,"result":{}}'],
    ["error response", '{"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"synthetic-private"}}'],
    ["missing version", JSON.stringify({ method: request.method })],
    ["wrong version", JSON.stringify({ ...request, jsonrpc: "1.0" })],
    ["missing method", '{"jsonrpc":"2.0","id":1}'],
    ["non-string method", JSON.stringify({ ...request, method: 42 })],
    ["null ID", JSON.stringify({ ...request, id: null })],
    ["boolean ID", JSON.stringify({ ...request, id: false })],
    ["fractional ID", JSON.stringify({ ...request, id: 1.5 })],
    ["unsafe ID", JSON.stringify({ ...request, id: Number.MAX_SAFE_INTEGER + 1 })],
    ["null params", JSON.stringify({ ...request, params: null })],
    ["array params", JSON.stringify({ ...request, params: [] })],
    ["primitive params", JSON.stringify({ ...request, params: "synthetic-private" })],
    ["response field on a request", JSON.stringify({ ...request, result: {} })],
    ["extra own property", '{"jsonrpc":"2.0","method":"x","__proto__":{}}'],
  ])("reports an invalid request for %s", async (_case, payload) => {
    const { app, opened } = await start()

    expectInputError(await send(app, payload), -32600)
    expect(opened()).toEqual([])
  })

  // None of these has a session: only `initialize` does not need one, and it opens its own.
  it.each([
    ["unknown request method", request, 400],
    ["safe integer ID", { ...request, id: Number.MIN_SAFE_INTEGER }, 400],
    ["notification", { jsonrpc: "2.0", method: "synthetic-private-notification" }, 400],
    ["method-specific params", { ...request, method: "tools/call", params: { arguments: [] } }, 400],
    ["initialize", initialize(), 200],
  ] as const)("leaves %s to dispatch and parses once", async (_case, message, status) => {
    const { app, opened } = await start()
    const payload = JSON.stringify(message)
    const parse = vi.spyOn(JSON, "parse")
    try {
      const response = await send(app, payload)

      expect(response.statusCode).toBe(status)
      expect(parse.mock.calls.filter(([text]) => text === payload)).toHaveLength(1)
      if (status === 200) expectOpened(response)
      else expect(response.body).toBe("")
      expect(opened()).toHaveLength(status === 200 ? 1 : 0)
    } finally {
      parse.mockRestore()
    }
  })

  it.each([1_749, 1_750])("checks the deadline at %s ms after preparing the error", async (elapsed) => {
    const clock = createClock()
    const observed: number[] = []
    const { app, opened } = await start(undefined, clock.timer, (instance) => {
      instance.addHook("onRequest", async (_request, reply) => {
        const names = reply.raw.getHeaderNames.bind(reply.raw)
        vi.spyOn(reply.raw, "getHeaderNames").mockImplementationOnce(() => {
          const prepared = names()
          clock.pass(elapsed)
          return prepared
        })
      })
      instance.addHook("onResponse", async (_request, reply) => {
        observed.push(reply.statusCode)
      })
    })

    const response = await send(app, "null")

    if (elapsed < 1_750) expectInputError(response, -32600)
    else {
      expect(response.statusCode).toBe(503)
      expect(response.body).toBe("")
      expect(response.headers["content-length"]).toBe("0")
      expect(response.headers).not.toHaveProperty("content-type")
      expect(response.headers).not.toHaveProperty("www-authenticate")
      expect(response.headers).not.toHaveProperty("mcp-session-id")
    }
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(observed).toEqual([response.statusCode])
    expect(clock.scheduled.size).toBe(0)
    expect(opened()).toEqual([])
  })
})

describe("MCP HTTP/1 client errors (C04)", () => {
  const framingError = Object.assign(new Error("synthetic-private-parser"), {
    code: "HPE_INVALID_CHUNK_SIZE",
    rawPacket: Buffer.from("synthetic-private-packet"),
  })

  const setup = async (authorize?: AuthorizationResolver, pipeline = false, failAtMark = false) => {
    const clock = createClock()
    const completions: (number | null)[] = []
    const host = createMcpHttp1Host(clock.timer, (status) => completions.push(status))
    const primary = vi.fn()
    const secondary = vi.fn()
    const fail = host.clientErrorHandler(primary)
    const failSecondary = host.clientErrorHandler(secondary)
    const app = Fastify({ clientErrorHandler: fail })
    onTestFinished(() => app.close())
    const entered = Promise.withResolvers<{
      input: IncomingMessage
      output: ServerResponse
      socket: IncomingMessage["socket"] | PassThrough
    }>()
    const responses: number[] = []
    app.addHook("onRequest", (request, reply, done) => {
      const { raw: input } = request
      const { raw: output } = reply
      const socket = pipeline ? new PassThrough() : output.socket!
      Object.defineProperty(input, "socket", { value: socket })
      input.complete = false
      host.track(input)
      entered.resolve({ input, output, socket })
      done()
    })
    app.addHook("onRequest", host.arrivals.mark)
    app.addHook("onRequest", async (request) => {
      if (failAtMark) fail(framingError, request.raw.socket)
    })
    app.addHook("onResponse", async (_request, reply) => {
      responses.push(reply.statusCode)
    })
    app.post("/sibling", async () => "sibling")
    const sessions = createSessions()
    await registerMcpTransport(app, {
      origin: ORIGIN,
      clients: [],
      serverInfo: SERVER_INFO,
      authorize: authorize ?? (async () => GRANTS.get("synthetic-token-a")!),
      sessions: sessions.store,
      limits: LIMITS,
      arrivals: host.arrivals,
      clock: { now: () => sessions.control.now },
    })
    await app.ready()
    const payload = new PassThrough()
    onTestFinished(() => void payload.destroy())
    const send = (
      url = "/mcp/portfolio",
      credentials: Record<string, string> = bearer("a"),
      method: "POST" | "DELETE" = "POST"
    ) =>
      app.inject({
        method,
        url,
        headers: {
          ...credentials,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "transfer-encoding": "chunked",
        },
        payload,
      })
    return {
      clock,
      control: sessions.control,
      close: vi.spyOn(sessions.store, "close"),
      entered,
      primary,
      secondary,
      fail,
      failSecondary,
      completions,
      responses,
      payload,
      send,
    }
  }
  const JUST_VALID = new Date(EXPIRES_AT.getTime() - 1)

  it.each<["DELETE" | "POST", string, Date, number, number]>([
    ["DELETE", "both are valid", JUST_VALID, 1_749, 400],
    ["DELETE", "only the authorization is over", EXPIRES_AT, 1_749, 401],
    ["DELETE", "the deadline is over too", EXPIRES_AT, 1_750, 503],
    ["POST", "both are valid", JUST_VALID, 1_749, 400],
    ["POST", "only the authorization is over", EXPIRES_AT, 1_749, 401],
    ["POST", "the deadline is over too", EXPIRES_AT, 1_750, 503],
  ])("answers a malformed first chunk of a %s when %s", async (method, _case, wall, elapsed, status) => {
    const test = await setup()
    const done = test.send(undefined, inSession("a", "session-1"), method).then((value) => value)
    const { input, output, socket } = await test.entered.promise
    const writes = vi.spyOn(output, "writeHead")
    await settle()
    expect(input.listenerCount("data")).toBe(1)
    test.control.now = wall
    test.clock.pass(elapsed)

    test.failSecondary(framingError, socket)
    test.failSecondary(framingError, socket)
    expect(test.secondary).not.toHaveBeenCalled()
    const response = await done

    expect(response.statusCode).toBe(status)
    expect(response.headers.connection).toBe("close")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["content-length"]).toBe("0")
    expect(response.headers["www-authenticate"]).toBe(
      status === 401
        ? `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`
        : undefined
    )
    expect(response.headers).not.toHaveProperty("allow")
    expect(response.body).toBe("")
    expect(writes).toHaveBeenCalledTimes(1)
    expect(input.listenerCount("data")).toBe(0)
    expect(test.close).not.toHaveBeenCalled()
    expect(test.completions).toEqual([status])
    expect(test.responses).toEqual([status])
    expect(test.clock.scheduled.size).toBe(0)
  })

  it.each([
    [1_749, 400],
    [1_750, 503],
  ])("knows no validity of a DELETE still being resolved at %s ms", async (elapsed, status) => {
    const started = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<AuthorizationResult>()
    const test = await setup(async () => {
      started.resolve()
      return answer.promise
    })
    const done = test.send(undefined, inSession("a", "session-1"), "DELETE").then((value) => value)
    try {
      const { socket } = await test.entered.promise
      await started.promise
      test.control.now = EXPIRES_AT
      test.clock.pass(elapsed)

      test.fail(framingError, socket)

      const response = await done
      expect(response.statusCode).toBe(status)
      expect(response.headers).not.toHaveProperty("www-authenticate")
      expect(test.close).not.toHaveBeenCalled()
    } finally {
      answer.resolve({ kind: "unavailable" })
    }
  })

  it.each(["pipeline", "disconnected"])(
    "does not write for an expired DELETE on a %s connection",
    async (mode) => {
      const test = await setup(undefined, mode === "pipeline")
      const done = test.send(undefined, inSession("a", "session-1"), "DELETE").then(
        (response) => ({ response }),
        (error: unknown) => ({ error })
      )
      const { output, socket } = await test.entered.promise
      const writes = vi.spyOn(output, "writeHead")
      await settle()
      test.control.now = EXPIRES_AT
      if (mode === "disconnected") socket.destroy()

      test.fail(framingError, socket)

      expect(await done).toMatchObject({ error: { code: "LIGHT_ECONNRESET" } })
      expect(writes).not.toHaveBeenCalled()
      expect(test.close).not.toHaveBeenCalled()
      expect(test.completions).toEqual([null])
      expect(test.clock.scheduled.size).toBe(0)
    }
  )

  // The same connection, kept alive: an admitted DELETE, and then a request with another validity,
  // or with none while the resolver has not answered. The failure comes at EXPIRES_AT.
  const LATER = new Date(EXPIRES_AT.getTime() + 1_000)
  it.each<[string, string, Date, Date | null, number]>([
    ["a POST that is valid for longer", "POST", EXPIRES_AT, LATER, 400],
    ["a POST that ends before", "POST", LATER, EXPIRES_AT, 401],
    ["a DELETE that is valid for longer", "DELETE", EXPIRES_AT, LATER, 400],
    ["a DELETE that ends before", "DELETE", LATER, EXPIRES_AT, 401],
    ["a POST still being resolved", "POST", EXPIRES_AT, null, 400],
    ["a DELETE still being resolved", "DELETE", EXPIRES_AT, null, 400],
  ])(
    "does not carry the validity of a request over to %s on its connection",
    async (_case, method, firstEnd, secondEnd, status) => {
      const clock = createClock()
      const host = createMcpHttp1Host(clock.timer)
      const sessions = createSessions()
      const gate = Promise.withResolvers<AuthorizationResult>()
      const wire: string[] = []
      // Native HTTP responses on a Writable; there is no network socket.
      const sink = new Writable({
        write(chunk: Buffer, _encoding, done) {
          wire.push(chunk.toString("latin1"))
          done()
        },
      })
      const socket = sink as unknown as Socket
      const app = Fastify()
      onTestFinished(() => app.close())
      onTestFinished(() => void sink.destroy())
      app.addHook("onRequest", host.arrivals.mark)
      await registerMcpTransport(app, {
        origin: ORIGIN,
        clients: [],
        serverInfo: SERVER_INFO,
        authorize: async ({ token }) => {
          const expiresAt = token === "synthetic-token-a" ? firstEnd : secondEnd
          return expiresAt ? { kind: "authorized", ...holder("a"), expiresAt } : gate.promise
        },
        sessions: sessions.store,
        limits: LIMITS,
        arrivals: host.arrivals,
        clock: { now: () => sessions.control.now },
      })
      await app.ready()
      const dispatch = (verb: string, headers: Record<string, string>, complete: boolean) => {
        const input = new IncomingMessage(socket)
        Object.assign(input, { method: verb, url: "/mcp/portfolio", headers, complete })
        input.httpVersion = "1.1"
        input.httpVersionMajor = 1
        input.httpVersionMinor = 1
        input.rawHeaders = Object.entries(headers).flat()
        if (complete) input.push(null)
        const output = new ServerResponse(input)
        output.assignSocket(socket)
        const finished = once(output, "finish")
        host.track(input)
        app.routing(input, output)
        return { input, output, finished }
      }
      const first = dispatch("DELETE", inSession("a", "session-9"), true)
      await first.finished
      first.output.detachSocket(socket)
      const second = dispatch(
        method,
        {
          ...inSession("b", "session-9"),
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "transfer-encoding": "chunked",
        },
        false
      )
      const fallback = vi.fn()
      try {
        await settle()
        sessions.control.now = EXPIRES_AT

        host.clientErrorHandler(fallback)(framingError, socket)
        await second.finished

        const text = wire.join("")
        expect(text.match(/HTTP\/1\.1 \d{3}/g)).toEqual(["HTTP/1.1 404", `HTTP/1.1 ${status}`])
        expect(text.match(/www-authenticate/gi) ?? []).toHaveLength(status === 401 ? 1 : 0)
        expect(fallback).not.toHaveBeenCalled()
      } finally {
        gate.resolve({ kind: "unavailable" })
        second.input.push(null)
        await settle()
      }
    }
  )

  it.each([
    [1_749, 400],
    [1_750, 503],
  ])("handles a parser failure during body reading at %s ms", async (elapsed, status) => {
    const test = await setup()
    const done = test.send().then((response) => response)
    const { input, output, socket } = await test.entered.promise
    const writes = vi.spyOn(output, "writeHead")
    test.payload.write("synthetic-private-fragment")
    await settle()
    expect(input.listenerCount("data")).toBe(1)
    test.clock.pass(elapsed)

    test.failSecondary(framingError, socket)
    test.failSecondary(framingError, socket)
    expect(test.secondary).not.toHaveBeenCalled()
    const response = await done

    expect(response.statusCode).toBe(status)
    expect(response.headers.connection).toBe("close")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.body).toBe("")
    expect(JSON.stringify(response.headers)).not.toContain("synthetic-private")
    expect(writes).toHaveBeenCalledTimes(1)
    expect(input.listenerCount("data")).toBe(0)
    expect(test.completions).toEqual([status])
    expect(test.responses).toEqual([status])
    expect(test.clock.scheduled.size).toBe(0)
  })

  it("aborts the still-pending resolver after the arrival mark", async () => {
    const started = Promise.withResolvers<AbortSignal>()
    const answer = Promise.withResolvers<AuthorizationResult>()
    const test = await setup(async ({ signal }) => {
      started.resolve(signal)
      return answer.promise
    })
    const done = test.send().then((response) => response)
    try {
      const { socket } = await test.entered.promise
      const signal = await started.promise
      test.fail(framingError, socket)
      expect(signal.aborted).toBe(true)
      expect((await done).statusCode).toBe(400)
      expect(test.clock.scheduled.size).toBe(0)
    } finally {
      answer.resolve({ kind: "unavailable" })
    }
  })

  it("can refuse at the arrival mark before starting the resolver or reading the body", async () => {
    const authorize = vi.fn(async () => GRANTS.get("synthetic-token-a")!)
    const test = await setup(authorize, false, true)

    const response = await test.send()

    expect(response.statusCode).toBe(400)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers.connection).toBe("close")
    expect(authorize).not.toHaveBeenCalled()
    expect(test.responses).toEqual([400])
    expect(test.completions).toEqual([400])
    expect(test.clock.scheduled.size).toBe(0)
  })

  it.each(["pipeline", "disconnected"] as const)("does not write on a %s connection", async (mode) => {
    const test = await setup(undefined, mode === "pipeline")
    const done = test.send().then(
      (response) => ({ response }),
      (error: unknown) => ({ error })
    )
    const { input, output, socket } = await test.entered.promise
    const writes = vi.spyOn(output, "writeHead")
    await settle()
    expect(input.listenerCount("data")).toBe(1)
    if (mode === "disconnected") socket.destroy()

    test.fail(framingError, socket)

    expect(test.primary).not.toHaveBeenCalled()
    expect(await done).toMatchObject({ error: { code: "LIGHT_ECONNRESET" } })
    expect(writes).not.toHaveBeenCalled()
    expect(input.listenerCount("data")).toBe(0)
    expect(test.completions).toEqual([null])
    expect(test.responses).toEqual([])
    expect(test.clock.scheduled.size).toBe(0)
  })

  it("closes without repeating an early response while the input is incomplete", async () => {
    const test = await setup()
    const done = test.send(undefined, bearer("unknown")).then((response) => response)
    const { input, output, socket } = await test.entered.promise
    const writes = vi.spyOn(output, "writeHead")
    expect((await done).statusCode).toBe(401)
    expect(input.complete).toBe(false)

    test.fail(framingError, socket)
    test.fail(framingError, socket)

    expect(socket.writableEnded || socket.destroyed).toBe(true)
    expect(writes).toHaveBeenCalledTimes(1)
    expect(test.completions).toEqual([401])
    expect(test.responses).toEqual([401])
    expect(test.primary).not.toHaveBeenCalled()
  })

  it("delegates before the hooks, outside MCP, and after a completed input", async () => {
    const before = await setup()
    const socket = new PassThrough()
    before.failSecondary(framingError, socket)
    expect(before.secondary).toHaveBeenCalledWith(framingError, socket)
    expect(before.secondary).toHaveBeenCalledTimes(1)
    expect(before.primary).not.toHaveBeenCalled()
    socket.destroy()

    const sibling = await setup()
    const other = sibling.send("/sibling").then((response) => response)
    const { socket: otherSocket } = await sibling.entered.promise
    sibling.fail(framingError, otherSocket)
    sibling.payload.end("{}")
    expect((await other).statusCode).toBe(200)
    expect(sibling.primary).toHaveBeenCalledTimes(1)

    const later = await setup()
    const done = later.send().then((response) => response)
    const { input, socket: reusedSocket } = await later.entered.promise
    await settle()
    // The parser completed the MCP message but the reader has not observed EOF yet.
    input.complete = true
    later.fail(framingError, reusedSocket)
    expect(later.primary).toHaveBeenCalledWith(framingError, reusedSocket)
    expect(later.primary).toHaveBeenCalledTimes(1)
    later.payload.end(JSON.stringify(initialize()))
    expectOpened(await done)
  })

  it("keeps earlier pipeline replies cancellable after tracking the next input", async () => {
    const clock = createClock()
    const completions: (number | null)[] = []
    const host = createMcpHttp1Host(clock.timer, (status) => completions.push(status))
    const socket = new PassThrough()
    const app = Fastify()
    onTestFinished(() => app.close())
    onTestFinished(() => void socket.destroy())
    const inputs: IncomingMessage[] = []
    app.addHook("onRequest", (request, _reply, done) => {
      Object.defineProperty(request.raw, "socket", { value: socket })
      request.raw.complete = false
      inputs.push(request.raw)
      host.track(request.raw)
      done()
    })
    app.addHook("onRequest", host.arrivals.mark)
    const answers = Promise.withResolvers<AuthorizationResult>()
    const first = Promise.withResolvers<AbortSignal>()
    const second = Promise.withResolvers<AbortSignal>()
    await registerMcpTransport(app, {
      origin: ORIGIN,
      clients: [],
      serverInfo: SERVER_INFO,
      authorize: async ({ token, signal }) => {
        const entered = token === "synthetic-token-a" ? first : second
        entered.resolve(signal)
        return answers.promise
      },
      sessions: createSessions().store,
      limits: LIMITS,
      arrivals: host.arrivals,
    })
    const send = (suffix: string) =>
      post(app, initialize(), bearer(suffix)).then(
        (response) => ({ response }),
        (error: unknown) => ({ error })
      )
    try {
      const a = send("a")
      const firstSignal = await first.promise
      inputs[0]!.complete = true
      const b = send("b")
      const secondSignal = await second.promise
      expect(firstSignal.aborted).toBe(false)
      const fallback = vi.fn()

      host.clientErrorHandler(fallback)(framingError, socket)

      expect(await Promise.all([a, b])).toMatchObject([
        { error: { code: "LIGHT_ECONNRESET" } },
        { error: { code: "LIGHT_ECONNRESET" } },
      ])
      expect([firstSignal.aborted, secondSignal.aborted]).toEqual([true, true])
      expect(completions).toEqual([null, null])
      expect(fallback).not.toHaveBeenCalled()
      expect(socket.listenerCount("close")).toBe(0)
      expect(clock.scheduled.size).toBe(0)
    } finally {
      answers.resolve({ kind: "unavailable" })
    }
  })
})

describe("MCP deadline while waiting for an earlier response (C04)", () => {
  it.each(["simple arrivals", "composed host", "late hook"] as const)(
    "keeps the queued 503 canonical with %s",
    async (mode) => {
      const clock = createClock()
      const completions: (number | null)[] = []
      const host =
        mode === "simple arrivals"
          ? undefined
          : createMcpHttp1Host(clock.timer, (status) => completions.push(status))
      const arrivals = host?.arrivals ?? createArrivals(clock.timer)
      const output: string[] = []
      // Native HTTP response queuing on a Writable; there is no network socket.
      const sink = new Writable({
        write(chunk: Buffer, _encoding, done) {
          output.push(chunk.toString("latin1"))
          done()
        },
      })
      const socket = sink as unknown as Socket
      const app = Fastify()
      onTestFinished(() => app.close())
      onTestFinished(() => void sink.destroy())
      const releaseFirst = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      const late = Promise.withResolvers<void>()
      const changed = Promise.withResolvers<void>()
      const observed: number[] = []
      app.addHook("onRequest", arrivals.mark)
      app.addHook("onRequest", async (request, reply) => {
        if (request.routeOptions.url !== "/mcp/portfolio") return
        entered.resolve()
        if (mode !== "late hook") return
        await late.promise
        reply.code(418).send("synthetic-private-late-body")
        changed.resolve()
      })
      app.addHook("onResponse", async (_request, reply) => {
        observed.push(reply.statusCode)
      })
      app.get("/sibling", async () => {
        await releaseFirst.promise
        return "sibling"
      })
      const authorize = vi.fn(async () => GRANTS.get("synthetic-token-a")!)
      await registerMcpTransport(app, {
        origin: ORIGIN,
        clients: [],
        serverInfo: SERVER_INFO,
        authorize,
        sessions: createSessions().store,
        limits: LIMITS,
        arrivals,
      })
      await app.ready()
      const make = (method: string, url: string, headers: Record<string, string> = {}) => {
        const input = new IncomingMessage(socket)
        input.method = method
        input.url = url
        input.httpVersion = "1.1"
        input.httpVersionMajor = 1
        input.httpVersionMinor = 1
        input.headers = headers
        input.rawHeaders = Object.entries(headers).flat()
        const reply = new ServerResponse(input)
        host?.track(input)
        return { input, reply }
      }
      const first = make("GET", "/sibling")
      first.input.complete = true
      first.input.push(null)
      first.reply.assignSocket(socket)
      app.routing(first.input, first.reply)
      const second = make("POST", "/mcp/portfolio", {
        ...bearer("a"),
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "transfer-encoding": "chunked",
      })
      first.reply.once("finish", () => {
        first.reply.detachSocket(socket)
        second.reply.assignSocket(socket)
      })
      const finished = once(second.reply, "finish")
      app.routing(second.input, second.reply)
      try {
        await entered.promise
        if (mode !== "late hook") {
          await settle()
          expect(second.input.listenerCount("data")).toBe(1)
          const data = once(second.input, "data")
          second.input.push(Buffer.of(0x78))
          expect(await data).toEqual([Buffer.of(0x78)])
        }
        clock.advance(1_749)
        expect(second.input.complete).toBe(false)
        expect(second.reply.headersSent).toBe(false)
        if (mode !== "late hook") expect(second.input.listenerCount("data")).toBe(1)
        clock.advance(1)

        expect(second.reply.writableEnded).toBe(true)
        expect(second.reply.writableFinished).toBe(false)
        expect(second.input.listenerCount("data")).toBe(0)
        expect(output).toEqual([])
        expect(observed).toEqual([])
        expect(completions).toEqual([])
        expect(clock.scheduled.size).toBe(0)
        if (mode === "late hook") {
          late.resolve()
          await changed.promise
          expect(second.reply.statusCode).toBe(418)
          expect(second.reply.writableFinished).toBe(false)
          expect(authorize).not.toHaveBeenCalled()
        }

        releaseFirst.resolve()
        await finished
        const wire = output.join("")
        expect(wire.match(/HTTP\/1\.1 \d{3}/g)).toEqual(["HTTP/1.1 200", "HTTP/1.1 503"])
        expect(wire).toMatch(/\r\n\r\nsiblingHTTP\/1\.1 503 /)
        const [headers, ...body] = wire.slice(wire.indexOf("HTTP/1.1 503")).split("\r\n\r\n")
        expect(headers).toMatch(/\r\ncache-control: no-store(?:\r\n|$)/i)
        expect(headers).toMatch(/\r\ncontent-length: 0(?:\r\n|$)/i)
        expect(body).toEqual([""])
        expect(wire).not.toMatch(/www-authenticate|synthetic-private/i)
        expect(observed).toEqual([200, 503])
        expect(completions).toEqual(host ? [503] : [])
      } finally {
        late.resolve()
        releaseFirst.resolve()
        second.input.complete = true
        second.input.push(null)
      }
    }
  )
})

describe("MCP finite admission (C04)", () => {
  it.each<[string, number | null, number, number, number, (number | null)?]>([
    ["complete below the configured limit", 8, 7, 0, 200],
    ["at the configured limit", 8, 8, 0, 431],
    ["at the configured limit, with the deadline reached during emission", 8, 8, 1_750, 503],
    ["below the Node default", null, 1_999, 0, 200],
    ["at the Node default", null, 2_000, 0, 431],
    ["with no count limit", 0, 2_001, 0, 200],
    ["below the secondary limit", 7, 7, 0, 200, 8],
    ["at the secondary limit", 12, 8, 0, 431, 8],
    ["at the secondary limit with the primary uncapped", 0, 8, 0, 431, 8],
    ["at the secondary limit when the deadline is reached during emission", 0, 8, 1_750, 503, 8],
    ["below the secondary default with the primary uncapped", 0, 1_999, 0, 200, null],
    ["at the secondary default with the primary uncapped", 0, 2_000, 0, 431, null],
    ["below the secondary default with a larger primary limit", 2_500, 1_999, 0, 200, null],
    ["at the secondary default with a larger primary limit", 2_500, 2_000, 0, 431, null],
    ["with the secondary uncapped and the primary limited", 8, 2_001, 0, 200, 0],
  ])("admits a delivered header list %s", async (_case, limit, count, elapsed, status, secondary) => {
    const clock = createClock()
    let delivered = 0
    let credentialReads = 0
    const { app, resolved } = await start(undefined, clock.timer, (instance) => {
      instance.server.maxHeadersCount = limit
      instance.addHook("onRequest", async ({ raw }, reply) => {
        // inject does not run the HTTP parser. Model the list it would hand to the route.
        if (secondary !== undefined) {
          Object.defineProperty(raw.socket, "server", { value: { maxHeadersCount: secondary } })
        }
        while (raw.rawHeaders.length < count * 2) raw.rawHeaders.push("x-test-fill", "x")
        delivered = raw.rawHeaders.length / 2
        const credential = raw.headers.authorization
        Object.defineProperty(raw.headers, "authorization", {
          get() {
            credentialReads += 1
            return credential
          },
        })
        const getNames = reply.raw.getHeaderNames.bind(reply.raw)
        vi.spyOn(reply.raw, "getHeaderNames").mockImplementationOnce(() => {
          const names = getNames()
          clock.pass(elapsed)
          return names
        })
      })
    })

    const response = await post(app, initialize(), bearer("a"))

    expect(delivered).toBe(count)
    expect(response.statusCode).toBe(status)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["www-authenticate"]).toBeUndefined()
    if (status === 200) expectOpened(response)
    else {
      expect(response.headers["content-length"]).toBe("0")
      expect(response.body).toBe("")
    }
    expect(JSON.stringify(response.headers)).not.toContain("synthetic-")
    expect(credentialReads).toBe(status === 200 ? 1 : 0)
    expect(resolved).toHaveLength(status === 200 ? 1 : 0)
    expect(clock.scheduled.size).toBe(0)
  })

  it("keeps path, Origin and duplicate credential refusals below the configured limit", async () => {
    const { app, resolved } = await start(undefined, undefined, (instance) => {
      instance.server.maxHeadersCount = 8
    })

    const path = await postTo(app, "/mcp/%70ortfolio", bearer("a"))
    const origin = await post(app, initialize(), { ...bearer("a"), origin: ORIGIN })
    const duplicate = await post(app, initialize(), {
      authorization: ["Bearer synthetic-token-a", "Bearer synthetic-token-a"],
    })

    expect([path.statusCode, origin.statusCode, duplicate.statusCode]).toEqual([404, 403, 401])
    expect(duplicate.headers["www-authenticate"]).toBe(
      `Bearer resource_metadata="${RESOURCE_METADATA}"`
    )
    expect(resolved).toEqual([])
  })

  it.each<[string, Record<string, string>, number]>([
    ["/mcp/portfolio?value=synthetic-query", { origin: "https://synthetic-origin.invalid" }, 403],
    ["/mcp/%70ortfolio?value=synthetic-query", {}, 404],
  ])("lets the host observe and finish its trace for %s", async (url, headers, status) => {
    const clock = createClock()
    const entries: string[] = []
    const logger = pino({ level: "trace" }, { write: (line: string) => entries.push(line) })
    const span = { setAttribute: vi.fn(), end: vi.fn() }
    const startSpan = vi.fn(() => span)
    const recordHttpRequest = vi.fn()
    const onSend = vi.fn()
    const preParsing = vi.fn()
    let trace: { route: string; span: typeof span } | undefined
    let observedUrl: string | undefined
    let observedArrival: number | null | undefined
    const { app, resolved } = await start(
      undefined,
      clock.timer,
      (instance, arrivals) => {
        instance.addHook("onRequest", async (request) => {
          observedUrl = request.raw.url
          observedArrival = arrivals.of(request)
          const route = request.routeOptions.url ?? "unmatched"
          trace = { route, span: startSpan() }
        })
        instance.addHook("onResponse", async (_request, reply) => {
          if (!trace) return
          trace.span.setAttribute("http.response.status_code", reply.statusCode)
          trace.span.end()
          recordHttpRequest({ route: trace.route, method: "POST", statusCode: reply.statusCode })
          logger.info({
            event: "http.request",
            http_method: "POST",
            http_route: trace.route,
            status_code: reply.statusCode,
          })
        })
        instance.addHook("preParsing", async (_request, _reply, payload) => {
          preParsing()
          return payload
        })
        instance.addHook("onSend", async () => {
          onSend()
        })
      },
      true,
      logger
    )

    const response = await app.inject({
      method: "POST",
      url,
      headers: {
        ...headers,
        authorization: "Bearer synthetic-token",
        cookie: "session=synthetic-cookie",
        "content-type": "application/json",
      },
      payload: JSON.stringify({ ...initialize(), marker: "synthetic-body" }),
    })

    expect(response.statusCode).toBe(status)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["www-authenticate"]).toBeUndefined()
    expect(response.body).toBe("")
    expect(observedUrl).toBe(url)
    expect(observedArrival).toBe(1_000)
    expect(startSpan).toHaveBeenCalledTimes(1)
    expect(span.setAttribute.mock.calls).toEqual([["http.response.status_code", status]])
    expect(span.end).toHaveBeenCalledTimes(1)
    expect(recordHttpRequest.mock.calls).toEqual([
      [{ route: "/mcp/portfolio", method: "POST", statusCode: status }],
    ])
    const events = entries.map((line) => JSON.parse(line) as { event?: string })
    expect(events.filter(({ event }) => event === "http.request")).toEqual([
      expect.objectContaining({
        http_method: "POST",
        http_route: "/mcp/portfolio",
        status_code: status,
      }),
    ])
    expect(entries.join("")).not.toContain("synthetic-")
    expect(resolved).toEqual([])
    expect(preParsing).not.toHaveBeenCalled()
    expect(onSend).not.toHaveBeenCalled()
    expect(clock.scheduled.size).toBe(0)
  })

  it.each([
    [1_749, 401],
    [1_750, 503],
  ])("checks the deadline after inspecting Authorization at %s ms", async (elapsed, status) => {
    const clock = createClock()
    let inspected = 0
    const { app, resolved } = await start(undefined, clock.timer, (instance) => {
      instance.addHook("onRequest", async ({ raw }) => {
        const credential = raw.headers.authorization
        Object.defineProperty(raw.headers, "authorization", {
          get() {
            if (inspected++ === 0) clock.pass(elapsed)
            return credential
          },
        })
      })
    })

    const response = await post(app, initialize(), { authorization: "Bearer not-a-valid,token" })

    expect(inspected).toBeGreaterThan(0)
    expect(response.statusCode).toBe(status)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["www-authenticate"]).toBe(
      status === 401 ? `Bearer resource_metadata="${RESOURCE_METADATA}"` : undefined
    )
    expect(response.body).toBe("")
    expect(resolved).toEqual([])
    expect(clock.scheduled.size).toBe(0)
  })

  it.each<[string, string, Record<string, string>, AuthorizationResult | undefined, number, string?]>([
    ["missing Bearer", "/mcp/portfolio", {}, undefined, 401, ""],
    [
      "invalid token",
      "/mcp/portfolio",
      bearer("a"),
      { kind: "unauthenticated" },
      401,
      'error="invalid_token", ',
    ],
    [
      "insufficient scope",
      "/mcp/portfolio",
      bearer("a"),
      { kind: "insufficient-scope" },
      403,
      'error="insufficient_scope", scope="portfolio:operation:read", ',
    ],
    [
      "authorized",
      "/mcp/portfolio",
      bearer("a"),
      { kind: "authorized", ...holder("a"), expiresAt: EXPIRES_AT },
      200,
    ],
    ["resolver unavailable", "/mcp/portfolio", bearer("a"), { kind: "unavailable" }, 503],
    ["Origin", "/mcp/portfolio", { origin: ORIGIN, ...bearer("a") }, undefined, 403],
    ["encoded path", "/mcp/%70ortfolio", bearer("a"), undefined, 404],
    ["unexpected host failure", "/mcp/portfolio", bearer("a"), undefined, 500],
  ])("checks the deadline at emission for %s", async (kind, url, headers, result, status, prefix) => {
    for (const elapsed of [1_749, 1_750]) {
      const clock = createClock()
      let preparations = 0
      const { app, resolved, opened } = await start(
        async () => result ?? { kind: "unavailable" },
        clock.timer,
        (instance) => {
          instance.addHook("onRequest", async (_request, reply) => {
            const raw = reply.raw
            const names = raw.getHeaderNames.bind(raw)
            vi.spyOn(raw, "getHeaderNames").mockImplementationOnce(() => {
              const prepared = names()
              preparations += 1
              clock.pass(elapsed)
              return prepared
            })
            if (kind === "unexpected host failure") throw new Error("synthetic private error")
          })
        }
      )

      const response = await postTo(app, url, headers)
      const opens = status === 200 && elapsed === 1_749

      expect(preparations).toBe(1)
      expect(response.statusCode).toBe(elapsed === 1_750 ? 503 : status)
      expect(response.headers["cache-control"]).toBe("no-store")
      expect(response.headers["www-authenticate"]).toBe(
        elapsed === 1_749 && prefix !== undefined
          ? `Bearer ${prefix}resource_metadata="${RESOURCE_METADATA}"`
          : undefined
      )
      if (opens) expectOpened(response)
      else {
        expect(response.body).toBe("")
        expect(response.headers).not.toHaveProperty("mcp-session-id")
      }
      expect(opened()).toHaveLength(opens ? 1 : 0)
      expect(resolved).toHaveLength(result === undefined ? 0 : 1)
      expect(clock.scheduled.size).toBe(0)
    }
  })

  it("does not start inherited onSend or trailer producers, which still run on a sibling route", async () => {
    const clock = createClock()
    const releaseTrailer = Promise.withResolvers<void>()
    const hooks: string[] = []
    const events: { route: string | undefined; status: number }[] = []
    let requestObserved = 0
    const { app, resolved } = await start(undefined, clock.timer, (instance) => {
      instance.addHook("onRequest", async (request, reply) => {
        const route = request.routeOptions.url
        if (route === "/mcp/portfolio") requestObserved += 1
        reply.trailer("server-timing", async () => {
          hooks.push(`trailer ${route}`)
          if (route === "/mcp/portfolio") await releaseTrailer.promise
          return "sibling;dur=1"
        })
      })
      instance.addHook("onSend", async (request) => {
        hooks.push(`stream ${request.routeOptions.url}`)
        return Readable.from(["sibling stream"])
      })
      instance.addHook("onSend", async (request, _reply, payload) => {
        hooks.push(`observe stream ${request.routeOptions.url}`)
        return payload
      })
      instance.addHook("onResponse", async (request, reply) => {
        events.push({ route: request.routeOptions.url, status: reply.statusCode })
      })
      instance.post("/sibling", async () => "a normal response")
    })

    const sibling = await postTo(app, "/sibling", {})
    expect(sibling.body).toBe("sibling stream")
    expect(sibling.trailers["server-timing"]).toBe("sibling;dur=1")
    let answer: Awaited<ReturnType<typeof post>> | undefined
    const done = post(app, initialize()).then((response) => {
      answer = response
    })
    try {
      await settle()
      expect(hooks).toEqual(["stream /sibling", "observe stream /sibling", "trailer /sibling"])
      expect(answer?.statusCode).toBe(401)
      expect(answer?.headers["www-authenticate"]).toBe(
        `Bearer resource_metadata="${RESOURCE_METADATA}"`
      )
      expect(answer?.headers["cache-control"]).toBe("no-store")
      expect(answer?.headers.trailer).toBeUndefined()
      expect(answer?.trailers).toEqual({})
      expect(answer?.body).toBe("")
      expect(requestObserved).toBe(1)
      expect(events).toEqual([
        { route: "/sibling", status: 200 },
        { route: "/mcp/portfolio", status: 401 },
      ])
      expect(resolved).toEqual([])
      expect(clock.scheduled.size).toBe(0)
    } finally {
      releaseTrailer.resolve()
      await done
    }
  })

  it.each(["send", "throw"] as const)(
    "does not log or emit private data when a host hook resumes late to %s",
    async (action) => {
      const clock = createClock()
      const entries: string[] = []
      const logger = pino({ level: "trace" }, { write: (line: string) => entries.push(line) })
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const late = Promise.withResolvers<void>()
      const query = "synthetic-private-query"
      const token = "synthetic-private-token"
      const cookie = "synthetic-private-cookie"
      const data = "synthetic-private-body"
      const path = `/mcp/portfolio?input=${query}`
      const events: number[] = []
      let lateUrl: string | undefined
      let writes = () => 0
      const { app, resolved } = await start(
        undefined,
        clock.timer,
        (instance) => {
          instance.post("/sibling", async (request, reply) => {
            request.log.warn("sibling diagnostic")
            return reply.send("sibling")
          })
          instance.addHook("onRequest", async (request, reply) => {
            if (request.routeOptions.url !== "/mcp/portfolio") return
            const writeHead = vi.spyOn(reply.raw, "writeHead")
            writes = () => writeHead.mock.calls.length
            entered.resolve()
            await release.promise
            try {
              lateUrl = request.raw.url
              if (action === "throw") throw new Error(`${query} ${token} ${cookie} ${data}`)
              reply.send(data)
            } finally {
              late.resolve()
            }
          })
          instance.addHook("onResponse", async (request, reply) => {
            if (request.routeOptions.url !== "/mcp/portfolio") return
            events.push(reply.statusCode)
            logger.info({
              event: "http.request",
              http_route: request.routeOptions.url,
              http_status_code: reply.statusCode,
            })
          })
        },
        true,
        logger
      )
      expect((await postTo(app, "/sibling", {})).body).toBe("sibling")
      const done = app.inject({
        method: "POST",
        url: path,
        headers: {
          authorization: `Bearer ${token}`,
          cookie: `session=${cookie}`,
          "content-type": "application/json",
        },
        payload: JSON.stringify({ ...initialize(), marker: data }),
      })
      try {
        await entered.promise
        clock.advance(1_750)
        const response = await done
        expect(response.statusCode).toBe(503)
        expect(response.headers["cache-control"]).toBe("no-store")
        expect(response.headers["www-authenticate"]).toBeUndefined()
        expect(response.body).toBe("")
      } finally {
        release.resolve()
      }
      await late.promise
      await settle()

      expect(lateUrl).toBe(path)
      expect(writes()).toBe(1)
      expect(events).toEqual([503])
      expect(resolved).toEqual([])
      expect(clock.scheduled.size).toBe(0)
      const logs = entries.join("")
      expect(logs).toContain("sibling diagnostic")
      expect(entries.filter((line) => line.includes('"event":"http.request"'))).toHaveLength(1)
      expect(logs).toContain('"http_route":"/mcp/portfolio"')
      for (const marker of [query, token, cookie, data, "FST_ERR_REP_ALREADY_SENT"]) {
        expect(logs).not.toContain(marker)
      }
    }
  )
})

describe("MCP resolution of authority (C04)", () => {
  it.each<[number, number]>([
    [1_749, 500],
    [1_750, 503],
  ])("marks no-store before a host hook fails at %s ms", async (elapsed, status) => {
    const clock = createClock()
    let header: unknown
    const { app, resolved } = await start(undefined, clock.timer, (instance) => {
      instance.addHook("onRequest", async (_request, reply) => {
        header = reply.getHeader("cache-control")
        clock.pass(elapsed)
        throw Object.assign(new Error("synthetic host failure"), { statusCode: 418 })
      })
    })

    const response = await post(app, initialize(), bearer("a"))

    expect(response.statusCode).toBe(status)
    expect(header).toBe("no-store")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["www-authenticate"]).toBeUndefined()
    expect(response.body).toBe("")
    expect(resolved).toEqual([])
    expect(clock.scheduled.size).toBe(0)
  })

  it("still aborts the resolver when both alarms share the request deadline", async () => {
    const clock = createClock()
    const gate = Promise.withResolvers<AuthorizationResult>()
    let sends = 0
    const { app, resolved } = await start(() => gate.promise, clock.timer, (instance) => {
      instance.addHook("onRequest", async () => clock.pass(1_600))
      instance.addHook("onSend", async () => {
        sends += 1
      })
    })
    const answer = post(app, initialize(), bearer("a")).then((response) => response.statusCode)
    await vi.waitFor(() => expect(resolved).toHaveLength(1))

    clock.advance(150)

    expect(await answer).toBe(503)
    expect(resolved[0]?.signal.aborted).toBe(true)
    expect(sends).toBe(0)
    expect(clock.scheduled.size).toBe(0)
    gate.resolve({ kind: "unauthenticated" })
    await settle()
    expect(sends).toBe(0)
  })
  it.each([false, true])(
    "answers while the inherited hook is still pending (Bearer: %s)",
    async (withBearer) => {
      const clock = createClock()
      const hook = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      let response: ServerResponse | undefined
      let closes = 0
      let writes = () => 0
      const { app, resolved } = await start(undefined, clock.timer, (instance) => {
        instance.addHook("onRequest", async (_request, reply) => {
          response = reply.raw
          closes = reply.raw.listenerCount("close")
          const writeHead = vi.spyOn(reply.raw, "writeHead")
          writes = () => writeHead.mock.calls.length
          entered.resolve()
          await hook.promise
        })
      })
      let answer: Awaited<ReturnType<typeof post>> | undefined
      const done = post(app, initialize(), withBearer ? bearer("a") : {}).then((reply) => {
        answer = reply
      })
      try {
        await entered.promise
        clock.advance(1_749)
        await settle()
        expect(answer).toBeUndefined()
        clock.advance(1)
        await settle()
        expect(answer?.statusCode).toBe(503)
        expect(answer?.headers["cache-control"]).toBe("no-store")
        expect(answer?.headers["www-authenticate"]).toBeUndefined()
        expect(writes()).toBe(1)
        expect(clock.scheduled.size).toBe(0)
        expect(response?.listenerCount("close")).toBeLessThan(closes)
      } finally {
        hook.resolve()
        await done
      }
      await settle()
      expect(writes()).toBe(1)
      expect(resolved).toEqual([])
    }
  )

  it.each([false, true])(
    "checks the deadline if a busy event loop delays the alarm (Bearer: %s)",
    async (withBearer) => {
      const clock = createClock()
      const { app, resolved } = await start(undefined, clock.timer, (instance) => {
        instance.addHook("onRequest", async () => clock.pass(1_750))
      })

      const response = await post(app, initialize(), withBearer ? bearer("a") : {})

      expect(response.statusCode).toBe(503)
      expect(response.headers["cache-control"]).toBe("no-store")
      expect(response.headers["www-authenticate"]).toBeUndefined()
      expect(resolved).toEqual([])
      expect(clock.scheduled.size).toBe(0)
    }
  )

  it("leaves other routes outside the arrival deadline", async () => {
    const clock = createClock()
    const { app } = await start(undefined, clock.timer, (instance) => {
      instance.addHook("onRequest", async () => clock.advance(2_000))
      instance.post("/elsewhere", async () => "unaffected")
    })

    const response = await app.inject({ method: "POST", url: "/elsewhere" })

    expect(response.statusCode).toBe(200)
    expect(response.body).toBe("unaffected")
    expect(clock.scheduled.size).toBe(0)
  })

  it("aborts the signal of the resolver at the deadline", async () => {
    const clock = createClock()
    const { app, resolved } = await start(() => new Promise<never>(() => {}), clock.timer)
    const answer = post(app, initialize(), bearer("a")).then((response) => response.statusCode)
    await vi.waitFor(() => expect(resolved).toHaveLength(1))
    expect(resolved[0]?.signal.aborted).toBe(false)

    clock.advance(250)

    expect(await answer).toBe(503)
    expect(resolved[0]?.signal.aborted).toBe(true)
  })

  it("aborts the signal when the client leaves before the answer", async () => {
    const clock = createClock()
    let response: ServerResponse | undefined
    let signal: AbortSignal | undefined
    const { app } = await start(
      (input) => {
        signal = input.signal
        response?.destroy()
        return new Promise<never>(() => {})
      },
      clock.timer,
      (instance) => {
        instance.addHook("onRequest", async (_request, reply) => {
          response = reply.raw
        })
      }
    )

    await expect(post(app, initialize(), bearer("a"))).rejects.toThrow()

    await vi.waitFor(() => expect(signal?.aborted).toBe(true))
    await vi.waitFor(() => expect(clock.scheduled.size).toBe(0))
  })

  // The stream of the request closes once its body has been read, with the client still there.
  it("does not take the close of the request for a client that left", async () => {
    let incoming: IncomingMessage | undefined
    let aborted: boolean | undefined
    const { app } = await start(
      async ({ signal }) => {
        incoming?.emit("close")
        await settle()
        aborted = signal.aborted
        return { kind: "unauthenticated" }
      },
      undefined,
      (instance) => {
        instance.addHook("onRequest", async ({ raw }) => {
          incoming = raw
        })
      }
    )

    const response = await post(app, initialize(), bearer("a"))

    expect(response.statusCode).toBe(401)
    expect(aborted).toBe(false)
  })

  it("does not ask the resolver for a client that has already left", async () => {
    const { app, resolved } = await start(undefined, undefined, (instance) => {
      instance.addHook("onRequest", async (_request, reply) => {
        reply.raw.destroy()
      })
    })

    // Injection may still see an answer here: what counts is that nobody was asked.
    await post(app, initialize(), bearer("a")).catch(() => {})
    await settle()

    expect(resolved).toEqual([])
  })

  it("leaves no listener on the response once the resolver answers", async () => {
    let response: ServerResponse | undefined
    const listeners: number[] = []
    const count = () => {
      listeners.push(response?.listenerCount("close") ?? -1)
    }
    const { app, resolved } = await start(
      async () => {
        count()
        return { kind: "unauthenticated" }
      },
      undefined,
      (instance) => {
        instance.addHook("onRequest", async (_request, reply) => {
          response = reply.raw
          count()
        })
        instance.addHook("onResponse", async () => count())
      }
    )

    await post(app, initialize(), bearer("a"))

    const [before = 0, during, after] = listeners
    // The resolver has its own listener. The arrival guard remains until the response finishes.
    expect([during, after]).toEqual([before + 1, before])
    expect(getEventListeners(resolved[0]!.signal, "abort")).toEqual([])
  })

  it.each<[number, number, number[], number]>([
    [1_600, 401, [150], 1],
    [1_750, 503, [], 0],
  ])(
    "gives the resolver only what is left %s ms after the arrival",
    async (elapsed, status, delays, calls) => {
      const clock = createClock()
      const { app, resolved } = await start(undefined, clock.timer)
      clock.passAfterArrival(elapsed)

      const response = await post(app, initialize(), {
        authorization: "Bearer synthetic-token-unknown",
      })

      expect(response.statusCode).toBe(status)
      expect(clock.resolverDelays()).toEqual(delays)
      expect(resolved).toHaveLength(calls)
    }
  )

  // The deadline is one instant: time that passes between two reads of the clock never moves it.
  // `gone` passes after the arrival, `preempted` after a later read, `takes` inside the resolver.
  it.each<[string, number, [number, number], number, number, number[], number]>([
    ["1 ms is left and the answer is immediate", 1_749, [3, 0], 0, 401, [1], 1],
    ["1 ms is left and the answer takes it", 1_749, [3, 0], 1, 503, [1], 1],
    ["the last ms passes before the call", 1_749, [3, 1], 0, 503, [], 0],
    ["the deadline is long past before the call", 1_749, [3, 5], 0, 503, [], 0],
    ["the process is preempted while arming", 1_749, [4, 5], 0, 503, [-4], 0],
    ["the resolver limit is near", 0, [3, 100], 149, 401, [150], 1],
    ["the resolver limit is reached", 0, [3, 100], 150, 503, [150], 1],
  ])(
    "keeps one deadline when %s",
    async (_case, gone, [read, preempted], takes, status, delays, calls) => {
      const clock = createClock()
      let raw: ServerResponse | undefined
      const listeners: number[] = []
      const count = () => {
        listeners.push(raw?.listenerCount("close") ?? -1)
      }
      const { app, resolved } = await start(
        async () => {
          clock.pass(takes)
          return { kind: "unauthenticated" }
        },
        clock.timer,
        (instance) => {
          instance.addHook("onRequest", async (_request, reply) => {
            raw = reply.raw
            count()
          })
          instance.addHook("onResponse", async () => count())
        }
      )
      clock.passAfterArrival(gone)
      clock.passAfterRead(read, preempted)

      const response = await post(app, initialize(), bearer("a"))

      expect(response.statusCode).toBe(status)
      expect(clock.resolverDelays()).toEqual(delays)
      expect(resolved).toHaveLength(calls)
      // Nothing is left behind, whether or not anybody was asked.
      expect(clock.scheduled.size).toBe(0)
      expect(listeners[1]).toBe(listeners[0])
    }
  )

  it.each<[string, number, number, number[], number]>([
    ["part of the time", 1_600, 401, [150], 1],
    ["all of it", 1_750, 503, [], 0],
  ])(
    "counts a hook of the host that takes %s",
    async (_case, spent, status, delays, calls) => {
      const clock = createClock()
      const { app, resolved } = await start(undefined, clock.timer, (instance) => {
        instance.addHook("onRequest", async () => {
          clock.pass(spent)
        })
      })

      const response = await post(app, initialize(), {
        authorization: "Bearer synthetic-token-unknown",
        "x-request-start": String(clock.timer.now() + spent),
      })

      expect(response.statusCode).toBe(status)
      expect(clock.resolverDelays()).toEqual(delays)
      expect(resolved).toHaveLength(calls)
    }
  )

  it("keeps the first mark when the host marks a request again", async () => {
    const clock = createClock()
    const { app } = await start(undefined, clock.timer, (instance, arrivals) => {
      instance.addHook("onRequest", async () => {
        clock.pass(1_600)
      })
      instance.addHook("onRequest", arrivals.mark)
    })

    await post(app, initialize(), { authorization: "Bearer synthetic-token-unknown" })

    expect(clock.resolverDelays()).toEqual([150])
  })

  it("refuses a request that the host did not mark on arrival", async () => {
    const { app, resolved } = await start(undefined, undefined, undefined, false)

    const response = await post(app, initialize(), bearer("a"))

    expect(response.statusCode).toBe(503)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers).not.toHaveProperty("www-authenticate")
    expect(resolved).toEqual([])
  })

  it("keeps the place of a resolver until it settles, however late", async () => {
    const clock = createClock()
    const gates: PromiseWithResolvers<AuthorizationResult>[] = []
    const { app } = await start(() => {
      const gate = Promise.withResolvers<AuthorizationResult>()
      gates.push(gate)
      return gate.promise
    }, clock.timer)
    const send = () => post(app, initialize(), bearer("a")).then((response) => response.statusCode)
    const first = send()
    const second = send()
    await vi.waitFor(() => expect(gates).toHaveLength(2))

    expect(await send()).toBe(503)
    clock.advance(250)
    expect(await Promise.all([first, second])).toEqual([503, 503])
    expect(await send()).toBe(503)
    expect(gates).toHaveLength(2)

    gates[0]?.reject(new Error("synthetic late failure"))
    await settle()
    const next = send()
    await vi.waitFor(() => expect(gates).toHaveLength(3))
    gates[2]?.resolve({ kind: "unauthenticated" })
    expect(await next).toBe(401)
  })

  it("aborts at the original instant after a pause of 100 ms while arming", async () => {
    const clock = createClock()
    const gates: PromiseWithResolvers<AuthorizationResult>[] = []
    const { app, resolved } = await start(() => {
      const gate = Promise.withResolvers<AuthorizationResult>()
      gates.push(gate)
      return gate.promise
    }, clock.timer)
    clock.passAfterRead(4, 100)
    const send = () => post(app, initialize(), bearer("a")).then(({ statusCode }) => statusCode)
    let status: number | undefined
    const first = send().then((code) => (status = code))
    await vi.waitFor(() => expect(gates).toHaveLength(1))

    clock.advance(149)
    await settle()
    expect(status).toBeUndefined()
    clock.advance(1)
    await settle()
    expect(status).toBe(503)
    expect(resolved[0]?.signal.aborted).toBe(true)
    expect(await first).toBe(503)
    expect(clock.scheduled.size).toBe(0)

    const second = send()
    await vi.waitFor(() => expect(gates).toHaveLength(2))
    expect(await send()).toBe(503)
    expect(gates).toHaveLength(2)
    gates[0]?.reject(new Error("late failure"))
    await settle()
    const third = send()
    await vi.waitFor(() => expect(gates).toHaveLength(3))
    expect(await send()).toBe(503)
    gates[1]?.resolve({ kind: "unauthenticated" })
    gates[2]?.resolve({ kind: "unauthenticated" })
    expect(await Promise.all([second, third])).toEqual([401, 401])
    expect(clock.scheduled.size).toBe(0)
  })

  it("does not use a resolver place for a request refused after arming", async () => {
    const clock = createClock()
    const gates: PromiseWithResolvers<AuthorizationResult>[] = []
    const { app, resolved } = await start(() => {
      const gate = Promise.withResolvers<AuthorizationResult>()
      gates.push(gate)
      return gate.promise
    }, clock.timer)
    clock.passAfterArrival(1_749)
    clock.passAfterRead(4, 5)
    const send = () => post(app, initialize(), bearer("a")).then(({ statusCode }) => statusCode)
    expect(await send()).toBe(503)
    expect(resolved).toEqual([])
    expect(clock.scheduled.size).toBe(0)

    const first = send()
    const second = send()
    await vi.waitFor(() => expect(gates).toHaveLength(2))
    expect(await send()).toBe(503)
    for (const gate of gates) gate.resolve({ kind: "unauthenticated" })
    expect(await Promise.all([first, second])).toEqual([401, 401])
  })

  it("keeps the resolver places after a simulated disconnect until each pending call ends", async () => {
    const clock = createClock()
    const gates: PromiseWithResolvers<AuthorizationResult>[] = []
    let response: ServerResponse | undefined
    let disconnect = true
    let sends = 0
    const { app, resolved } = await start(
      () => {
        const gate = Promise.withResolvers<AuthorizationResult>()
        gates.push(gate)
        if (disconnect) response?.destroy()
        return gate.promise
      },
      clock.timer,
      (instance) => {
        instance.addHook("onRequest", async (_request, reply) => {
          response = reply.raw
        })
        instance.addHook("onSend", async () => {
          sends += 1
        })
      }
    )
    const send = () => post(app, initialize(), bearer("a")).then(({ statusCode }) => statusCode)
    await expect(send()).rejects.toThrow()
    await expect(send()).rejects.toThrow()
    await vi.waitFor(() => expect(clock.scheduled.size).toBe(0))
    expect(resolved.map(({ signal }) => signal.aborted)).toEqual([true, true])
    expect(resolved.flatMap(({ signal }) => getEventListeners(signal, "abort"))).toEqual([])
    expect(sends).toBe(0)
    disconnect = false
    expect(await send()).toBe(503)
    expect(gates).toHaveLength(2)

    gates[0]?.resolve({ kind: "unauthenticated" })
    await settle()
    const first = send()
    await vi.waitFor(() => expect(gates).toHaveLength(3))
    expect(await send()).toBe(503)
    gates[1]?.reject(new Error("late failure"))
    await settle()
    const second = send()
    await vi.waitFor(() => expect(gates).toHaveLength(4))
    expect(await send()).toBe(503)
    gates[2]?.resolve({ kind: "unauthenticated" })
    gates[3]?.resolve({ kind: "unauthenticated" })
    expect(await Promise.all([first, second])).toEqual([401, 401])
    expect(clock.scheduled.size).toBe(0)
  })

  it.each([
    ["had expired", "2025-12-31T23:59:59.999Z"],
    ["expires at this instant", "2026-01-01T00:00:00.000Z"],
  ])("refuses as invalid an authorization that %s", async (_case, expiresAt) => {
    const { app } = await start(async () => ({
      kind: "authorized",
      ...holder("a"),
      expiresAt: new Date(expiresAt),
    }))

    const response = await post(app, initialize(), bearer("a"))

    expect(response.statusCode).toBe(401)
    expect(response.headers["www-authenticate"]).toBe(
      `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`
    )
  })

  it("refuses an authorization that expired while the resolver worked", async () => {
    let wall: { now: Date } | undefined
    const started = await start(async () => {
      if (wall) wall.now = EXPIRES_AT
      return { kind: "authorized", ...holder("a"), expiresAt: EXPIRES_AT }
    })
    wall = started.control

    const response = await post(started.app, initialize(), bearer("a"))

    expect(response.statusCode).toBe(401)
  })

  it.each<[string, unknown]>([
    ["nothing", undefined],
    ["null", null],
    ["an unknown kind", { kind: "allowed" }],
    ["an empty reference", { kind: "authorized", ...holder("a"), reference: "", expiresAt: EXPIRES_AT }],
    ["no subject", { kind: "authorized", ...holder("a"), subjectId: undefined, expiresAt: EXPIRES_AT }],
    ["no date", { kind: "authorized", ...holder("a"), expiresAt: new Date("never") }],
    ["a date as text", { kind: "authorized", ...holder("a"), expiresAt: "2099-01-01T00:00:00Z" }],
  ])("is unavailable when the resolver answers %s", async (_case, result) => {
    const { app, opened } = await start(async () => result as AuthorizationResult)

    const response = await post(app, initialize(), bearer("a"))

    expect(response.statusCode).toBe(503)
    expect(response.headers).not.toHaveProperty("www-authenticate")
    expect(opened()).toEqual([])
  })

  it.each<[string, { authorizationId?: unknown }, number]>([
    ["absent", {}, 503],
    ["empty", { authorizationId: "" }, 503],
    ["not a string", { authorizationId: 123 }, 503],
    ["present", { authorizationId: "private-authorization-a" }, 200],
    ["different with the same reference", { authorizationId: "private-authorization-b" }, 200],
  ])("validates the internal authorization ID when it is %s", async (_case, identity, status) => {
    const { reference, organizationId, subjectId, clientId } = holder("a")
    const result = {
      kind: "authorized",
      reference,
      organizationId,
      subjectId,
      clientId,
      expiresAt: EXPIRES_AT,
      ...identity,
    }
    const { app, resolved, opened } = await start(async () => result as AuthorizationResult)

    const headers = { ...bearer("a"), "x-authorization-id": "synthetic-untrusted-id" }
    const forged = { ...initialize(), authorizationId: "synthetic-untrusted-id" }
    const response = await post(app, status === 200 ? initialize() : forged, headers)

    expect(response.statusCode).toBe(status)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers).not.toHaveProperty("www-authenticate")
    for (const value of [reference, "private-authorization-", "synthetic-untrusted-id"]) {
      expect(JSON.stringify(response.headers) + response.body).not.toContain(value)
    }
    expect(resolved).toHaveLength(1)

    if (status === 200) {
      expectOpened(response)
      expect(opened()[0]?.binding.authorizationId).toBe(identity.authorizationId)
      expectInputError(await post(app, forged, bearer("a")), -32600)
      expect(resolved).toHaveLength(2)
      expect(opened()).toHaveLength(1)
    } else {
      expect(response.headers["content-length"]).toBe("0")
      expect(response.headers).not.toHaveProperty("mcp-session-id")
      expect(response.body).toBe("")
      expect(opened()).toEqual([])
    }
  })

  it.each<[string, Partial<McpTransportOptions>]>([
    ["no time for a request", { limits: { ...LIMITS, requestMs: 0 } }],
    ["a negative time for the resolver", { limits: { ...LIMITS, resolveMs: -1 } }],
    ["no place for a resolver", { limits: { ...LIMITS, maxPendingResolutions: 0 } }],
    ["no place for a closure", { limits: { ...LIMITS, maxPendingClosures: 0 } }],
    ["no limit of closures", { limits: { ...LIMITS, maxPendingClosures: Number.NaN } }],
    ["no place for a continuation", { limits: { ...LIMITS, maxPendingContinuations: 0 } }],
    ["no limit of continuations", { limits: { ...LIMITS, maxPendingContinuations: Number.NaN } }],
    ["no place for an opening", { limits: { ...LIMITS, maxPendingOpenings: 0 } }],
    ["no limit of openings", { limits: { ...LIMITS, maxPendingOpenings: Number.NaN } }],
    ["no life for a session", { limits: { ...LIMITS, sessionTtlMs: 0 } }],
    ["an endless session", { limits: { ...LIMITS, sessionTtlMs: Number.POSITIVE_INFINITY } }],
    ["a server with no name", { serverInfo: { name: "", version: "0.0.0" } }],
    ["a server with no version", { serverInfo: { name: "portfolio-test", version: "" } }],
    ["a fraction", { limits: { ...LIMITS, requestMs: 1.5 } }],
    ["a limit that is not a number", { limits: { ...LIMITS, resolveMs: Number.NaN } }],
    ["an endless time", { limits: { ...LIMITS, requestMs: Number.POSITIVE_INFINITY } }],
    ["a time that a timer cannot hold", { limits: { ...LIMITS, requestMs: 2 ** 31 } }],
  ])("refuses to register with %s", async (_case, changed) => {
    await expect(register(changed)).rejects.toThrow(TypeError)
  })

  it.each([
    "https://portfolio.invalid",
    "https://portfolio.invalid:8443",
    "http://127.0.0.1:4000",
    "http://localhost:4000",
    "http://[::1]:4000",
  ])("registers with the origin %s", async (origin) => {
    await expect(register({ origin })).resolves.toBeUndefined()
  })

  it.each([
    "http://portfolio.invalid",
    "http://192.0.2.1:4000",
    "http://127.0.0.1.invalid",
    "ftp://portfolio.invalid",
    "https://*.portfolio.invalid",
    "https://PORTFOLIO.invalid",
    "https://portfolio.invalid:443",
    "https://portfolio.invalid/",
    "https://user@portfolio.invalid",
    " https://portfolio.invalid",
    "portfolio.invalid",
    "null",
    "",
  ])("refuses the origin %j without repeating it", async (origin) => {
    const failure = await register({ origin }).then(
      () => "registered",
      (error: unknown) => String(error)
    )

    expect(failure).toBe(
      "TypeError: MCP transport: origin must be an exact HTTPS origin, or HTTP on loopback"
    )
  })
})

const register = (changed: Partial<McpTransportOptions>) => {
  const app = Fastify()
  onTestFinished(() => app.close())
  return registerMcpTransport(app, {
    origin: ORIGIN,
    clients: [],
    serverInfo: SERVER_INFO,
    authorize: async () => ({ kind: "unauthenticated" }),
    sessions: createSessions().store,
    limits: LIMITS,
    arrivals: createArrivals(),
    ...changed,
  })
}

describe("Experimental MCP session store (C04)", () => {
  const binding: SessionBinding = { resource: RESOURCE, ...holder("a") }
  const fields = [
    "resource",
    "organizationId",
    "subjectId",
    "clientId",
    "reference",
    "authorizationId",
  ] as const

  it.each(fields)("checks %s independently on find, markReady and close", async (field) => {
    const { store } = createSessions()
    const id = (await store.open(binding, EXPIRES_AT))!
    const foreign = { ...binding, [field]: "synthetic-other" }

    expect(await store.find(id, foreign)).toBe(await store.find("missing", binding))
    expect(await store.find(id, foreign)).toBeNull()
    expect(await store.markReady(id, foreign)).toBe(await store.markReady("missing", binding))
    expect(await store.markReady(id, foreign)).toBe(false)
    expect(await store.close(id, foreign)).toBe(await store.close("missing", binding))
    expect(await store.close(id, foreign)).toBe(false)
    expect(await store.find(id, binding)).toEqual({ ready: false })
    expect(await store.close(id, binding)).toBe(true)
    expect(await store.find(id, binding)).toBeNull()
  })

  it("takes snapshots of the binding and expiry passed to open", async () => {
    const { store, control } = createSessions()
    const input = { ...binding }
    const deadline = new Date(control.now.getTime() + 1_000)
    const expiry = deadline.getTime()
    const id = (await store.open(input, deadline))!
    input.authorizationId = "synthetic-other"
    deadline.setTime(expiry + 10_000)

    expect(await store.find(id, binding)).toEqual({ ready: false })
    expect(await store.find(id, input)).toBeNull()
    control.now = new Date(expiry)
    expect(await store.find(id, binding)).toBeNull()
  })

  it("returns only a detached ready view and keeps observation snapshots isolated", async () => {
    const { store, opened } = createSessions()
    const id = (await store.open(binding, EXPIRES_AT))!
    const view = (await store.find(id, binding))!
    expect(view).toStrictEqual({ ready: false })

    view.ready = true
    const [observed] = opened()
    observed!.binding.reference = "synthetic-other"
    observed!.expiresAt.setTime(0)
    observed!.ready = true

    expect(await store.find(id, binding)).toStrictEqual({ ready: false })
    expect(opened()).toStrictEqual([{ binding, expiresAt: EXPIRES_AT, ready: false }])
  })

  it.each(["find", "markReady", "close"] as const)(
    "checks expiry at the instant of %s",
    async (operation) => {
      const { store, control } = createSessions()
      const deadline = new Date(control.now.getTime() + 1)
      const id = (await store.open(binding, deadline))!
      expect(await store.find(id, binding)).toStrictEqual({ ready: false })

      control.now = deadline

      expect(await store[operation](id, binding)).toBe(operation === "find" ? null : false)
      expect(await store.find(id, binding)).toBeNull()
    }
  )

  it("rejects invalid, elapsed and just-expired opens without spending capacity or an ID", async () => {
    const { store, control } = createSessions(1)

    expect(await store.open(binding, new Date(NaN))).toBeNull()
    expect(await store.open(binding, new Date(control.now.getTime() - 1))).toBeNull()
    expect(await store.open(binding, control.now)).toBeNull()
    expect(await store.open(binding, EXPIRES_AT)).toBe("session-1")
  })

  it("recovers finite capacity from closure and expiry without moving or reusing IDs", async () => {
    const { store, control } = createSessions(2)
    const other = { ...binding, subjectId: "synthetic-other" }
    const short = new Date(control.now.getTime() + 1_000)
    const a = (await store.open(binding, EXPIRES_AT))!
    const b = (await store.open(other, short))!
    expect(await store.open(binding, EXPIRES_AT)).toBeNull()
    expect(await store.close(a, binding)).toBe(true)

    const c = await store.open(binding, EXPIRES_AT)
    expect([a, b, c]).toEqual(["session-1", "session-2", "session-3"])
    expect(await store.find(a, binding)).toBeNull()
    expect(await store.find(b, other)).toEqual({ ready: false })
    expect(await store.find(b, binding)).toBeNull()

    control.now = short
    expect(await store.open(other, EXPIRES_AT)).toBe("session-4")
    expect(await store.find(b, other)).toBeNull()
    expect(await store.find(c!, binding)).toEqual({ ready: false })
    expect(await store.open(binding, EXPIRES_AT)).toBeNull()
  })

  it("cannot mark ready after a bound close wins between find and transition", async () => {
    const { store, control } = createSessions()
    const id = (await store.open(binding, EXPIRES_AT))!
    expect(await store.find(id, binding)).toStrictEqual({ ready: false })
    let closed: Promise<boolean> | undefined
    control.meanwhile = () => {
      closed = store.close(id, binding)
    }

    expect(await store.markReady(id, binding)).toBe(false)
    expect(await closed).toBe(true)
    expect(await store.find(id, binding)).toBeNull()
    expect(await store.close(id, binding)).toBe(false)
  })

  it("closes a ready session without renewing the supplied expiry", async () => {
    const { store, control, opened } = createSessions()
    const deadline = new Date(control.now.getTime() + 1_000)
    const id = (await store.open(binding, deadline))!
    control.now = new Date(deadline.getTime() - 1)

    expect(await store.markReady(id, binding)).toBe(true)
    expect(await store.find(id, binding)).toStrictEqual({ ready: true })
    expect(opened()).toStrictEqual([{ binding, expiresAt: deadline, ready: true }])
    expect(await store.close(id, binding)).toBe(true)
    expect(await store.markReady(id, binding)).toBe(false)
  })

  it("rechecks the expiry in markReady after an earlier valid find", async () => {
    const { store, control } = createSessions()
    const deadline = new Date(control.now.getTime() + 1)
    const id = (await store.open(binding, deadline))!
    expect(await store.find(id, binding)).toStrictEqual({ ready: false })
    control.meanwhile = () => {
      control.now = deadline
    }

    expect(await store.markReady(id, binding)).toBe(false)
  })
})

describe("MCP resolver places (C04)", () => {
  const PROBE = { method: "POST", url: "/mcp/portfolio", headers: bearer("unknown") } as const

  // The resolver is the only one that arms an alarm before the deadline of the request.
  const onResolverAlarm = (timer: Timer, effect: () => void): Timer => ({
    now: timer.now,
    alarm: (at, expire) => {
      const cancel = timer.alarm(at, expire)
      if (at < 2_750) effect()
      return cancel
    },
  })

  it("never asks for a third answer when a request enters while another arms its alarm", async () => {
    const clock = createClock()
    const gate = Promise.withResolvers<AuthorizationResult>()
    const statuses: (number | undefined)[] = []
    const enter = () =>
      app.inject(PROBE, (_error, response) => void statuses.push(response?.statusCode))
    let effect = () => {}
    const { app, resolved } = await start(
      () => gate.promise,
      onResolverAlarm(clock.timer, () => effect())
    )
    enter()
    expect(resolved).toHaveLength(1)
    effect = () => {
      effect = () => {}
      enter()
    }

    enter()

    try {
      expect(resolved).toHaveLength(2)
      await settle()
      expect(statuses).toEqual([503])
    } finally {
      gate.resolve({ kind: "unauthenticated" })
      await settle()
    }
    expect(statuses).toEqual([503, 401, 401])
    enter()
    await settle()
    expect(resolved).toHaveLength(3)
    expect(clock.scheduled.size).toBe(0)
  })

  it("asks nobody when the host cancels while the alarm is being armed", async () => {
    const clock = createClock()
    const host = new AbortController()
    const { app, resolved } = await start(
      undefined,
      onResolverAlarm(clock.timer, () => host.abort()),
      (_app, arrivals) => {
        arrivals.parserAbort = () => host.signal
      }
    )

    const response = await app.inject(PROBE)

    expect(response.statusCode).toBe(503)
    expect(resolved).toEqual([])
    expect(clock.scheduled.size).toBe(0)
    expect(getEventListeners(host.signal, "abort")).toEqual([])
  })
})

describe("MCP stream refusal and session end (C04)", () => {
  type Method = "GET" | "DELETE"
  const METHODS: Method[] = ["GET", "DELETE"]
  const BINDING: SessionBinding = { resource: RESOURCE, ...holder("a") }
  const OWN = inSession("a", "session-1")
  const CHUNKED = { "transfer-encoding": "chunked" }

  const send = (
    app: FastifyInstance,
    method: Method,
    headers: Record<string, string | string[]>,
    {
      url = "/mcp/portfolio?private=synthetic-private",
      payload,
    }: { url?: string; payload?: Readable } = {}
  ) => app.inject({ method, url, headers, ...(payload && { payload }) })

  const expectEmpty = (response: Awaited<ReturnType<typeof send>>, status: number) => {
    expect(response.statusCode).toBe(status)
    expect(response.body).toBe("")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["content-length"]).toBe("0")
    expect(response.headers).not.toHaveProperty("content-type")
    expect(response.headers).not.toHaveProperty("mcp-session-id")
    expect(JSON.stringify(response.headers)).not.toMatch(/synthetic-private|private-authorization/)
  }

  // A host with one open session of `a`, whose store is watched.
  const startOpen = async (...options: Parameters<typeof start>) => {
    const started = await start(...options)
    await started.store.open(BINDING, EXPIRES_AT)
    const calls = {
      open: vi.spyOn(started.store, "open"),
      find: vi.spyOn(started.store, "find"),
      markReady: vi.spyOn(started.store, "markReady"),
      close: vi.spyOn(started.store, "close"),
    }
    const touched = () => Object.values(calls).reduce((sum, { mock }) => sum + mock.calls.length, 0)
    return { ...started, calls, touched }
  }

  // A DELETE that waits for the end of an empty chunked body, after the resolver has answered.
  const pause = async (clock: ReturnType<typeof createClock>, resolve?: AuthorizationResolver) => {
    const entered = Promise.withResolvers<{ input: IncomingMessage; output: ServerResponse }>()
    const observed: number[] = []
    const t = await startOpen(resolve, clock.timer, (instance) => {
      instance.addHook("onRequest", async (request, reply) => {
        entered.resolve({ input: request.raw, output: reply.raw })
      })
      instance.addHook("onResponse", async (_request, reply) => {
        observed.push(reply.statusCode)
      })
    })
    const payload = new PassThrough()
    onTestFinished(() => void payload.destroy())
    const done = send(t.app, "DELETE", { ...OWN, ...CHUNKED }, { payload }).then(
      (response) => ({ response, error: undefined }),
      (error: unknown) => ({ response: undefined, error })
    )
    const { input, output } = await entered.promise
    const writes = vi.spyOn(output, "writeHead")
    await settle()
    expect(input.listenerCount("data")).toBe(1)
    return { ...t, payload, done, input, output, writes, observed }
  }

  it.each(METHODS)("passes a %s through the entry of the POST", async (method) => {
    const challenge = `resource_metadata="${RESOURCE_METADATA}"`
    const { app, resolved, touched } = await startOpen(async ({ token }) => {
      if (token === "synthetic-token-scope") return { kind: "insufficient-scope" }
      if (token === "synthetic-token-down") throw new Error("synthetic-private")
      return GRANTS.get(token) ?? { kind: "unauthenticated" }
    })
    const cases: [Record<string, string | string[]>, number, string?, string?][] = [
      [{}, 401, `Bearer ${challenge}`],
      [{ cookie: "session=synthetic-token-a" }, 401, `Bearer ${challenge}`],
      [{ authorization: [OWN.authorization, OWN.authorization] }, 401, `Bearer ${challenge}`],
      [{ ...OWN, origin: ORIGIN }, 403],
      [{ ...OWN, origin: "null" }, 403],
      [OWN, 404, undefined, "/mcp/%70ortfolio"],
    ]
    for (const [headers, status, expected, url] of cases) {
      const response = await send(app, method, headers, url === undefined ? {} : { url })
      expectEmpty(response, status)
      expect(response.headers["www-authenticate"]).toBe(expected)
    }
    expect(resolved).toEqual([])

    const unknown = await send(app, method, { ...OWN, ...bearer("unknown") })
    expectEmpty(unknown, 401)
    expect(unknown.headers["www-authenticate"]).toBe(`Bearer error="invalid_token", ${challenge}`)
    const scope = await send(app, method, { ...OWN, ...bearer("scope") })
    expectEmpty(scope, 403)
    expect(scope.headers["www-authenticate"]).toBe(
      `Bearer error="insufficient_scope", scope="portfolio:operation:read", ${challenge}`
    )
    expectEmpty(await send(app, method, { ...OWN, ...bearer("down") }), 503)
    expect(resolved).toHaveLength(3)
    expect(touched()).toBe(0)
  })

  it.each(METHODS)("refuses a %s with a full header list or without a mark", async (method) => {
    const full = await startOpen(undefined, undefined, (instance) => {
      instance.server.maxHeadersCount = 2
    })
    expectEmpty(await send(full.app, method, OWN), 431)
    const unmarked = await startOpen(undefined, undefined, undefined, false)
    expectEmpty(await send(unmarked.app, method, OWN), 503)
    expect([full.resolved, unmarked.resolved]).toEqual([[], []])
    expect(full.touched() + unmarked.touched()).toBe(0)
  })

  it.each<[Method, number, number]>([
    ["GET", 1_749, 405],
    ["GET", 1_750, 503],
    ["DELETE", 1_749, 200],
    ["DELETE", 1_750, 503],
  ])("checks the deadline of a %s when it is ready to emit at %s ms", async (method, elapsed, status) => {
    const clock = createClock()
    const observed: number[] = []
    const { app } = await startOpen(undefined, clock.timer, (instance) => {
      instance.addHook("onRequest", async (_request, reply) => {
        const names = reply.raw.getHeaderNames.bind(reply.raw)
        vi.spyOn(reply.raw, "getHeaderNames").mockImplementationOnce(() => {
          clock.pass(elapsed)
          return names()
        })
      })
      instance.addHook("onResponse", async (_request, reply) => {
        observed.push(reply.statusCode)
      })
    })

    const response = await send(app, method, OWN)

    expectEmpty(response, status)
    expect(response.headers.allow).toBe(status === 405 ? "POST, DELETE" : undefined)
    expect(observed).toEqual([status])
    expect(clock.scheduled.size).toBe(0)
  })

  it("answers an authenticated GET with 405, whatever it asks for, and offers no HEAD", async () => {
    const { app, resolved, touched, opened } = await startOpen()

    for (const headers of [bearer("a"), { ...OWN, accept: "text/event-stream" }]) {
      const response = await send(app, "GET", headers)
      expectEmpty(response, 405)
      expect(response.headers.allow).toBe("POST, DELETE")
    }
    expect(resolved).toHaveLength(2)
    expect(app.hasRoute({ method: "HEAD", url: "/mcp/portfolio" })).toBe(false)
    expect((await app.inject({ method: "HEAD", url: "/mcp/portfolio", headers: OWN })).statusCode).toBe(
      404
    )
    expect(resolved).toHaveLength(2)
    expect(touched()).toBe(0)
    expect(opened()).toHaveLength(1)
  })

  it.each([false, true])("ends only the session of the caller (ready: %s)", async (ready) => {
    const { app, resolved, store, calls } = await startOpen()
    const other = { ...BINDING, subjectId: "subject-b" }
    const otherId = (await store.open(other, EXPIRES_AT))!
    if (ready) await store.markReady("session-1", BINDING)
    calls.find.mockClear()
    calls.markReady.mockClear()

    const first = await send(app, "DELETE", OWN)
    const again = await send(app, "DELETE", OWN)

    expectEmpty(first, 200)
    expectEmpty(again, 404)
    expect(calls.close.mock.calls).toEqual([
      ["session-1", BINDING],
      ["session-1", BINDING],
    ])
    expect(calls.find).not.toHaveBeenCalled()
    expect(calls.markReady).not.toHaveBeenCalled()
    expect(resolved).toHaveLength(2)
    expect(await store.find(otherId, other)).toEqual({ ready: false })
  })

  it.each<[string, Record<string, string | string[]>]>([
    ["no version", { ...bearer("a"), "mcp-session-id": "session-1" }],
    ["another version", { ...OWN, "mcp-protocol-version": "2025-06-18" }],
    ["two versions", { ...OWN, "mcp-protocol-version": [VERSION, VERSION] }],
    ["a list of versions", { ...OWN, "mcp-protocol-version": `${VERSION}, ${VERSION}` }],
    ["no session", { ...bearer("a"), "mcp-protocol-version": VERSION }],
    ["an empty session", { ...OWN, "mcp-session-id": "" }],
    ["the same session twice", { ...OWN, "mcp-session-id": ["session-1", "session-1"] }],
    ["a list of sessions", { ...OWN, "mcp-session-id": "session-1, session-1" }],
  ])("refuses a DELETE with %s", async (_case, headers) => {
    const { app, touched, opened } = await startOpen()

    expectEmpty(await send(app, "DELETE", headers), 400)

    expect(touched()).toBe(0)
    expect(opened()).toHaveLength(1)
  })

  it.each<[string, Partial<ReturnType<typeof holder>>]>([
    ["subject", { subjectId: "subject-other" }],
    ["reference", { reference: "reference-other" }],
    ["authorization ID", { authorizationId: "private-authorization-other" }],
    ["client", { clientId: "client-other" }],
    ["organization", { organizationId: "organization-other" }],
  ])("does not tell the session of another %s from one that does not exist", async (_case, changed) => {
    const { app, opened } = await startOpen(resolveOther(changed))

    const alien = await send(app, "DELETE", inSession("other", "session-1"))
    const unknown = await send(app, "DELETE", inSession("other", "session-9"))

    expectEmpty(alien, 404)
    expectEmpty(unknown, 404)
    // Injection also shows Date, and the two answers can fall in different seconds.
    const comparable = ({ headers }: typeof alien) => ({ ...headers, date: undefined })
    expect(comparable(alien)).toEqual(comparable(unknown))
    expect(opened()).toHaveLength(1)
  })

  it("answers 404 at the exact expiry of a session shorter than its authorization", async () => {
    const { app, store, control } = await startOpen()
    const end = new Date(control.now.getTime() + 1_000)
    const id = (await store.open(BINDING, end))!
    control.now = end

    expectEmpty(await send(app, "DELETE", inSession("a", id)), 404)
  })

  it.each<[string, Record<string, string | string[]>, number]>([
    ["a length of zero", { "content-length": "0" }, 200],
    ["a declared body", { "content-length": "2" }, 400],
    ["a declared body over the limit", { "content-length": "16385" }, 413],
    ["two lengths", { "content-length": ["0", "0"] }, 400],
    ["both framings", { "content-length": "0", ...CHUNKED }, 400],
    ["another transfer coding", { "transfer-encoding": "gzip" }, 400],
  ])("applies the framing rules of the POST to a DELETE with %s", async (_case, headers, status) => {
    const { app, calls, opened } = await startOpen()

    expectEmpty(await send(app, "DELETE", { ...OWN, ...headers }), status)

    expect(calls.close).toHaveBeenCalledTimes(status === 200 ? 1 : 0)
    expect(opened()).toHaveLength(status === 200 ? 0 : 1)
  })

  it("accepts an empty chunked body and refuses its first byte without waiting for the end", async () => {
    const empty = await pause(createClock())
    empty.payload.end()
    expectEmpty((await empty.done).response!, 200)

    const filled = await pause(createClock())
    filled.payload.write("x")
    expectEmpty((await filled.done).response!, 400)
    expect(filled.touched()).toBe(0)
    expect(filled.input.listenerCount("data")).toBe(0)
  })

  it("keeps the authority as it was validated while it waits", async () => {
    const grant = { kind: "authorized" as const, ...holder("a"), expiresAt: new Date(EXPIRES_AT) }
    const t = await pause(createClock(), async () => grant)

    grant.subjectId = "subject-other"
    grant.expiresAt.setTime(0)
    t.payload.end()

    expectEmpty((await t.done).response!, 200)
    expect(t.calls.close.mock.calls).toEqual([["session-1", BINDING]])
  })

  it.each<[string, number]>([
    ["deadline", 503],
    ["authorization", 401],
    ["deadline during the last read of the wall clock", 503],
  ])("does not close once the %s is lost, even with no alarm run", async (kind, status) => {
    const clock = createClock()
    const t = await pause(clock)
    if (kind === "deadline") clock.pass(1_750)
    else if (kind === "authorization") t.control.now = EXPIRES_AT
    else {
      const wall = t.control.now
      Object.defineProperty(t.control, "now", {
        get: () => {
          clock.pass(1_750)
          return wall
        },
      })
    }
    t.payload.end()

    const response = (await t.done).response!

    expectEmpty(response, status)
    expect(response.headers["www-authenticate"]).toBe(
      status === 401
        ? `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`
        : undefined
    )
    expect(t.touched()).toBe(0)
    expect(clock.scheduled.size).toBe(0)
  })

  it("does not close for a client that left before the effect", async () => {
    const clock = createClock()
    const t = await pause(clock)

    t.output.destroy()

    expect((await t.done).error).toMatchObject({ code: "LIGHT_ECONNRESET" })
    t.payload.end()
    await settle()
    expect(t.writes).not.toHaveBeenCalled()
    expect(t.touched()).toBe(0)
    expect(clock.scheduled.size).toBe(0)
  })

  it.each<["alarm" | "client", boolean]>([
    ["alarm", true],
    ["alarm", false],
    ["client", true],
    ["client", false],
  ])("stops waiting for a hung close on the %s and takes its late end", async (cause, succeeds) => {
    const clock = createClock()
    const t = await pause(clock)
    const closed = Promise.withResolvers<boolean>()
    t.calls.close.mockReturnValueOnce(closed.promise)
    const before = ["close", "finish"].map((event) => t.output.listenerCount(event))
    t.payload.end()
    await settle()
    expect(t.calls.close).toHaveBeenCalledTimes(1)
    expect(t.writes).not.toHaveBeenCalled()

    if (cause === "alarm") clock.advance(1_750)
    else t.output.destroy()

    const { response, error } = await t.done
    if (cause === "alarm") expectEmpty(response!, 503)
    else expect(error).toMatchObject({ code: "LIGHT_ECONNRESET" })
    await settle()
    const after = ["close", "finish"].map((event) => t.output.listenerCount(event))
    expect(after.every((count, index) => count <= before[index]!)).toBe(true)

    if (succeeds) closed.resolve(true)
    else closed.reject(new Error("synthetic-private"))
    await settle()
    expect(t.writes).toHaveBeenCalledTimes(cause === "alarm" ? 1 : 0)
    expect(t.observed).toEqual(cause === "alarm" ? [503] : [])
    expect(t.calls.close).toHaveBeenCalledTimes(1)
    expect(clock.scheduled.size).toBe(0)
  })

  it.each<[string, number, number]>([
    ["with one instant left", 1_749, 200],
    ["at the deadline, before the alarm", 1_750, 503],
    ["after the authorization ended", 0, 401],
  ])("checks again after a close that ends %s", async (kind, elapsed, status) => {
    const clock = createClock()
    const t = await pause(clock)
    t.calls.close.mockImplementationOnce(async () => {
      clock.pass(elapsed)
      if (kind === "after the authorization ended") t.control.now = EXPIRES_AT
      return true
    })
    t.payload.end()

    expectEmpty((await t.done).response!, status)
    expect(t.calls.close).toHaveBeenCalledTimes(1)
  })

  // `lose` runs while the answer is being prepared, after its status was chosen.
  const startPreparing = async (
    lose: (t: {
      clock: ReturnType<typeof createClock>
      control: ReturnType<typeof createSessions>["control"]
      output: ServerResponse
    }) => void
  ) => {
    const clock = createClock()
    const observed: number[] = []
    const started = await startOpen(undefined, clock.timer, (instance) => {
      instance.addHook("onRequest", async (_request, reply) => {
        const names = reply.raw.getHeaderNames.bind(reply.raw)
        vi.spyOn(reply.raw, "getHeaderNames").mockImplementationOnce(() => {
          lose({ clock, control: started.control, output: reply.raw })
          return names()
        })
      })
      instance.addHook("onResponse", async (_request, reply) => {
        observed.push(reply.statusCode)
      })
    })
    return { ...started, clock, observed }
  }
  const CHALLENGE = `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`
  const LAST_VALID = new Date(EXPIRES_AT.getTime() - 1)

  it.each<[string, Method, Record<string, string>, number, number]>([
    ["the 405", "GET", bearer("a"), 405, 0],
    ["the 200", "DELETE", OWN, 200, 1],
    ["the 404", "DELETE", inSession("a", "session-9"), 404, 1],
    ["the 400 of a header", "DELETE", bearer("a"), 400, 0],
    ["the 400 of a body", "DELETE", { ...OWN, "content-length": "2" }, 400, 0],
    ["the 413", "DELETE", { ...OWN, "content-length": "16385" }, 413, 0],
  ])("checks the authorization again when %s is ready", async (_case, method, headers, status, closes) => {
    for (const [wall, elapsed, expected] of [
      [LAST_VALID, 1_749, status],
      [EXPIRES_AT, 1_749, 401],
      [EXPIRES_AT, 1_750, 503],
    ] as const) {
      const t = await startPreparing(({ clock, control }) => {
        clock.pass(elapsed)
        control.now = wall
      })

      const response = await send(t.app, method, headers)

      expectEmpty(response, expected)
      expect(response.headers["www-authenticate"]).toBe(expected === 401 ? CHALLENGE : undefined)
      expect(response.headers.allow).toBe(expected === 405 ? "POST, DELETE" : undefined)
      expect(t.observed).toEqual([expected])
      expect(t.calls.close).toHaveBeenCalledTimes(closes)
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  it.each(["deadline", "connection"])(
    "obeys the %s that the last read of the wall clock loses",
    async (kind) => {
      let writes = () => 0
      const t = await startPreparing(({ clock, control, output }) => {
        const writeHead = vi.spyOn(output, "writeHead")
        writes = () => writeHead.mock.calls.length
        const wall = control.now
        Object.defineProperty(control, "now", {
          get: () => {
            if (kind === "deadline") clock.pass(1_750)
            else output.destroy()
            return wall
          },
        })
      })

      const result = await send(t.app, "GET", bearer("a")).then(
        (response) => ({ response, error: undefined }),
        (error: unknown) => ({ response: undefined, error })
      )

      if (kind === "deadline") expectEmpty(result.response!, 503)
      else expect(result.error).toMatchObject({ code: "LIGHT_ECONNRESET" })
      expect(writes()).toBe(kind === "deadline" ? 1 : 0)
    }
  )

  it.each([
    [LAST_VALID, 1_749, 400],
    [EXPIRES_AT, 1_749, 401],
    [EXPIRES_AT, 1_750, 503],
  ])("refuses a body that arrives at %s, %s ms", async (wall, elapsed, status) => {
    const clock = createClock()
    const t = await pause(clock)
    clock.pass(elapsed)
    t.control.now = wall

    t.payload.write("x")

    const response = (await t.done).response!
    expectEmpty(response, status)
    expect(response.headers["www-authenticate"]).toBe(status === 401 ? CHALLENGE : undefined)
    expect(t.touched()).toBe(0)
    expect(t.input.listenerCount("data")).toBe(0)
  })

  it("keeps at most two closures, each until the store ends, apart from everything else", async () => {
    const clock = createClock()
    const { app, calls } = await startOpen(undefined, clock.timer)
    const ends = Array.from({ length: 4 }, () => Promise.withResolvers<boolean>())
    for (const end of ends) calls.close.mockReturnValueOnce(end.promise)
    const end = () => send(app, "DELETE", OWN)
    try {
      const hung = [end(), end()]
      await settle()
      expect(calls.close).toHaveBeenCalledTimes(2)
      expectEmpty(await end(), 503)
      // Neither the resolver nor the other methods are affected.
      expectEmpty(await send(app, "GET", bearer("a")), 405)
      expectOpened(await post(app, initialize(), bearer("a")), "session-2")

      clock.advance(1_750)
      for (const response of await Promise.all(hung)) expectEmpty(response, 503)
      expectEmpty(await end(), 503)
      expect(calls.close).toHaveBeenCalledTimes(2)

      ends[0]!.resolve(true)
      ends[1]!.reject(new Error("synthetic-private"))
      await settle()
      const again = [end(), end()]
      await settle()
      expect(calls.close).toHaveBeenCalledTimes(4)
      expectEmpty(await end(), 503)
      ends[2]!.resolve(true)
      ends[3]!.resolve(false)
      const [first, second] = await Promise.all(again)
      expectEmpty(first!, 200)
      expectEmpty(second!, 404)
      expect(clock.scheduled.size).toBe(0)
    } finally {
      for (const pending of ends) pending.resolve(false)
      await settle()
    }
  })

  it.each(["true", "false", "a rejection", "an exception", "no answer"])(
    "frees the place of a closure exactly once after %s",
    async (kind) => {
      const { app, calls } = await startOpen()
      for (let count = 0; count < 3; count += 1) {
        calls.close.mockImplementationOnce(() => {
          if (kind === "an exception") throw new Error("synthetic-private")
          if (kind === "a rejection") return Promise.reject(new Error("synthetic-private"))
          return Promise.resolve((kind === "no answer" ? undefined : kind === "true") as boolean)
        })
        await send(app, "DELETE", OWN)
      }
      expect(calls.close).toHaveBeenCalledTimes(3)

      const late = Promise.withResolvers<boolean>()
      calls.close.mockReturnValueOnce(late.promise).mockReturnValueOnce(late.promise)
      const hung = [send(app, "DELETE", OWN), send(app, "DELETE", OWN)]
      await settle()
      expectEmpty(await send(app, "DELETE", OWN), 503)
      expect(calls.close).toHaveBeenCalledTimes(5)
      late.resolve(true)
      for (const response of await Promise.all(hung)) expectEmpty(response, 200)
    }
  )

  it("counts the closure of a client that left, and a request that enters during the last read", async () => {
    const t = await pause(createClock())
    const late = Promise.withResolvers<boolean>()
    t.calls.close.mockReturnValueOnce(late.promise).mockReturnValueOnce(late.promise)
    const wall = t.control.now
    const entered: Promise<Awaited<ReturnType<typeof send>>>[] = []
    Object.defineProperty(t.control, "now", {
      configurable: true,
      get: () => {
        Object.defineProperty(t.control, "now", { value: wall, writable: true })
        entered.push(send(t.app, "DELETE", OWN), send(t.app, "DELETE", OWN))
        return wall
      },
    })
    try {
      t.payload.end()
      await settle()
      await settle()
      t.output.destroy()
      await t.done
      expect(t.calls.close).toHaveBeenCalledTimes(2)
      expectEmpty(await send(t.app, "DELETE", OWN), 503)
      expect(t.calls.close).toHaveBeenCalledTimes(2)
    } finally {
      late.resolve(true)
    }
    const statuses = (await Promise.all(entered)).map(({ statusCode }) => statusCode)
    expect(statuses.sort()).toEqual([200, 503])
  })

  it.each(["a rejection", "an exception", "no answer"])(
    "answers 503 once, with no detail, when the store ends with %s",
    async (kind) => {
      const entries: string[] = []
      const logger = pino({ level: "trace" }, { write: (line: string) => entries.push(line) })
      const { app, calls } = await startOpen(undefined, undefined, undefined, true, logger)
      calls.close.mockImplementationOnce(() => {
        if (kind === "an exception") throw new Error("synthetic-private")
        if (kind === "a rejection") return Promise.reject(new Error("synthetic-private"))
        return Promise.resolve(undefined as unknown as boolean)
      })

      expectEmpty(await send(app, "DELETE", OWN), 503)

      expect(calls.close).toHaveBeenCalledTimes(1)
      expect(entries).toEqual([])
    }
  )
})

describe("MCP session continuation (C04)", () => {
  const BINDING: SessionBinding = { resource: RESOURCE, ...holder("a") }
  const OWN = inSession("a", "session-1")
  const CHALLENGE = `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`
  const JUST_VALID = new Date(EXPIRES_AT.getTime() - 1)
  const MEDIA = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  }

  const expectEmpty = (response: Awaited<ReturnType<typeof post>>, status: number) => {
    expect(response.statusCode).toBe(status)
    expect(response.body).toBe("")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["content-length"]).toBe("0")
    expect(response.headers).not.toHaveProperty("content-type")
    expect(response.headers).not.toHaveProperty("mcp-session-id")
    expect(response.headers["www-authenticate"]).toBe(status === 401 ? CHALLENGE : undefined)
    expect(JSON.stringify(response.headers)).not.toMatch(/synthetic-private|private-authorization/)
  }

  // A host with one session of `a` that is not ready, whose store is watched. `lose` runs while the
  // answer is being prepared, after its status was chosen.
  const seed = async ({
    resolve,
    logger,
    lose,
  }: {
    resolve?: AuthorizationResolver
    logger?: Logger
    lose?: (t: {
      clock: ReturnType<typeof createClock>
      control: ReturnType<typeof createSessions>["control"]
    }) => void
  } = {}) => {
    const clock = createClock()
    const observed: number[] = []
    const entered = Promise.withResolvers<{ input: IncomingMessage; output: ServerResponse }>()
    const started = await start(
      resolve,
      clock.timer,
      (instance) => {
        instance.addHook("onRequest", async (request, reply) => {
          entered.resolve({ input: request.raw, output: reply.raw })
          if (!lose) return
          const names = reply.raw.getHeaderNames.bind(reply.raw)
          vi.spyOn(reply.raw, "getHeaderNames").mockImplementationOnce(() => {
            lose({ clock, control: started.control })
            return names()
          })
        })
        instance.addHook("onResponse", async (_request, reply) => {
          observed.push(reply.statusCode)
        })
      },
      true,
      logger
    )
    await started.store.open(BINDING, EXPIRES_AT)
    const transition = started.store.markReady
    const markReady = vi.spyOn(started.store, "markReady")
    const find = vi.spyOn(started.store, "find")
    const others = [vi.spyOn(started.store, "open"), find, vi.spyOn(started.store, "close")]
    const notify = (headers: Record<string, string | string[]> = OWN, params?: unknown) =>
      post(started.app, params === undefined ? INITIALIZED : { ...INITIALIZED, params }, headers)
    const untouched = () => {
      for (const call of [markReady, ...others]) expect(call).not.toHaveBeenCalled()
      expect(started.opened()[0]?.ready).toBe(false)
    }
    const calls = { transition, markReady, find, others }
    return { ...started, ...calls, clock, observed, entered, notify, untouched }
  }

  // The same, with a request that waits for the end of its body.
  const pause = async (message: object = INITIALIZED) => {
    const t = await seed()
    const payload = new PassThrough()
    onTestFinished(() => void payload.destroy())
    const done = t.app
      .inject({
        method: "POST",
        url: "/mcp/portfolio?private=synthetic-private",
        headers: { ...OWN, ...MEDIA, "transfer-encoding": "chunked" },
        payload,
      })
      .then(
        (response) => ({ response, error: undefined }),
        (error: unknown) => ({ response: undefined, error })
      )
    const { input, output } = await t.entered.promise
    const writes = vi.spyOn(output, "writeHead")
    await settle()
    expect(input.listenerCount("data")).toBe(1)
    const finish = () => void payload.end(JSON.stringify(message))
    return { ...t, done, output, writes, finish }
  }

  it("answers 202 only after the store made the session ready", async () => {
    const t = await pause()
    const gate = Promise.withResolvers<void>()
    t.markReady.mockImplementationOnce(async (...call) => {
      await gate.promise
      return t.transition(...call)
    })
    t.finish()
    await settle()
    expect(t.markReady.mock.calls).toEqual([["session-1", BINDING]])
    expect(t.opened()[0]?.ready).toBe(false)
    expect(t.writes).not.toHaveBeenCalled()

    gate.resolve()

    expectEmpty((await t.done).response!, 202)
    expect(t.opened()[0]?.ready).toBe(true)
    expect(t.observed).toEqual([202])
  })

  it("repeats without renewing and leaves every other session alone", async () => {
    const t = await seed()
    const other = { ...BINDING, subjectId: "subject-b" }
    await t.store.open(other, EXPIRES_AT)
    t.others[0]!.mockClear()

    expectEmpty(await t.notify(), 202)
    expectEmpty(await t.notify(), 202)

    expect(t.opened()).toEqual([
      { binding: BINDING, expiresAt: EXPIRES_AT, ready: true },
      { binding: other, expiresAt: EXPIRES_AT, ready: false },
    ])
    expect(t.markReady.mock.calls).toEqual([
      ["session-1", BINDING],
      ["session-1", BINDING],
    ])
    for (const call of t.others) expect(call).not.toHaveBeenCalled()
    expect(t.resolved).toHaveLength(2)
    expect(t.clock.scheduled.size).toBe(0)
  })

  it.each<[string, unknown]>([
    ["no metadata", {}],
    ["empty metadata", { _meta: {} }],
    ["a progress token", { _meta: { progressToken: "token" } }],
    ["a numeric progress token", { _meta: { progressToken: 7 } }],
    ["a related task", { _meta: { "io.modelcontextprotocol/related-task": { taskId: "task" } } }],
    ["other metadata", { _meta: { "example.invalid/any": { actor: ["synthetic-private"] } } }],
  ])("accepts and ignores params with %s", async (_case, params) => {
    const t = await seed()

    expectEmpty(await t.notify(OWN, params), 202)

    expect(t.markReady.mock.calls).toEqual([["session-1", BINDING]])
  })

  it.each<[string, unknown]>([
    ["an actor", { subjectId: "synthetic-private" }],
    ["an actor beside the metadata", { _meta: {}, authorizationId: "synthetic-private" }],
    ["null metadata", { _meta: null }],
    ["a list of metadata", { _meta: [] }],
    ["a fractional progress token", { _meta: { progressToken: 1.5 } }],
    ["a null progress token", { _meta: { progressToken: null } }],
    ["a related task with no ID", { _meta: { "io.modelcontextprotocol/related-task": {} } }],
    ["an own __proto__", JSON.parse('{"__proto__":{}}')],
  ])("refuses params with %s", async (_case, params) => {
    const t = await seed()

    expectEmpty(await t.notify(OWN, params), 400)

    t.untouched()
  })

  // The envelope comes before the method and the session: these are not even a notification.
  it.each<[string, unknown]>([
    ["null", null],
    ["a list", []],
    ["a string", "synthetic-private"],
    ["a number", 7],
    ["a boolean", true],
  ])("refuses the envelope, and not the params, when they are %s", async (_case, params) => {
    const t = await seed()

    expectInputError(await t.notify(OWN, params), -32600)
    expectInputError(await t.notify(bearer("a"), params), -32600)
    t.untouched()

    expectEmpty(await t.notify(OWN, { value: params }), 400)
    t.untouched()

    expectEmpty(await t.notify(OWN, { _meta: { value: params } }), 202)
    expect(t.markReady.mock.calls).toEqual([["session-1", BINDING]])
  })

  it.each<[string, object]>([
    ["no params", {}],
    ["invalid params", { params: { a: 1 } }],
  ])("is no notification with an ID and %s, and makes nothing ready", async (_case, extra) => {
    const t = await seed()

    expectEmpty(await post(t.app, { ...INITIALIZED, id: 1, ...extra }, OWN), 400)

    expect(t.find.mock.calls).toEqual([["session-1", BINDING]])
    expect(t.markReady).not.toHaveBeenCalled()
    expect(t.opened()[0]?.ready).toBe(false)
  })

  it.each([
    "notifications/cancelled",
    "Notifications/initialized",
    "initialize",
    "ping",
    "tools/call",
    "synthetic-private",
  ])("refuses %s as a notification, whatever the session", async (method) => {
    const t = await seed()

    for (const headers of [OWN, bearer("a")]) {
      expectEmpty(await post(t.app, { jsonrpc: "2.0", method }, headers), 400)
    }

    t.untouched()
  })

  it.each<[string, Record<string, string | string[]>]>([
    ["no version", { ...bearer("a"), "mcp-session-id": "session-1" }],
    ["another version", { ...OWN, "mcp-protocol-version": "2025-06-18" }],
    ["two versions", { ...OWN, "mcp-protocol-version": [VERSION, VERSION] }],
    ["no session", { ...bearer("a"), "mcp-protocol-version": VERSION }],
    ["an empty session", { ...OWN, "mcp-session-id": "" }],
    ["the same session twice", { ...OWN, "mcp-session-id": ["session-1", "session-1"] }],
    ["a list of sessions", { ...OWN, "mcp-session-id": "session-1, session-1" }],
  ])("refuses a notification with %s", async (_case, headers) => {
    const t = await seed()

    expectEmpty(await t.notify(headers), 400)

    t.untouched()
  })

  it.each<[string, Partial<ReturnType<typeof holder>>]>([
    ["subject", { subjectId: "subject-other" }],
    ["reference", { reference: "reference-other" }],
    ["authorization ID", { authorizationId: "private-authorization-other" }],
    ["client", { clientId: "client-other" }],
    ["organization", { organizationId: "organization-other" }],
  ])("does not tell the session of another %s from an unknown one", async (_case, changed) => {
    const t = await seed({ resolve: resolveOther(changed) })

    const alien = await t.notify(inSession("other", "session-1"))
    const unknown = await t.notify(inSession("other", "session-9"))

    expectEmpty(alien, 404)
    expectEmpty(unknown, 404)
    const comparable = ({ headers }: typeof alien) => ({ ...headers, date: undefined })
    expect(comparable(alien)).toEqual(comparable(unknown))
    expect(t.opened()[0]?.ready).toBe(false)
  })

  it.each<[string, (t: Awaited<ReturnType<typeof seed>>, id: string, end: Date) => void]>([
    ["expires", ({ control }, _id, end) => void (control.now = end)],
    ["is gone", ({ control }, id) => control.forget(id)],
    [
      "changes hands",
      ({ control }, id) => control.replaceBinding(id, { ...BINDING, reference: "reference-other" }),
    ],
  ])("answers 404 when the session %s on the way to the store", async (_case, change) => {
    const t = await seed()
    const end = new Date(t.control.now.getTime() + 1_000)
    const id = (await t.store.open(BINDING, end))!
    t.control.meanwhile = () => change(t, id, end)

    expectEmpty(await t.notify(inSession("a", id)), 404)

    expect(t.control.transitions).toBe(1)
    expect(t.opened().some(({ ready }) => ready)).toBe(false)
  })

  it("answers 404 after the session was ended", async () => {
    const t = await seed()
    const ended = await t.app.inject({ method: "DELETE", url: "/mcp/portfolio", headers: OWN })
    expect(ended.statusCode).toBe(200)

    expectEmpty(await t.notify(), 404)
  })

  it.each(["a rejection", "an exception", "no answer"])(
    "answers 503 once, with no detail, when the store ends with %s",
    async (kind) => {
      const entries: string[] = []
      const logger = pino({ level: "trace" }, { write: (line: string) => entries.push(line) })
      const t = await seed({ logger })
      t.markReady.mockImplementationOnce(() => {
        if (kind === "an exception") throw new Error("synthetic-private")
        if (kind === "a rejection") return Promise.reject(new Error("synthetic-private"))
        return Promise.resolve(undefined as unknown as boolean)
      })

      expectEmpty(await t.notify(), 503)

      expect(t.markReady).toHaveBeenCalledTimes(1)
      expect(entries).toEqual([])
    }
  )

  it.each([
    [JUST_VALID, 1_749, 202],
    [EXPIRES_AT, 1_749, 401],
    [EXPIRES_AT, 1_750, 503],
  ])("looks again before the store is asked, at %s and %s ms", async (wall, elapsed, status) => {
    const t = await pause()
    t.clock.pass(elapsed)
    t.control.now = wall
    t.finish()

    expectEmpty((await t.done).response!, status)
    expect(t.markReady).toHaveBeenCalledTimes(status === 202 ? 1 : 0)
    expect(t.clock.scheduled.size).toBe(0)
  })

  it.each([
    [1_749, JUST_VALID, 202],
    [1_749, EXPIRES_AT, 401],
    [1_750, EXPIRES_AT, 503],
  ])("looks again after the transition, at %s ms and %s", async (elapsed, wall, status) => {
    const t = await pause()
    t.markReady.mockImplementationOnce(async () => {
      t.clock.pass(elapsed)
      t.control.now = wall
      return true
    })
    t.finish()

    expectEmpty((await t.done).response!, status)
    expect(t.markReady).toHaveBeenCalledTimes(1)
  })

  it.each<["alarm" | "client", boolean]>([
    ["alarm", true],
    ["alarm", false],
    ["client", true],
    ["client", false],
  ])("stops waiting for a hung store on the %s and takes its late end", async (cause, succeeds) => {
    const t = await pause()
    const late = Promise.withResolvers<boolean>()
    t.markReady.mockReturnValueOnce(late.promise)
    t.finish()
    await settle()
    expect(t.markReady).toHaveBeenCalledTimes(1)

    if (cause === "alarm") t.clock.advance(1_750)
    else t.output.destroy()

    const { response, error } = await t.done
    if (cause === "alarm") expectEmpty(response!, 503)
    else expect(error).toMatchObject({ code: "LIGHT_ECONNRESET" })
    if (succeeds) late.resolve(true)
    else late.reject(new Error("synthetic-private"))
    await settle()
    expect(t.writes).toHaveBeenCalledTimes(cause === "alarm" ? 1 : 0)
    expect(t.observed).toEqual(cause === "alarm" ? [503] : [])
    expect(t.markReady).toHaveBeenCalledTimes(1)
    expect(t.clock.scheduled.size).toBe(0)
  })

  it("keeps at most two continuations, each until the store ends, apart from the rest", async () => {
    const t = await seed()
    const ends = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()]
    for (const end of ends) t.markReady.mockReturnValueOnce(end.promise)
    try {
      const hung = [t.notify(), t.notify()]
      await settle()
      expect(t.markReady).toHaveBeenCalledTimes(2)
      expectEmpty(await t.notify(), 503)
      // Neither the other methods nor the closures are affected.
      const get = await t.app.inject({ method: "GET", url: "/mcp/portfolio", headers: OWN })
      expect(get.statusCode).toBe(405)
      const headers = inSession("a", "session-9")
      const ended = await t.app.inject({ method: "DELETE", url: "/mcp/portfolio", headers })
      expect(ended.statusCode).toBe(404)

      t.clock.advance(1_750)
      for (const response of await Promise.all(hung)) expectEmpty(response, 503)
      expectEmpty(await t.notify(), 503)
      expect(t.markReady).toHaveBeenCalledTimes(2)

      ends[0]!.resolve(true)
      await settle()
      expectEmpty(await t.notify(), 202)
      ends[1]!.reject(new Error("synthetic-private"))
      await settle()
      const both = await Promise.all([t.notify(), t.notify()])
      for (const response of both) expectEmpty(response, 202)
      expect(t.markReady).toHaveBeenCalledTimes(5)
      expect(t.clock.scheduled.size).toBe(0)
    } finally {
      for (const end of ends) end.resolve(false)
      await settle()
    }
  })

  it.each<[string, string, Record<string, string>, number]>([
    ["the 202", JSON.stringify(INITIALIZED), {}, 202],
    ["the 404", JSON.stringify(INITIALIZED), { "mcp-session-id": "session-9" }, 404],
    ["the 400 of its params", JSON.stringify({ ...INITIALIZED, params: { a: 1 } }), {}, 400],
    ["the parse error", "{", {}, -32700],
    ["the invalid request", "[]", {}, -32600],
    ["the 400 of a length", "{", { "content-length": "2" }, 400],
    ["the 406", "{}", { accept: "application/json" }, 406],
    ["the 413", "{}", { "content-length": "16385" }, 413],
    ["the 415", "{}", { "content-type": "text/plain" }, 415],
  ])("checks the authorization again when %s of a POST is ready", async (_case, payload, changed, status) => {
    for (const [wall, elapsed, expected] of [
      [JUST_VALID, 1_749, status],
      [EXPIRES_AT, 1_749, 401],
      [EXPIRES_AT, 1_750, 503],
    ] as const) {
      const t = await seed({
        lose: ({ clock, control }) => {
          clock.pass(elapsed)
          control.now = wall
        },
      })

      const response = await t.app.inject({
        method: "POST",
        url: "/mcp/portfolio?private=synthetic-private",
        headers: { ...OWN, ...MEDIA, ...changed },
        payload,
      })

      if (expected === -32700 || expected === -32600) expectInputError(response, expected)
      else expectEmpty(response, expected)
      expect(t.observed).toEqual([response.statusCode])
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  const ask = (method: string, params?: unknown, id: number | string = 1) => ({
    jsonrpc: "2.0",
    id,
    method,
    ...(params !== undefined && { params }),
  })
  const NAME = "synthetic-private"
  const PONG = { result: {} }
  const NO_TOOLS = { result: { tools: [] } }
  const UNAVAILABLE = { error: { code: -32602, message: "Tool unavailable" } }
  const INVALID_PARAMS = { error: { code: -32602, message: "Invalid params" } }
  const NO_METHOD = { error: { code: -32601, message: "Method not found" } }
  const DELEGATED: [string, object, object][] = [
    ["ping", ask("ping"), PONG],
    ["tools/list", ask("tools/list"), NO_TOOLS],
    ["tools/call", ask("tools/call", { name: NAME }), UNAVAILABLE],
  ]

  const expectAnswer = (
    response: Awaited<ReturnType<typeof post>>,
    outcome: object,
    id: number | string = 1
  ) => {
    expect(response.statusCode).toBe(200)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["content-type"]).toBe("application/json")
    expect(response.headers["content-length"]).toBe(String(Buffer.byteLength(response.body)))
    expect(response.headers).not.toHaveProperty("mcp-session-id")
    expect(response.headers).not.toHaveProperty("www-authenticate")
    expect(JSON.stringify(response.headers)).not.toMatch(/synthetic-private|private-authorization/)
    expect(response.json()).toStrictEqual({ jsonrpc: "2.0", id, ...outcome })
  }

  const makeReady = ({ transition }: Awaited<ReturnType<typeof seed>>) =>
    transition("session-1", BINDING)
  const seedReady = async (...options: Parameters<typeof seed>) => {
    const t = await seed(...options)
    await makeReady(t)
    return t
  }
  const pauseReady = async (message: object) => {
    const t = await pause(message)
    await makeReady(t)
    return t
  }

  const META = { _meta: { progressToken: 7, "example.invalid/any": { actor: [NAME] } } }
  it.each<[string, object, object, number]>([
    ["ping", ask("ping"), PONG, 1],
    ["ping with metadata", ask("ping", META), PONG, 1],
    ["tools/list", ask("tools/list"), NO_TOOLS, 1],
    ["tools/list with empty params", ask("tools/list", {}), NO_TOOLS, 1],
    ["tools/call", ask("tools/call", { name: NAME }), UNAVAILABLE, 1],
    [
      "tools/call with everything",
      ask("tools/call", { name: NAME, arguments: { a: NAME }, ...META }),
      UNAVAILABLE,
      1,
    ],
    ["a call of an inherited name", ask("tools/call", { name: "constructor" }), UNAVAILABLE, 1],
    ["a call with no name in it", ask("tools/call", { name: "" }), UNAVAILABLE, 1],
    ["server/discover", ask("server/discover"), NO_METHOD, 0],
    ["initialized with an ID", ask("notifications/initialized"), NO_METHOD, 0],
    ["resources/list with params", ask("resources/list", { cursor: NAME }), NO_METHOD, 0],
    ["another casing", ask("Ping"), NO_METHOD, 0],
    ["an inherited method", ask("toString"), NO_METHOD, 0],
  ])("answers %s in a ready session", async (_case, message, outcome, delegated) => {
    const t = await seedReady()
    const sdk = watchSdk()
    const before = t.opened()

    expectAnswer(await post(t.app, message, OWN), outcome)

    expect(t.find.mock.calls).toEqual([["session-1", BINDING]])
    expect(t.markReady).not.toHaveBeenCalled()
    expect(t.opened()).toEqual(before)
    expect(sdk.connect).toHaveBeenCalledTimes(delegated)
    expect(sdk.close).toHaveBeenCalledTimes(delegated)
    expect(t.resolved).toHaveLength(1)
    expect(t.clock.scheduled.size).toBe(0)
  })

  it.each<[string, object, object]>([
    ...DELEGATED,
    ["an unknown method", ask("x"), NO_METHOD],
  ])("gives back the exact ID of %s and nothing else", async (_case, message, outcome) => {
    const t = await seedReady()
    for (const id of ["", "1", "é-☃", "\ud800", 0, 2 ** 53 - 1, 1 - 2 ** 53]) {
      expectAnswer(await post(t.app, { ...message, id }, OWN), outcome, id)
    }
  })

  it.each<[string, string, unknown]>([
    ["a cursor", "tools/list", { cursor: NAME }],
    ["an actor", "ping", { subjectId: NAME }],
    ["null metadata", "ping", { _meta: null }],
    ["a wrong progress token", "tools/list", { _meta: { progressToken: 1.5 } }],
    ["a wrong related task", "ping", { _meta: { "io.modelcontextprotocol/related-task": {} } }],
    ["none", "tools/call", undefined],
    ["no name", "tools/call", { arguments: { name: NAME } }],
    ["a name of another type", "tools/call", { name: 7 }],
    ["null arguments", "tools/call", { name: NAME, arguments: null }],
    ["a list of arguments", "tools/call", { name: NAME, arguments: [NAME] }],
    ["an actor beside the name", "tools/call", { name: NAME, authorizationId: NAME }],
    ["a task", "tools/call", { name: NAME, task: {} }],
    ["null metadata of a call", "tools/call", { name: NAME, _meta: null }],
    ["an own __proto__", "tools/call", JSON.parse('{"name":"synthetic-private","__proto__":{}}')],
  ])("refuses params with %s for %s, and only says so", async (_case, method, params) => {
    const t = await seedReady()
    const sdk = watchSdk()

    expectAnswer(await post(t.app, ask(method, params), OWN), INVALID_PARAMS)

    expect(t.find).toHaveBeenCalledTimes(1)
    expect(sdk.connect).not.toHaveBeenCalled()
  })

  it("parses once and hands over the name alone, however deep the arguments are", async () => {
    const t = await seedReady()
    const sdk = watchSdk()
    const deep = "[".repeat(3_000) + "]".repeat(3_000)
    const payload =
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${NAME}",` +
      `"arguments":{"subjectId":"${NAME}","a":${deep}},"_meta":{"example.invalid/any":${deep}}}}`
    const parse = vi.spyOn(JSON, "parse")
    onTestFinished(() => parse.mockRestore())

    const response = await t.app.inject({
      method: "POST",
      url: "/mcp/portfolio",
      headers: { ...OWN, ...MEDIA },
      payload,
    })

    expect(parse.mock.calls.filter(([text]) => text === payload)).toHaveLength(1)
    expectAnswer(response, UNAVAILABLE)
    const [request, options] = sdk.dispatched.mock.calls[0]!
    expect(options).toStrictEqual({
      parsedBody: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: NAME } },
    })
    expect(request.url).toBe(RESOURCE)
    expect([...request.headers.keys()]).toEqual(["accept", "content-type", "mcp-protocol-version"])
  })

  it.each<[string, Record<string, string | string[]>]>([
    ["no version", { ...bearer("a"), "mcp-session-id": "session-1" }],
    ["another version", { ...OWN, "mcp-protocol-version": "2026-07-28" }],
    ["two versions", { ...OWN, "mcp-protocol-version": [VERSION, VERSION] }],
    ["no session", { ...bearer("a"), "mcp-protocol-version": VERSION }],
    ["the same session twice", { ...OWN, "mcp-session-id": ["session-1", "session-1"] }],
    ["a list of sessions", { ...OWN, "mcp-session-id": "session-1, session-1" }],
  ])("refuses a request with %s before looking for the session", async (_case, headers) => {
    const t = await seedReady()

    for (const method of ["ping", "x", "notifications/initialized"]) {
      expectEmpty(await post(t.app, ask(method), headers), 400)
    }

    expect(t.find).not.toHaveBeenCalled()
  })

  it.each<[string, Partial<ReturnType<typeof holder>>]>([
    ["subject", { subjectId: "subject-other" }],
    ["reference", { reference: "reference-other" }],
    ["authorization ID", { authorizationId: "private-authorization-other" }],
    ["client", { clientId: "client-other" }],
    ["organization", { organizationId: "organization-other" }],
  ])("serves no request in the session of another %s, nor tells it", async (_case, changed) => {
    const t = await seedReady({ resolve: resolveOther(changed) })
    const sdk = watchSdk()

    const alien = await post(t.app, ask("ping"), inSession("other", "session-1"))
    const unknown = await post(t.app, ask("ping"), inSession("other", "session-9"))

    expectEmpty(alien, 404)
    expectEmpty(unknown, 404)
    const comparable = ({ headers }: typeof alien) => ({ ...headers, date: undefined })
    expect(comparable(alien)).toEqual(comparable(unknown))
    expect(sdk.connect).not.toHaveBeenCalled()
  })

  it.each(["ping", "x", "tools/call"])("refuses %s before the session is ready", async (method) => {
    const t = await seed()
    const sdk = watchSdk()

    expectEmpty(await post(t.app, ask(method), OWN), 400)

    expect(t.opened()[0]?.ready).toBe(false)
    expect(sdk.connect).not.toHaveBeenCalled()
  })

  it.each(["a rejection", "an exception", "nothing", "no state", "another state"])(
    "answers 503, with no detail, when the store finds the session with %s",
    async (kind) => {
      const entries: string[] = []
      const logger = pino({ level: "trace" }, { write: (line: string) => entries.push(line) })
      const t = await seedReady({ logger })
      const sdk = watchSdk()
      t.find.mockImplementationOnce(() => {
        if (kind === "an exception") throw new Error("synthetic-private")
        if (kind === "a rejection") return Promise.reject(new Error("synthetic-private"))
        const view = kind === "nothing" ? undefined : kind === "no state" ? {} : { ready: 1 }
        return Promise.resolve(view as unknown as { ready: boolean })
      })

      expectEmpty(await post(t.app, ask("ping"), OWN), 503)

      expect(t.find).toHaveBeenCalledTimes(1)
      expect(sdk.connect).not.toHaveBeenCalled()
      expect(entries).toEqual([])
    }
  )

  it.each(DELEGATED)("answers a bare 503 when the SDK fails at %s", async (_method, message) => {
    const entries: string[] = []
    const logger = pino({ level: "trace" }, { write: (line: string) => entries.push(line) })
    const t = await seedReady({ logger })
    const sdk = watchSdk()
    sdk.dispatched.mockRejectedValueOnce(new Error("synthetic-private"))

    expectEmpty(await post(t.app, message, OWN), 503)
    expectEmpty(await post(t.app, ask("ping"), inSession("a", "session-9")), 404)

    expect(sdk.connect).toHaveBeenCalledTimes(1)
    expect(entries).toEqual([])
  })

  const LOOKS = [
    [JUST_VALID, 1_749, 200],
    [EXPIRES_AT, 1_749, 401],
    [EXPIRES_AT, 1_750, 503],
  ] as const
  it.each(["the store", "the SDK", "the end of the SDK", "the answer"])(
    "looks again right before %s",
    async (stage) => {
      for (const [wall, elapsed, status] of LOOKS) {
        const t = await pauseReady(ask("ping"))
        const sdk = watchSdk()
        const lose = () => {
          t.clock.pass(elapsed)
          t.control.now = wall
        }
        if (stage === "the store") lose()
        if (stage === "the SDK") {
          t.find.mockImplementationOnce(async () => {
            lose()
            return { ready: true }
          })
        }
        if (stage === "the end of the SDK") {
          sdk.close.mockImplementationOnce(async function (this: McpServer) {
            lose()
            await sdk.real.close.call(this)
          })
        }
        if (stage === "the answer") {
          const names = t.output.getHeaderNames.bind(t.output)
          vi.spyOn(t.output, "getHeaderNames").mockImplementationOnce(() => {
            lose()
            return names()
          })
        }
        t.finish()

        const response = (await t.done).response!
        if (status === 200) expectAnswer(response, PONG)
        else expectEmpty(response, status)
        const late = status === 200 || stage === "the end of the SDK" || stage === "the answer"
        expect(t.find).toHaveBeenCalledTimes(status === 200 || stage !== "the store" ? 1 : 0)
        expect(sdk.connect).toHaveBeenCalledTimes(late ? 1 : 0)
        expect(t.observed).toEqual([status])
        expect(t.clock.scheduled.size).toBe(0)
        sdk.restore()
      }
    }
  )

  it.each<["alarm" | "client", boolean]>([
    ["alarm", true],
    ["alarm", false],
    ["client", true],
    ["client", false],
  ])("asks the SDK nothing when the store finds late, after the %s", async (cause, succeeds) => {
    const t = await pauseReady(ask("ping"))
    const sdk = watchSdk()
    const late = Promise.withResolvers<{ ready: boolean }>()
    t.find.mockReturnValueOnce(late.promise)
    t.finish()
    await settle()
    expect(t.find).toHaveBeenCalledTimes(1)

    if (cause === "alarm") t.clock.advance(1_750)
    else t.output.destroy()

    const { response, error } = await t.done
    if (cause === "alarm") expectEmpty(response!, 503)
    else expect(error).toMatchObject({ code: "LIGHT_ECONNRESET" })
    if (succeeds) late.resolve({ ready: true })
    else late.reject(new Error("synthetic-private"))
    await settle()
    expect(sdk.connect).not.toHaveBeenCalled()
    expect(t.writes).toHaveBeenCalledTimes(cause === "alarm" ? 1 : 0)
    expect(t.observed).toEqual(cause === "alarm" ? [503] : [])
    expect(t.clock.scheduled.size).toBe(0)
  })

  it.each(["alarm", "client"] as const)(
    "cancels the SDK on the %s and keeps the place until it has closed",
    async (cause) => {
      const t = await pauseReady(ask("ping"))
      const sdk = watchSdk()
      const handler = Promise.withResolvers<AbortSignal>()
      const answer = Promise.withResolvers<void>()
      const closing = Promise.withResolvers<void>()
      const closed = Promise.withResolvers<void>()
      sdk.connect.mockImplementationOnce(async function (this: McpServer, transport) {
        this.server.removeRequestHandler("ping")
        this.server.setRequestHandler("ping", async (_request, { mcpReq }) => {
          handler.resolve(mcpReq.signal)
          await answer.promise
          return {}
        })
        await sdk.real.connect.call(this, transport)
      })
      sdk.close.mockImplementationOnce(async function (this: McpServer) {
        await sdk.real.close.call(this)
        closing.resolve()
        await closed.promise
      })
      try {
        t.finish()
        const signal = await handler.promise
        if (cause === "alarm") t.clock.advance(1_750)
        else t.output.destroy()
        const { response, error } = await t.done
        if (cause === "alarm") expectEmpty(response!, 503)
        else expect(error).toMatchObject({ code: "LIGHT_ECONNRESET" })
        await closing.promise
        expect(signal.aborted).toBe(true)

        const other = Promise.withResolvers<boolean>()
        t.markReady.mockReturnValueOnce(other.promise)
        const second = t.notify()
        await settle()
        expect(t.markReady).toHaveBeenCalledTimes(1)
        expectEmpty(await post(t.app, ask("ping"), OWN), 503)
        closed.resolve()
        await settle()
        expectAnswer(await post(t.app, ask("ping"), OWN), PONG)
        other.resolve(true)
        expectEmpty(await second, 202)
      } finally {
        closed.resolve()
        answer.resolve()
        await settle()
      }
      expect(t.writes).toHaveBeenCalledTimes(cause === "alarm" ? 1 : 0)
      expect(sdk.connect).toHaveBeenCalledTimes(2)
      expect(t.clock.scheduled.size).toBe(0)
    }
  )

  it("shares its two places between finding and making ready, and with nothing else", async () => {
    const t = await seedReady()
    const found = Promise.withResolvers<{ ready: boolean }>()
    const made = Promise.withResolvers<boolean>()
    t.find.mockReturnValueOnce(found.promise)
    t.markReady.mockReturnValueOnce(made.promise)
    try {
      const first = post(t.app, ask("ping"), OWN)
      const second = t.notify()
      await settle()
      expectEmpty(await post(t.app, ask("ping"), OWN), 503)
      expectEmpty(await t.notify(), 503)
      expect(t.find).toHaveBeenCalledTimes(1)
      expect(t.markReady).toHaveBeenCalledTimes(1)
      // What needs no session, and the other methods, go on.
      expectOpened(await post(t.app, initialize(), bearer("a")), "session-2")
      const get = await t.app.inject({ method: "GET", url: "/mcp/portfolio", headers: OWN })
      expect(get.statusCode).toBe(405)
      const headers = inSession("a", "session-9")
      const ended = await t.app.inject({ method: "DELETE", url: "/mcp/portfolio", headers })
      expect(ended.statusCode).toBe(404)

      found.resolve({ ready: true })
      expectAnswer(await first, PONG)
      made.resolve(true)
      expectEmpty(await second, 202)
      const both = [post(t.app, ask("ping"), OWN), post(t.app, ask("x"), OWN)] as const
      expectAnswer(await both[0], PONG)
      expectAnswer(await both[1], NO_METHOD)
    } finally {
      found.resolve({ ready: false })
      made.resolve(false)
      await settle()
    }
  })

  it("gives no third place to requests that enter during the last look of another", async () => {
    const t = await pauseReady(ask("ping"))
    const late = Promise.withResolvers<{ ready: boolean }>()
    t.find.mockReturnValue(late.promise)
    const wall = t.control.now
    const entered: ReturnType<typeof post>[] = []
    Object.defineProperty(t.control, "now", {
      configurable: true,
      get: () => {
        Object.defineProperty(t.control, "now", { value: wall, writable: true })
        entered.push(post(t.app, ask("ping"), OWN), post(t.app, ask("ping"), OWN))
        return wall
      },
    })
    try {
      t.finish()
      await settle()
      await settle()
      expect(t.find).toHaveBeenCalledTimes(2)
    } finally {
      late.resolve({ ready: true })
    }
    const responses = [(await t.done).response!, ...(await Promise.all(entered))]
    expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([200, 200, 503])
  })
})

describe("MCP session initialization (C04)", () => {
  it("checks the authorization ID independently of the reference on lookup and transition", async () => {
    const { store } = createSessions()
    const original = { resource: RESOURCE, ...holder("a") }
    const different = { ...original, authorizationId: "private-authorization-b" }
    const id = (await store.open(original, EXPIRES_AT))!

    expect(await store.find(id, different)).toBeNull()
    expect(await store.markReady(id, different)).toBe(false)
    expect(await store.find(id, original)).toEqual({ ready: false })
    expect(await store.markReady(id, original)).toBe(true)
    expect(await store.find(id, original)).toEqual({ ready: true })
  })

  it("opens a session bound to what the resolver said", async () => {
    const { app, opened, control } = await start()

    const response = await post(app, initialize(), {
      ...bearer("a"),
      "x-organization-id": "organization-2",
    })

    expect(response.statusCode).toBe(200)
    expect(response.headers["content-type"]).toMatch(/^application\/json/)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["mcp-session-id"]).toBe("session-1")
    expect(response.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: VERSION },
    })
    expect(isToolsOnly(response.json().result.capabilities)).toBe(true)
    // The authorization lasts longer, so the session has its own whole life.
    const expiresAt = new Date(control.now.getTime() + LIMITS.sessionTtlMs)
    expect(opened()).toStrictEqual([
      { binding: { resource: RESOURCE, ...holder("a") }, expiresAt, ready: false },
    ])
  })

  it.each<[string, object, boolean]>([
    ["tools", { tools: {} }, true],
    ["tools without change notices", { tools: { listChanged: false } }, true],
    ["change notices", { tools: { listChanged: true } }, false],
    ["another field of tools", { tools: { listChanged: false, extra: false } }, false],
    ["another capability", { tools: {}, resources: {} }, false],
    ["no tools", {}, false],
  ])("judges the capabilities with %s", (_case, capabilities, accepted) => {
    expect(isToolsOnly(capabilities)).toBe(accepted)
  })

  it("is ready for the client of the SDK, which gets the identity of the server", async () => {
    const { app, opened } = await start()
    const { client, transport, exchanges, refused } = createClient(app)

    await client.connect(transport)

    expect(client.getServerVersion()).toMatchObject({
      name: expect.any(String),
      version: expect.any(String),
    })
    expect(isToolsOnly(client.getServerCapabilities())).toBe(true)
    expect(transport.sessionId).toBe("session-1")
    expect(transport.protocolVersion).toBe(VERSION)
    expect(
      exchanges.filter(({ method }) => method === "POST").map(({ status }) => status)
    ).toEqual([200, 202])
    expect(opened()[0]?.ready).toBe(true)
    expect(refused).toEqual([])
  })

  // The control of the test above: the same answer of the route, with only serverInfo changed.
  it.each<[string, unknown]>([
    ["absent", undefined],
    ["without its version", { name: "portfolio" }],
    ["not an object", "portfolio"],
  ])("is refused by that client when serverInfo is %s", async (_case, serverInfo) => {
    const { app, opened } = await start()
    let rewritten = 0
    const { client, transport } = createClient(app, (result) => {
      rewritten += 1
      return { ...result, serverInfo }
    })

    await expect(client.connect(transport)).rejects.toThrow(/serverInfo/)

    expect(rewritten).toBe(1)
    expect(opened()[0]?.ready).toBe(false)
  })

  it("offers its only version to a client that asks for another", async () => {
    const { app } = await start()

    const response = await post(app, initialize("2025-06-18"), bearer("a"))

    expect(response.statusCode).toBe(200)
    expect(response.json().result.protocolVersion).toBe(VERSION)
  })

  it("accepts the initialized notification with an empty 202", async () => {
    const { app, opened } = await start()
    expect((await post(app, initialize(), bearer("a"))).statusCode).toBe(200)

    const response = await post(app, INITIALIZED, inSession("a", "session-1"))

    expect(response.statusCode).toBe(202)
    expect(response.body).toBe("")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(opened()[0]?.ready).toBe(true)
  })

  type Loss = (sessions: Pick<ReturnType<typeof createSessions>, "opened" | "control">) => void

  it.each<[string, Loss]>([
    [
      "expired",
      ({ opened, control }) => {
        control.now = opened()[0]!.expiresAt
      },
    ],
    [
      "gone",
      ({ control }) => {
        control.forget("session-1")
      },
    ],
    [
      "bound to another authorization",
      ({ opened, control }) => {
        const { binding } = opened()[0]!
        control.replaceBinding("session-1", { ...binding, reference: "reference-other" })
      },
    ],
    [
      "bound to another authorization ID with the same reference",
      ({ opened, control }) => {
        const { binding } = opened()[0]!
        control.replaceBinding("session-1", {
          ...binding,
          authorizationId: "private-authorization-other",
        })
      },
    ],
  ])("answers 404, not 202, when the session is %s before it is ready", async (_case, lose) => {
    const { app, opened, control } = await start()
    expect((await post(app, initialize(), bearer("a"))).statusCode).toBe(200)
    expect(opened()[0]?.ready).toBe(false)
    control.meanwhile = () => lose({ opened, control })

    const response = await post(app, INITIALIZED, inSession("a", "session-1"))

    expect(response.statusCode).toBe(404)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(control.transitions).toBe(1)
    expect(opened().some(({ ready }) => ready)).toBe(false)
  })

  it("asks again about a token revoked after initialize and refuses it as invalid", async () => {
    let revoked = false
    const { app, resolved, opened, control } = await start(async ({ token }) => {
      const grant = revoked ? undefined : GRANTS.get(token)
      return grant ?? { kind: "unauthenticated" }
    })
    expect((await post(app, initialize(), bearer("a"))).statusCode).toBe(200)
    revoked = true

    const response = await post(app, INITIALIZED, inSession("a", "session-1"))

    expect(response.statusCode).toBe(401)
    expect(response.headers["www-authenticate"]).toBe(
      `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`
    )
    expect(response.headers["cache-control"]).toBe("no-store")
    const asked = {
      token: "synthetic-token-a",
      resource: RESOURCE,
      signal: expect.any(AbortSignal),
    }
    expect(resolved).toStrictEqual([asked, asked])
    expect(control.transitions).toBe(0)
    expect(opened()[0]?.ready).toBe(false)
  })

  it("refuses a continuation without Bearer with the canonical challenge", async () => {
    const { app, resolved, opened, control } = await start()
    expect((await post(app, initialize(), bearer("a"))).statusCode).toBe(200)

    const response = await post(app, INITIALIZED, {
      "mcp-session-id": "session-1",
      "mcp-protocol-version": VERSION,
    })

    expect(response.statusCode).toBe(401)
    expect(response.headers["www-authenticate"]).toBe(
      `Bearer resource_metadata="${RESOURCE_METADATA}"`
    )
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(resolved).toHaveLength(1)
    expect(control.transitions).toBe(0)
    expect(opened()[0]?.ready).toBe(false)
  })

  it.each<[string, Record<string, string>]>([
    ["no session", { "mcp-protocol-version": VERSION }],
    ["no protocol version", { "mcp-session-id": "session-1" }],
    ["another version", { "mcp-session-id": "session-1", "mcp-protocol-version": "2025-06-18" }],
  ])("refuses a continuation with %s", async (_case, headers) => {
    const { app, opened } = await start()
    expect((await post(app, initialize(), bearer("a"))).statusCode).toBe(200)

    const response = await post(app, INITIALIZED, { ...bearer("a"), ...headers })

    expect(response.statusCode).toBe(400)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(opened()[0]?.ready).toBe(false)
  })

  it.each<[string, Partial<ReturnType<typeof holder>>]>([
    ["subject", { subjectId: "subject-other" }],
    ["reference", { reference: "reference-other" }],
    ["authorization ID", { authorizationId: "private-authorization-other" }],
    ["client", { clientId: "client-other" }],
    ["organization", { organizationId: "organization-other" }],
  ])("answers a session of another %s like one that does not exist", async (_case, changed) => {
    const { app, opened } = await start(resolveOther(changed))
    expect((await post(app, initialize(), bearer("a"))).statusCode).toBe(200)

    const alien = await post(app, INITIALIZED, inSession("other", "session-1"))
    const unknown = await post(app, INITIALIZED, inSession("other", "session-9"))

    expect([alien.statusCode, unknown.statusCode]).toEqual([404, 404])
    expect(alien.body).toBe(unknown.body)
    expect(alien.headers["cache-control"]).toBe("no-store")
    expect(alien.body + JSON.stringify(alien.headers)).not.toContain("private-authorization-")
    expect(opened()[0]?.ready).toBe(false)
    // The control: the session was there, and its own authorization still completes it.
    expect((await post(app, INITIALIZED, inSession("a", "session-1"))).statusCode).toBe(202)
    expect(opened()[0]?.ready).toBe(true)
  })

  it("asks a rotated authorization for a new initialize", async () => {
    const { app, opened } = await start(resolveOther({ reference: "reference-a-rotated" }))
    expect((await post(app, initialize(), bearer("a"))).statusCode).toBe(200)
    expect((await post(app, INITIALIZED, inSession("other", "session-1"))).statusCode).toBe(404)

    const again = await post(app, initialize(), bearer("other"))

    expect(again.statusCode).toBe(200)
    expect(again.headers["mcp-session-id"]).toBe("session-2")
    expect(opened()[1]?.binding.reference).toBe("reference-a-rotated")
    expect((await post(app, INITIALIZED, inSession("other", "session-2"))).statusCode).toBe(202)
    expect(opened().map(({ ready }) => ready)).toEqual([false, true])
  })

  const BINDING: SessionBinding = { resource: RESOURCE, ...holder("a") }
  const CHALLENGE = `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`
  const WALL_START = Date.UTC(2026, 0, 1)
  const TTL = LIMITS.sessionTtlMs

  const expectClosed = (response: Awaited<ReturnType<typeof post>>, status: number) => {
    expect(response.statusCode).toBe(status)
    expect(response.body).toBe("")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["content-length"]).toBe("0")
    expect(response.headers).not.toHaveProperty("content-type")
    expect(response.headers).not.toHaveProperty("mcp-session-id")
    expect(response.headers["www-authenticate"]).toBe(status === 401 ? CHALLENGE : undefined)
  }

  // Both clocks, counted from their start, with no alarm run.
  type MoveTo = (wallMs: number, elapsed: number) => void

  // A host with no session, whose store is watched. `preparing` runs while the answer is prepared.
  const watch = async ({
    authorizedMs = 2 * TTL,
    logger,
    preparing,
  }: { authorizedMs?: number; logger?: Logger; preparing?: (moveTo: MoveTo) => void } = {}) => {
    const clock = createClock()
    const outputs: ServerResponse[] = []
    const expiresAt = new Date(WALL_START + authorizedMs)
    const started = await start(
      async () => ({ kind: "authorized", ...holder("a"), expiresAt }),
      clock.timer,
      (instance) => {
        instance.addHook("onRequest", async (_request, reply) => {
          outputs.push(reply.raw)
          if (!preparing) return
          const names = reply.raw.getHeaderNames.bind(reply.raw)
          vi.spyOn(reply.raw, "getHeaderNames").mockImplementationOnce(() => {
            preparing(moveTo)
            return names()
          })
        })
      },
      true,
      logger
    )
    const moveTo: MoveTo = (wallMs, elapsed) => {
      clock.pass(elapsed)
      started.control.now = new Date(WALL_START + wallMs)
    }
    const realOpen = started.store.open
    const calls = {
      open: vi.spyOn(started.store, "open"),
      find: vi.spyOn(started.store, "find"),
      markReady: vi.spyOn(started.store, "markReady"),
      close: vi.spyOn(started.store, "close"),
    }
    const ask = (message: object = initialize(), headers: Record<string, string | string[]> = {}) =>
      post(started.app, message, { ...bearer("a"), ...headers })
    const outcome = () =>
      ask().then(
        (response) => ({ response, error: undefined }),
        (error: unknown) => ({ response: undefined, error })
      )
    // The alarm ends the requests that wait, or their clients leave.
    const interrupt = (cause: "alarm" | "client") => {
      if (cause === "alarm") clock.advance(1_750)
      else for (const output of outputs) output.destroy()
    }
    return { ...started, clock, outputs, moveTo, realOpen, calls, ask, outcome, interrupt }
  }
  const expectInterrupted = (
    { response, error }: Awaited<ReturnType<Awaited<ReturnType<typeof watch>>["outcome"]>>,
    cause: "alarm" | "client"
  ) => {
    if (cause === "alarm") expectClosed(response!, 503)
    else expect(error).toMatchObject({ code: "LIGHT_ECONNRESET" })
  }
  const withParams = (changed: object) => {
    const message = initialize()
    return { ...message, params: { ...message.params, ...changed } }
  }

  it.each([
    ["longer than the limit", TTL + 1, TTL],
    ["as long as the limit", TTL, TTL],
    ["shorter than the limit", TTL - 1, TTL - 1],
    ["much shorter", 20_000, 20_000],
  ])("ends the session with the first of both when the authorization is %s", async (_case, authorizedMs, life) => {
    const t = await watch({ authorizedMs })
    const sdk = watchSdk()

    expectOpened(await t.ask())

    const expiresAt = new Date(WALL_START + life)
    expect(t.opened()).toEqual([{ binding: BINDING, expiresAt, ready: false }])
    expect(sdk.connect).toHaveBeenCalledTimes(1)
    expect(sdk.close).toHaveBeenCalledTimes(1)
    expect(t.calls.close).not.toHaveBeenCalled()
    expect(t.clock.scheduled.size).toBe(0)

    // Nothing renews it.
    t.moveTo(1_000, 0)
    expectClosed(await t.ask(INITIALIZED, inSession("a", "session-1")), 202)
    expect(t.opened()).toEqual([{ binding: BINDING, expiresAt, ready: true }])
  })

  it.each([
    [TTL - 1, 202],
    [TTL, 404],
    [2 * TTL, 401],
  ])("completes, loses or refuses a session %s ms after it opened", async (wallMs, status) => {
    const t = await watch()
    expectOpened(await t.ask())
    // The authorization was still valid when the request came in.
    t.control.meanwhile = () => t.moveTo(wallMs, 0)

    expectClosed(await t.ask(INITIALIZED, inSession("a", "session-1")), status)

    expect(t.control.transitions).toBe(1)
    expect(t.opened().some(({ ready }) => ready)).toBe(status === 202)
  })

  it("gives back the exact ID of the message", async () => {
    const t = await watch()
    for (const [index, id] of ["", "é-☃", 0, 2 ** 53 - 1].entries()) {
      expectOpened(await t.ask({ ...initialize(), id }), `session-${index + 1}`, id)
    }
  })

  it.each<[string, object]>([
    ["metadata", { _meta: { progressToken: 7, "example.invalid/any": [1] } }],
    ["known capabilities", { capabilities: { roots: { listChanged: true }, sampling: {} } }],
    ["other capabilities", { capabilities: { experimental: { a: {} }, other: { a: 1 } } }],
    ["more about the client", { clientInfo: { name: "é", version: "1", title: "synthetic" } }],
  ])("opens a session for params with %s, and uses none of it", async (_case, changed) => {
    const t = await watch()

    expectOpened(await t.ask(withParams(changed)))

    expect(t.opened()[0]?.binding).toEqual(BINDING)
  })

  // Still within the limit of the body, and beyond what the recursive schema of the SDK can follow.
  const tooDeep: unknown = JSON.parse('{"a":'.repeat(2_500) + "1" + "}".repeat(2_500))
  it.each<[string, object]>([
    ["no params", { ...initialize(), params: undefined }],
    ["empty params", { ...initialize(), params: {} }],
    ["no version", withParams({ protocolVersion: undefined })],
    ["a version that is no text", withParams({ protocolVersion: 1 })],
    ["no capabilities", withParams({ capabilities: undefined })],
    ["a list of capabilities", withParams({ capabilities: [] })],
    ["a wrong capability", withParams({ capabilities: { sampling: 1 } })],
    ["capabilities too deep", withParams({ capabilities: { experimental: { a: tooDeep } } })],
    ["no client", withParams({ clientInfo: undefined })],
    ["a client with no version", withParams({ clientInfo: { name: "test-client" } })],
    ["null metadata", withParams({ _meta: null })],
    ["a wrong progress token", withParams({ _meta: { progressToken: 1.5 } })],
    ["an actor beside them", withParams({ subjectId: "synthetic-private" })],
    ["a session beside them", withParams({ sessionId: "session-1" })],
  ])("answers an initialize with %s as invalid params, asking nobody", async (_case, message) => {
    const t = await watch()
    const sdk = watchSdk()

    const response = await t.ask(message, { "mcp-session-id": "session-1" })

    expect(response.statusCode).toBe(200)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers).not.toHaveProperty("mcp-session-id")
    expect(response.json()).toStrictEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32602, message: "Invalid params" },
    })
    for (const call of Object.values(t.calls)) expect(call).not.toHaveBeenCalled()
    expect(sdk.connect).not.toHaveBeenCalled()
  })

  it("opens another session whatever session and version the headers name", async () => {
    const t = await watch()
    const sdk = watchSdk()
    expectOpened(await t.ask())
    const first = t.opened()[0]

    for (const [index, sessionId] of [
      "session-1",
      "session-9",
      ["session-1", "session-1"],
      "session-1, session-9",
      "",
    ].entries()) {
      const headers = { "mcp-session-id": sessionId, "mcp-protocol-version": "2024-11-05" }
      expectOpened(await t.ask(initialize(), headers), `session-${index + 2}`)
    }

    expect(t.opened()[0]).toEqual(first)
    for (const call of [t.calls.find, t.calls.markReady, t.calls.close]) {
      expect(call).not.toHaveBeenCalled()
    }
    expect(JSON.stringify(t.calls.open.mock.calls)).not.toContain("session-")
    for (const [request] of sdk.dispatched.mock.calls) {
      expect([...request.headers.keys()]).toEqual(["accept", "content-type"])
    }
  })

  it.each<[string, unknown]>([
    ["a comma", "synthetic,private"],
    ["nothing", ""],
    ["a space before it", " synthetic"],
    ["a line break", "synthetic\n"],
    ["a tab", "synthetic\tprivate"],
    ["a letter out of ASCII", "synthetic-é"],
    ["a control character", "synthetic\u007f"],
    ["another type", 7],
    ["no answer", undefined],
  ])("does not deliver a session ID with %s, and closes it", async (_case, id) => {
    const t = await watch()
    t.calls.open.mockResolvedValueOnce(id as string)

    expectClosed(await t.ask(), 503)

    expect(t.calls.close.mock.calls).toEqual([[id, BINDING]])
    expectOpened(await t.ask())
  })

  it.each(["!", "~", "!+-~", "x".repeat(200)])("delivers the visible ASCII ID %s", async (id) => {
    const t = await watch()
    t.calls.open.mockResolvedValueOnce(id)

    expectOpened(await t.ask(), id)
    expect(t.calls.close).not.toHaveBeenCalled()
  })

  // The life of the authorization, where both clocks go, and what is answered then.
  const LOOKS = [
    [2 * TTL, TTL - 1, 1_749, 200],
    [2 * TTL, TTL, 1_749, 503],
    [2 * TTL, 2 * TTL, 1_749, 401],
    [2 * TTL, 2 * TTL, 1_750, 503],
    [2 * TTL, 0, 1_750, 503],
    [20_000, 19_999, 1_749, 200],
    [20_000, 20_000, 1_749, 401],
    [20_000, 20_000, 1_750, 503],
  ] as const
  it.each(["the SDK starts", "the SDK ends", "the store opens", "the store opened", "the write"])(
    "looks at the deadline, the authorization and the session again around %s",
    async (stage) => {
      for (const [authorizedMs, wallMs, elapsed, status] of LOOKS) {
        const t = await watch({
          authorizedMs,
          ...(stage === "the write" && { preparing: (moveTo: MoveTo) => moveTo(wallMs, elapsed) }),
        })
        const sdk = watchSdk()
        const lose = () => t.moveTo(wallMs, elapsed)
        if (stage === "the SDK starts") {
          sdk.connect.mockImplementationOnce(async function (this: McpServer, transport) {
            await sdk.real.connect.call(this, transport)
            lose()
          })
        }
        if (stage === "the SDK ends") {
          sdk.close.mockImplementationOnce(async function (this: McpServer) {
            await sdk.real.close.call(this)
            lose()
          })
        }
        if (stage === "the store opens") {
          t.calls.open.mockImplementationOnce(async (...call) => {
            lose()
            return t.realOpen(...call)
          })
        }
        if (stage === "the store opened") {
          t.calls.open.mockImplementationOnce(async (...call) => {
            const id = await t.realOpen(...call)
            lose()
            return id
          })
        }

        const response = await t.ask()
        await settle()

        if (status === 200) expectOpened(response)
        else expectClosed(response, status)
        const asked = status === 200 || !stage.startsWith("the SDK")
        expect(t.calls.open).toHaveBeenCalledTimes(asked ? 1 : 0)
        // Whatever was opened and not delivered is closed again, once.
        expect(t.opened()).toHaveLength(status === 200 ? 1 : 0)
        expect(t.calls.close.mock.calls.length).toBeLessThanOrEqual(status === 200 ? 0 : 1)
        expect(sdk.close).toHaveBeenCalledTimes(1)
        expect(t.clock.scheduled.size).toBe(0)
        sdk.restore()
      }
    }
  )

  it.each(["alarm", "client"] as const)(
    "keeps both places until the SDK has closed after the %s, and then asks no store",
    async (cause) => {
      const t = await watch()
      const sdk = watchSdk()
      const handlers: AbortSignal[] = []
      const answer = Promise.withResolvers<void>()
      const closed = Promise.withResolvers<void>()
      for (let count = 0; count < 2; count += 1) {
        sdk.connect.mockImplementationOnce(async function (this: McpServer, transport) {
          this.server.removeRequestHandler("initialize")
          this.server.setRequestHandler("initialize", async (_request, { mcpReq }) => {
            handlers.push(mcpReq.signal)
            await answer.promise
            throw new Error("synthetic-private")
          })
          await sdk.real.connect.call(this, transport)
        })
        sdk.close.mockImplementationOnce(async function (this: McpServer) {
          await sdk.real.close.call(this)
          await closed.promise
        })
      }
      try {
        const hung = [t.outcome(), t.outcome()]
        await vi.waitFor(() => expect(handlers).toHaveLength(2))
        expectClosed(await t.ask(), 503)

        t.interrupt(cause)
        for (const result of await Promise.all(hung)) expectInterrupted(result, cause)
        await settle()
        expect(handlers.map(({ aborted }) => aborted)).toEqual([true, true])
        expectClosed(await t.ask(), 503)
        expect(sdk.connect).toHaveBeenCalledTimes(2)

        closed.resolve()
        await settle()
        expect(t.calls.open).not.toHaveBeenCalled()
        expectOpened(await t.ask())
        expect(t.clock.scheduled.size).toBe(0)
      } finally {
        closed.resolve()
        answer.resolve()
        await settle()
      }
    }
  )

  it.each(["alarm", "client"] as const)(
    "keeps both places through a late store and its compensation after the %s",
    async (cause) => {
      const t = await watch()
      const sdk = watchSdk()
      const late = [Promise.withResolvers<string | null>(), Promise.withResolvers<string | null>()]
      const closed = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()]
      for (const { promise } of late) t.calls.open.mockReturnValueOnce(promise)
      for (const { promise } of closed) t.calls.close.mockReturnValueOnce(promise)
      // The third one reaches neither the SDK nor the store.
      const expectNoThird = async () => {
        expectClosed(await t.ask(), 503)
        expect(sdk.connect).toHaveBeenCalledTimes(2)
        expect(t.calls.open).toHaveBeenCalledTimes(2)
      }
      try {
        const hung = [t.outcome(), t.outcome()]
        await vi.waitFor(() => expect(t.calls.open).toHaveBeenCalledTimes(2))
        await expectNoThird()

        t.interrupt(cause)
        for (const result of await Promise.all(hung)) expectInterrupted(result, cause)
        await expectNoThird()

        late[0]!.resolve("synthetic-late-1")
        late[1]!.resolve("synthetic-late-2")
        await settle()
        expect(t.calls.close.mock.calls).toEqual([
          ["synthetic-late-1", BINDING],
          ["synthetic-late-2", BINDING],
        ])
        await expectNoThird()

        closed[0]!.resolve(true)
        await settle()
        expectOpened(await t.ask())
        closed[1]!.reject(new Error("synthetic-private"))
        await settle()
        const both = await Promise.all([t.ask(), t.ask()])
        expect(both.map(({ statusCode }) => statusCode)).toEqual([200, 200])
        expect(t.calls.close).toHaveBeenCalledTimes(2)
        expect(t.clock.scheduled.size).toBe(0)
      } finally {
        for (const { resolve } of late) resolve(null)
        for (const { resolve } of closed) resolve(false)
        await settle()
      }
    }
  )

  it("answers a bare 503, and frees the place, when the SDK or the store fails", async () => {
    const entries: string[] = []
    const logger = pino({ level: "trace" }, { write: (line: string) => entries.push(line) })
    const t = await watch({ logger })
    const sdk = watchSdk()
    const failure = () => Promise.reject(new Error("synthetic-private"))

    for (let count = 0; count < 3; count += 1) {
      sdk.dispatched.mockImplementationOnce(failure)
      expectClosed(await t.ask(), 503)
    }
    expect(t.calls.open).not.toHaveBeenCalled()
    for (let count = 0; count < 3; count += 1) {
      t.calls.open.mockImplementationOnce(failure)
      expectClosed(await t.ask(), 503)
    }
    // A full store.
    t.calls.open.mockResolvedValueOnce(null)
    expectClosed(await t.ask(), 503)

    expectOpened(await t.ask())
    expect(t.calls.close).not.toHaveBeenCalled()
    expect(entries).toEqual([])
  })

  it("keeps a delivered session when the client leaves and the deadline passes", async () => {
    const t = await watch()
    expectOpened(await t.ask())

    t.interrupt("client")
    t.interrupt("alarm")
    await settle()

    expect(t.calls.close).not.toHaveBeenCalled()
    expect(t.opened()).toHaveLength(1)
  })
})

describe("MCP session opening in an HTTP/1 pipeline (C04)", () => {
  type Mode = "simple arrivals" | "composed host"
  const MODES: Mode[] = ["simple arrivals", "composed host"]
  const BINDING: SessionBinding = { resource: RESOURCE, ...holder("a") }
  const CHALLENGE = `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`
  const WALL_START = Date.UTC(2026, 0, 1)
  const TTL = LIMITS.sessionTtlMs
  const FIRST = "GET /first HTTP/1.1\r\nHost: portfolio.invalid\r\n\r\n"
  const PAYLOAD = JSON.stringify(initialize())
  const INITIALIZE = [
    "POST /mcp/portfolio HTTP/1.1",
    "Host: portfolio.invalid",
    "Authorization: Bearer synthetic-token-a",
    "Accept: application/json, text/event-stream",
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(PAYLOAD)}`,
    "",
    PAYLOAD,
  ].join("\r\n")

  // Time for whatever could still happen, without moving a clock.
  const quiet = async () => {
    for (let turn = 0; turn < 12; turn += 1) await settle()
  }

  // `GET /first` answers only after `release`, and whatever follows it on its connection waits.
  const startPipeline = async (
    mode: Mode,
    authorizedMs = 2 * TTL,
    limits = LIMITS,
    prepare?: (app: FastifyInstance) => void
  ) => {
    const clock = createClock()
    const sessions = createSessions(8)
    const completions: (number | null)[] = []
    const host =
      mode === "composed host"
        ? createMcpHttp1Host(clock.timer, (status) => completions.push(status))
        : undefined
    // The host can also give up on one request by itself, without touching its connection.
    const cancellations = new Map<IncomingMessage, AbortController>()
    const cancellationOf = (input: IncomingMessage) => {
      const known = cancellations.get(input) ?? new AbortController()
      cancellations.set(input, known)
      return known
    }
    const cancel = (output: ServerResponse) => cancellationOf(output.req).abort()
    const marking = host?.arrivals ?? createArrivals(clock.timer)
    const arrivals: Arrivals = {
      ...marking,
      parserAbort: (request) => {
        const own = cancellationOf(request.raw).signal
        const parser = marking.parserAbort?.(request)
        return parser ? AbortSignal.any([own, parser]) : own
      },
    }
    const app = Fastify()
    onTestFinished(() => app.close())
    if (host) app.server.prependListener("request", host.track)
    prepare?.(app)
    const gate = Promise.withResolvers<void>()
    const outputs: ServerResponse[] = []
    const observed: number[] = []
    const replies: FastifyReply[] = []
    // `preparing` runs once for each answer, when its headers are being prepared. With `watching`,
    // the host reads the signal of the request, and Fastify stops listening when it is taken over.
    // `entering` runs when a request comes in, whose hook then waits for `holding`, and `authorizing`
    // when the route asks for its authorization.
    const meanwhile: {
      entering: (request: FastifyRequest, reply: FastifyReply) => void
      holding?: Promise<void>
      authorizing: () => void
      preparing: () => void
      watching: boolean
    } = { entering: () => {}, authorizing: () => {}, preparing: () => {}, watching: false }
    // What listened to each response by then. The answer adds its own, and has to take them back. An
    // answer that was never prepared added none.
    const known = new Map<ServerResponse, unknown[]>()
    const listenersOf = (output: ServerResponse): unknown[] =>
      ["finish", "close"].flatMap((event) => output.listeners(event))
    const leftovers = (output: ServerResponse) => {
      const before = known.get(output)
      return before ? listenersOf(output).filter((listener) => !before.includes(listener)) : []
    }
    app.addHook("onRequest", arrivals.mark)
    app.addHook("onRequest", async (request, reply) => {
      if (request.routeOptions.url !== "/mcp/portfolio") return
      outputs.push(reply.raw)
      replies.push(reply)
      reply.raw.setHeader("x-host", "synthetic")
      reply.raw.statusMessage = "synthetic reason"
      if (meanwhile.watching) expect(request.signal.aborted).toBe(false)
      meanwhile.entering(request, reply)
      const names = reply.raw.getHeaderNames.bind(reply.raw)
      vi.spyOn(reply.raw, "getHeaderNames").mockImplementationOnce(() => {
        const prepared = names()
        known.set(reply.raw, listenersOf(reply.raw))
        meanwhile.preparing()
        return prepared
      })
      if (meanwhile.holding) await meanwhile.holding
    })
    app.addHook("onResponse", async (_request, reply) => {
      observed.push(reply.statusCode)
    })
    app.get("/first", async () => {
      await gate.promise
      return "first"
    })
    const realOpen = sessions.store.open
    const realClose = sessions.store.close
    const realMarkReady = sessions.store.markReady
    const open = vi.spyOn(sessions.store, "open")
    const find = vi.spyOn(sessions.store, "find")
    const markReady = vi.spyOn(sessions.store, "markReady")
    const close = vi.spyOn(sessions.store, "close")
    const authorize = vi.fn<AuthorizationResolver>(async () => {
      meanwhile.authorizing()
      return {
        kind: "authorized",
        ...holder("a"),
        expiresAt: new Date(WALL_START + authorizedMs),
      }
    })
    await registerMcpTransport(app, {
      origin: ORIGIN,
      clients: [],
      serverInfo: SERVER_INFO,
      authorize,
      sessions: sessions.store,
      limits,
      arrivals,
      clock: { now: () => sessions.control.now },
    })
    await app.ready()

    // The parser and the pipeline of Node over a stream in memory: nothing listens anywhere.
    const connect = (options?: { highWaterMark: number }) => {
      const [client, connection] = duplexPair(options)
      onTestFinished(() => {
        client.destroy()
        connection.destroy()
      })
      let wire = ""
      client.setEncoding("latin1")
      client.on("data", (part: string) => {
        wire += part
      })
      for (const side of [client, connection]) side.on("error", () => {})
      app.server.emit("connection", connection)
      const answers = () =>
        wire
          .split(/(?=HTTP\/1\.1 \d{3} )/)
          .filter((answer) => answer !== "")
          .map((answer) => {
            const [head = "", body = ""] = answer.split("\r\n\r\n")
            const headers = new Headers(
              head
                .split("\r\n")
                .slice(1)
                .map((line): [string, string] => {
                  const colon = line.indexOf(":")
                  return [line.slice(0, colon), line.slice(colon + 1).trim()]
                })
            )
            const reason = head.split("\r\n")[0]!.slice(13)
            return { status: Number(head.slice(9, 12)), reason, headers, body }
          })
      return { client, connection, answers }
    }
    // Everything else is settled by then: only the turn is missing.
    const waitForQueue = (count = 1) =>
      vi.waitFor(() => {
        expect(outputs).toHaveLength(count)
        for (const output of outputs) expect(output.listenerCount("socket")).toBe(1)
      })
    const moveTo = (wallMs: number, elapsed: number) => {
      clock.pass(elapsed)
      sessions.control.now = new Date(WALL_START + wallMs)
    }
    const ask = () => post(app, initialize(), bearer("a"))

    // A response put together by hand, which no server of Node looks after. Its connection can change.
    const createSink = () => {
      const written: string[] = []
      const sink = new Writable({
        write(chunk: Buffer, _encoding, done) {
          written.push(chunk.toString("latin1"))
          done()
        },
      })
      onTestFinished(() => void sink.destroy())
      return { sink, socket: sink as unknown as Socket, wire: () => written.join("") }
    }
    const sendByHand = (assigned: boolean, payload = PAYLOAD, more: Record<string, string> = {}) => {
      const own = createSink()
      const input = new IncomingMessage(own.socket)
      const headers = {
        ...bearer("a"),
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...more,
      }
      Object.assign(input, { method: "POST", url: "/mcp/portfolio", headers, complete: true })
      input.httpVersion = "1.1"
      input.rawHeaders = Object.entries(headers).flat()
      const output = new ServerResponse(input)
      const listeners = own.sink.listenerCount("close")
      if (assigned) output.assignSocket(own.socket)
      host?.track(input)
      app.routing(input, output)
      input.push(payload)
      input.push(null)
      return { ...own, output, listeners }
    }

    // Each runs `lose` once, on the next read of that clock.
    const onMonotonicClock = (lose: () => void) => {
      const now = clock.timer.now()
      vi.spyOn(clock.timer, "now").mockImplementationOnce(() => {
        lose()
        return now
      })
    }
    const onWallClock = (lose: () => void) => {
      const { now } = sessions.control
      Object.defineProperty(sessions.control, "now", {
        configurable: true,
        get: () => {
          Object.defineProperty(sessions.control, "now", { value: now, writable: true })
          lose()
          return now
        },
      })
    }
    // Right after the response got its turn, when only the store is missing.
    const loseInTurn = (output: ServerResponse, stage: TurnStage, lose: () => void) => {
      output.once("socket", () => {
        if (stage === "another listener") lose()
        else if (stage === "the wall clock") onWallClock(lose)
        else onMonotonicClock(lose)
      })
    }
    // Runs `lose` once at that point of the delivery, and the delivery goes on at once: no event of
    // the loss can arrive first.
    const loseAt = (stage: Stage, lose: () => void) => {
      if (stage === "the end of the store") {
        open.mockImplementationOnce(async (...call) => {
          const id = await realOpen(...call)
          lose()
          return id
        })
        return
      }
      meanwhile.watching = stage === "the takeover"
      meanwhile.preparing = () => {
        meanwhile.preparing = () => {}
        if (stage === "the preparation") return lose()
        if (stage === "the monotonic clock") return onMonotonicClock(lose)
        if (stage === "the wall clock") return onWallClock(lose)
        const output = outputs.at(-1)!
        if (stage === "the takeover") {
          const hear = (name: string | symbol) => {
            if (name !== "close") return
            output.req.off("removeListener", hear)
            lose()
          }
          output.req.on("removeListener", hear)
          return
        }
        // Node tells of a listener before it adds it.
        const event = stage === "the finish listener" ? "finish" : "close"
        const hear = (name: string | symbol) => {
          if (name !== event) return
          output.off("newListener", hear)
          lose()
        }
        output.on("newListener", hear)
      }
    }
    const { opened } = sessions
    return {
      ...{ app, clock, gate, outputs, observed, completions, opened, open, close, realOpen, realClose },
      ...{ connect, waitForQueue, moveTo, ask, createSink, sendByHand, meanwhile },
      ...{ loseAt, loseInTurn, leftovers, host, replies, cancel, onWallClock, onMonotonicClock },
      ...{ authorize, find, markReady, realMarkReady },
    }
  }
  const STAGES = [
    "the end of the store",
    "the preparation",
    "the finish listener",
    "the close listener",
    "the wall clock",
    "the monotonic clock",
    "the takeover",
  ] as const
  type Stage = (typeof STAGES)[number]
  const TURN_STAGES = ["another listener", "the wall clock", "the monotonic clock"] as const
  type TurnStage = (typeof TURN_STAGES)[number]
  const ONE_OPENING = { ...LIMITS, maxPendingOpenings: 1 }
  type Answer = { status: number; reason: string; headers: Headers; body: string }

  const expectDelivered = (answer: Answer | undefined, sessionId = "session-1") => {
    expect(answer?.status).toBe(200)
    expect(answer?.reason).toBe("OK")
    expect(answer?.headers.get("mcp-session-id")).toBe(sessionId)
    expect(answer?.headers.get("cache-control")).toBe("no-store")
    expect(answer?.headers.get("x-host")).toBeNull()
    expect(JSON.parse(answer?.body ?? "")).toMatchObject({ id: 1, result: { serverInfo: SERVER_INFO } })
  }
  const expectRefused = (answer: Answer | undefined, status: number) => {
    expect(answer?.status).toBe(status)
    expect(answer?.reason).toBe(STATUS_CODES[status])
    expect(answer?.body).toBe("")
    expect(answer?.headers.get("cache-control")).toBe("no-store")
    expect(answer?.headers.get("content-length")).toBe("0")
    expect(answer?.headers.get("mcp-session-id")).toBeNull()
    expect(answer?.headers.get("x-host")).toBeNull()
    expect(answer?.headers.get("www-authenticate")).toBe(status === 401 ? CHALLENGE : null)
  }

  it.each(MODES)("opens only when the response has its turn, with %s", async (mode) => {
    const t = await startPipeline(mode)
    const sdk = watchSdk()
    const { client, connection, answers } = t.connect()
    const listeners = connection.listenerCount("close")

    client.write(FIRST + INITIALIZE)
    await t.waitForQueue()
    await quiet()
    expect(sdk.close).toHaveBeenCalledTimes(1)
    expect(t.open).not.toHaveBeenCalled()
    expect(answers()).toEqual([])

    t.gate.resolve()
    await vi.waitFor(() => expect(t.observed).toEqual([200, 200]))
    await quiet()

    expect(answers()).toHaveLength(2)
    expect(answers()[0]?.body).toBe("first")
    expectDelivered(answers()[1])
    expect(t.open).toHaveBeenCalledTimes(1)
    expect(t.close).not.toHaveBeenCalled()
    expect(t.outputs[0]?.listenerCount("socket")).toBe(0)
    expect(connection.listenerCount("close")).toBe(listeners)
    expect(t.clock.scheduled.size).toBe(0)

    // Delivered: what happens to the connection later does not take it back.
    connection.destroy()
    await quiet()
    expect(t.close).not.toHaveBeenCalled()
    expect(t.opened()).toHaveLength(1)
  })

  it.each(MODES)("does not wait on a connection with nothing before it, with %s", async (mode) => {
    const t = await startPipeline(mode)
    const { client, answers } = t.connect()

    client.write(INITIALIZE)
    await vi.waitFor(() => expect(answers()).toHaveLength(1))
    client.write(INITIALIZE)
    await vi.waitFor(() => expect(answers()).toHaveLength(2))

    expectDelivered(answers()[0])
    expectDelivered(answers()[1], "session-2")
    expect(t.clock.scheduled.size).toBe(0)
  })

  // The life of the authorization, where both clocks went in the queue, and the answer. No alarm ran.
  const LOOKS = [
    [2 * TTL, TTL - 1, 1_749, 200],
    [2 * TTL, TTL, 1_749, 503],
    [2 * TTL, 2 * TTL, 1_749, 401],
    [2 * TTL, 2 * TTL, 1_750, 503],
    [20_000, 19_999, 1_749, 200],
    [20_000, 20_000, 1_749, 401],
    [20_000, 20_000, 1_750, 503],
  ] as const
  it.each(MODES)("looks again in its turn, before the store is asked, with %s", async (mode) => {
    for (const [authorizedMs, wallMs, elapsed, status] of LOOKS) {
      const t = await startPipeline(mode, authorizedMs)
      const { client, answers } = t.connect()
      client.write(FIRST + INITIALIZE)
      await t.waitForQueue()

      t.moveTo(wallMs, elapsed)
      t.gate.resolve()
      await vi.waitFor(() => expect(t.observed).toEqual([200, status]))
      await quiet()

      if (status === 200) expectDelivered(answers()[1])
      else expectRefused(answers()[1], status)
      expect(t.open).toHaveBeenCalledTimes(status === 200 ? 1 : 0)
      expect(t.close).not.toHaveBeenCalled()
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  it.each(MODES)("looks again at the write in its turn, and closes what it opened, with %s", async (mode) => {
    for (const [authorizedMs, wallMs, elapsed, status] of LOOKS) {
      const t = await startPipeline(mode, authorizedMs)
      const { client, answers } = t.connect()
      client.write(FIRST + INITIALIZE)
      await t.waitForQueue()
      t.meanwhile.preparing = () => t.moveTo(wallMs, elapsed)

      t.gate.resolve()
      await vi.waitFor(() => expect(t.observed).toEqual([200, status]))
      await quiet()

      if (status === 200) expectDelivered(answers()[1])
      else expectRefused(answers()[1], status)
      expect(t.open).toHaveBeenCalledTimes(1)
      expect(t.close.mock.calls).toEqual(status === 200 ? [] : [["session-1", BINDING]])
      expect(t.opened()).toHaveLength(status === 200 ? 1 : 0)
    }
  })

  it.each(MODES)("queues the 503 of the alarm in order and opens nothing, with %s", async (mode) => {
    const t = await startPipeline(mode)
    const { client, answers } = t.connect()
    client.write(FIRST + INITIALIZE)
    await t.waitForQueue()

    t.clock.advance(1_750)
    await quiet()
    expect(answers()).toEqual([])
    expect(t.outputs[0]?.listenerCount("socket")).toBe(0)
    expect(t.clock.scheduled.size).toBe(0)
    // The place is free, although the answer still waits.
    const others = await Promise.all([t.ask(), t.ask()])
    expect(others.map(({ statusCode }) => statusCode)).toEqual([200, 200])

    t.gate.resolve()
    await vi.waitFor(() => expect(answers()).toHaveLength(2))
    expect(answers()[0]?.status).toBe(200)
    expectRefused(answers()[1], 503)
    expect(t.open).toHaveBeenCalledTimes(2)
    expect(t.close).not.toHaveBeenCalled()
  })

  it.each(
    MODES.flatMap((mode) =>
      (["the connection closes", "the parser fails"] as const).map((cause) => [cause, mode] as const)
    )
  )("opens nothing when %s in the queue, with %s", async (cause, mode) => {
    const t = await startPipeline(mode)
    const { client, connection, answers } = t.connect()
    client.write(FIRST + INITIALIZE)
    await t.waitForQueue()

    if (cause === "the connection closes") connection.destroy()
    else client.write("?\r\n\r\n")
    await vi.waitFor(() => expect(t.outputs[0]?.destroyed).toBe(true))
    await quiet()
    const others = await Promise.all([t.ask(), t.ask()])
    expect(others.map(({ statusCode }) => statusCode)).toEqual([200, 200])
    t.gate.resolve()
    await quiet()

    expect(connection.destroyed).toBe(true)
    expect(answers().some(({ headers }) => headers.has("mcp-session-id"))).toBe(false)
    expect(t.open).toHaveBeenCalledTimes(2)
    expect(t.close).not.toHaveBeenCalled()
    expect(t.clock.scheduled.size).toBe(0)
  })

  // Node only destroys the waiting responses of its own server. These are put together by hand.
  it.each(
    MODES.flatMap((mode) =>
      (["gets its turn", "loses its connection"] as const).map((ending) => [ending, mode] as const)
    )
  )("hears by itself that a response %s, with %s", async (ending, mode) => {
    const t = await startPipeline(mode)
    const { sink, socket, wire, output, listeners } = t.sendByHand(false)
    await t.waitForQueue()
    expect(t.open).not.toHaveBeenCalled()

    if (ending === "gets its turn") {
      output.assignSocket(socket)
      await vi.waitFor(() => expect(t.observed).toEqual([200]))
      output.detachSocket(socket)
      expect(wire()).toMatch(/\r\nmcp-session-id: session-1\r\n/i)
      expect(t.opened()).toHaveLength(1)
    } else {
      sink.destroy()
      await quiet()
      expect(output.destroyed).toBe(true)
      expect(output.headersSent).toBe(false)
      expect(t.open).not.toHaveBeenCalled()
      const others = await Promise.all([t.ask(), t.ask()])
      expect(others.map(({ statusCode }) => statusCode)).toEqual([200, 200])
    }
    await quiet()
    expect(t.close).not.toHaveBeenCalled()
    expect(sink.listenerCount("close")).toBe(listeners)
    expect(t.clock.scheduled.size).toBe(0)
  })

  it.each(MODES)("negotiates no third time while two wait for their turn, with %s", async (mode) => {
    const t = await startPipeline(mode)
    const sdk = watchSdk()
    const first = t.connect()
    const second = t.connect()
    first.client.write(FIRST + INITIALIZE)
    second.client.write(FIRST + INITIALIZE)
    await t.waitForQueue(2)

    expect((await t.ask()).statusCode).toBe(503)
    expect(sdk.connect).toHaveBeenCalledTimes(2)
    expect(t.open).not.toHaveBeenCalled()

    first.connection.destroy()
    await quiet()
    expectOpened(await t.ask())
    t.gate.resolve()
    await vi.waitFor(() => expect(second.answers()).toHaveLength(2))
    expectDelivered(second.answers()[1], "session-2")
    const others = await Promise.all([t.ask(), t.ask()])
    expect(others.map(({ statusCode }) => statusCode)).toEqual([200, 200])
  })

  it.each(MODES)("closes once what opens after the connection closed, with %s", async (mode) => {
    const t = await startPipeline(mode)
    const late = Promise.withResolvers<string | null>()
    const closed = Promise.withResolvers<boolean>()
    const other = Promise.withResolvers<string | null>()
    t.open.mockReturnValueOnce(late.promise).mockReturnValueOnce(other.promise)
    t.close.mockReturnValueOnce(closed.promise)
    const { client, connection, answers } = t.connect()
    try {
      client.write(FIRST + INITIALIZE)
      await t.waitForQueue()
      t.gate.resolve()
      await vi.waitFor(() => expect(t.open).toHaveBeenCalledTimes(1))
      const second = t.ask().then((response) => response)
      await vi.waitFor(() => expect(t.open).toHaveBeenCalledTimes(2))

      connection.destroy()
      await quiet()
      expect((await t.ask()).statusCode).toBe(503)
      late.resolve("synthetic-late")
      await quiet()
      expect(t.close.mock.calls).toEqual([["synthetic-late", BINDING]])
      expect((await t.ask()).statusCode).toBe(503)
      expect(t.open).toHaveBeenCalledTimes(2)

      closed.resolve(true)
      await quiet()
      expectOpened(await t.ask())
      other.resolve("synthetic-other")
      expectOpened(await second, "synthetic-other")
      expect(t.close).toHaveBeenCalledTimes(1)
      expect(answers()).toHaveLength(1)
      expect(t.clock.scheduled.size).toBe(0)
    } finally {
      late.resolve(null)
      other.resolve(null)
      closed.resolve(false)
      await settle()
    }
  })

  it("does not take a queued answer for a delivery when the turn is lost", async () => {
    const t = await startPipeline("simple arrivals")
    const { client, connection, answers } = t.connect()
    t.open.mockImplementationOnce(async (...call) => {
      const id = await t.realOpen(...call)
      t.outputs[0]!.detachSocket(connection as unknown as Socket)
      return id
    })

    client.write(INITIALIZE)
    await vi.waitFor(() => expect(t.close.mock.calls).toEqual([["session-1", BINDING]]))
    await quiet()
    expect(t.opened()).toEqual([])
    expect(answers()).toEqual([])

    // Another answer can still be queued, and goes out when there is a turn again.
    t.outputs[0]!.assignSocket(connection as unknown as Socket)
    await vi.waitFor(() => expect(answers()).toHaveLength(1))
    expectRefused(answers()[0], 503)
  })

  // What the host had to say itself, as when the parser fails after the whole message.
  const HOST_ANSWER = "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n"

  it.each(
    MODES.flatMap((mode) => (["destroyed", "ended"] as const).map((kind) => [kind, mode] as const))
  )("delivers no ID to a connection %s before its response hears of it, with %s", async (kind, mode) => {
    for (const stage of STAGES) {
      const t = await startPipeline(mode, undefined, ONE_OPENING)
      const { client, connection, answers } = t.connect()
      const compensated = Promise.withResolvers<void>()
      t.close.mockImplementationOnce(async (...call) => {
        await compensated.promise
        return t.realClose(...call)
      })
      t.loseAt(stage, () => {
        if (kind === "destroyed") connection.destroy()
        else connection.end(HOST_ANSWER)
      })
      try {
        client.write(INITIALIZE)
        await vi.waitFor(() => expect(t.outputs[0]?.destroyed).toBe(true))
        await quiet()

        // Nobody is told of a status, except by what the host wrote.
        expect(t.outputs[0]?.writableEnded).toBe(false)
        expect(t.leftovers(t.outputs[0]!)).toEqual([])
        expect(t.observed).toEqual([])
        expect(t.completions).toEqual(mode === "composed host" ? [null] : [])
        expect(answers().map(({ status }) => status)).toEqual(kind === "ended" ? [400] : [])
        expect(connection.destroyed).toBe(true)
        expect(t.close.mock.calls).toEqual([["session-1", BINDING]])
        expect((await t.ask()).statusCode).toBe(503)
        expect(t.open).toHaveBeenCalledTimes(1)
      } finally {
        compensated.resolve()
      }
      await quiet()
      expect(t.opened()).toEqual([])
      expectOpened(await t.ask(), "session-2")
      expect(t.close).toHaveBeenCalledTimes(1)
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  it.each(
    MODES.flatMap((mode) => (["loses", "changes"] as const).map((kind) => [kind, mode] as const))
  )("delivers no ID when the response %s its connection on the way, with %s", async (kind, mode) => {
    for (const stage of STAGES) {
      const t = await startPipeline(mode, undefined, ONE_OPENING)
      const second = t.createSink()
      let lose = () => {}
      t.loseAt(stage, () => lose())
      const { socket, wire, output } = t.sendByHand(true)
      lose = () => {
        output.detachSocket(socket)
        if (kind === "changes") output.assignSocket(second.socket)
      }
      await vi.waitFor(() => expect(output.writableEnded).toBe(true))
      await quiet()

      expect(t.close.mock.calls).toEqual([["session-1", BINDING]])
      expect(t.opened()).toEqual([])
      expect(t.observed).toEqual(kind === "changes" ? [503] : [])
      // The answer without the ID goes out wherever the response has its turn.
      if (kind === "loses") output.assignSocket(second.socket)
      await vi.waitFor(() => expect(t.observed).toEqual([503]))
      expect(wire()).toBe("")
      expect(second.wire()).toMatch(/^HTTP\/1\.1 503 /)
      expect(second.wire()).toMatch(/\r\ncontent-length: 0\r\n/i)
      expect(second.wire()).not.toMatch(/mcp-session-id|www-authenticate/i)
      expect(t.completions).toEqual(mode === "composed host" ? [503] : [])
      expect(t.leftovers(output)).toEqual([])
      expect(t.clock.scheduled.size).toBe(0)
      expectOpened(await t.ask(), "session-2")
    }
  })

  it.each(
    MODES.flatMap((mode) => (["loses", "changes"] as const).map((kind) => [kind, mode] as const))
  )("asks no store when the response %s its connection in its turn, with %s", async (kind, mode) => {
    for (const stage of TURN_STAGES) {
      const t = await startPipeline(mode, undefined, ONE_OPENING)
      const second = t.createSink()
      const { socket, wire, output } = t.sendByHand(false)
      await t.waitForQueue()
      t.loseInTurn(output, stage, () => {
        output.detachSocket(socket)
        if (kind === "changes") output.assignSocket(second.socket)
      })

      output.assignSocket(socket)
      await vi.waitFor(() => expect(output.writableEnded).toBe(true))
      await quiet()
      expect(t.open).not.toHaveBeenCalled()
      expect(t.close).not.toHaveBeenCalled()
      if (kind === "loses") output.assignSocket(second.socket)
      await vi.waitFor(() => expect(t.observed).toEqual([503]))

      expect(wire()).toBe("")
      expect(second.wire()).toMatch(/^HTTP\/1\.1 503 /)
      expect(second.wire()).not.toMatch(/mcp-session-id|www-authenticate/i)
      expect(t.clock.scheduled.size).toBe(0)
      expectOpened(await t.ask())
    }
  })

  // The host answers by itself: it starts the response, or only takes it over in Fastify, and ends it
  // later. Its headers say so, along with the one that it had set before.
  const TAKEOVERS = ["starts the answer", "takes the answer over"] as const
  const takeOver = (reply: FastifyReply, how: (typeof TAKEOVERS)[number]) => {
    if (how === "takes the answer over") return void reply.hijack()
    reply.raw.writeHead(418, { "content-length": "4" })
    reply.raw.flushHeaders()
  }
  const finishHost = ({ raw }: FastifyReply) => {
    if (!raw.headersSent) raw.writeHead(418, { "content-length": "4" })
    raw.end("host")
  }
  const expectHost = (answer: Answer | undefined) => {
    expect([answer?.status, answer?.body]).toEqual([418, "host"])
    expect(answer?.reason).toBe("synthetic reason")
    expect(answer?.headers.get("x-host")).toBe("synthetic")
    expect(answer?.headers.get("mcp-session-id")).toBeNull()
  }
  const BY_TAKEOVER = MODES.flatMap((mode) => TAKEOVERS.map((how) => [how, mode] as const))

  it.each(BY_TAKEOVER)("asks no store once the host %s in its turn, with %s", async (how, mode) => {
    // Giving up on the request also stops the opening, by itself: each has its own proof.
    const ways = TURN_STAGES.flatMap((stage) => [[stage, false] as const, [stage, true] as const])
    for (const [stage, givesUp] of ways) {
      const t = await startPipeline(mode, undefined, ONE_OPENING)
      const { client, answers } = t.connect()
      client.write(FIRST + INITIALIZE)
      await t.waitForQueue()
      const reply = t.replies[0]!
      // Neither giving up on the request nor the alarm cuts what the host started.
      t.loseInTurn(reply.raw, stage, () => {
        takeOver(reply, how)
        if (givesUp) t.cancel(reply.raw)
      })

      t.gate.resolve()
      await vi.waitFor(() => expect(reply.sent || reply.raw.headersSent).toBe(true))
      await quiet()
      expect(t.open).not.toHaveBeenCalled()
      t.clock.advance(1_750)
      await quiet()
      expect(reply.raw.destroyed).toBe(false)
      // What the host only started is still for Fastify to look after.
      expect(reply.sent).toBe(how === "takes the answer over")
      finishHost(reply)
      await vi.waitFor(() => expect(t.observed).toEqual([200, 418]))
      await quiet()

      expect(answers()).toHaveLength(2)
      expectHost(answers()[1])
      expect(t.close).not.toHaveBeenCalled()
      expectOpened(await t.ask())
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  it.each(BY_TAKEOVER)("delivers no ID once the host %s on the way, with %s", async (how, mode) => {
    for (const stage of STAGES) {
      // Taking over what was just taken over tells nobody: Fastify only has one mark for it.
      if (stage === "the takeover" && how === "takes the answer over") continue
      const t = await startPipeline(mode, undefined, ONE_OPENING)
      const { client, answers } = t.connect()
      t.loseAt(stage, () => takeOver(t.replies[0]!, how))

      client.write(INITIALIZE)
      await vi.waitFor(() => expect(t.close.mock.calls).toEqual([["session-1", BINDING]]))
      await quiet()
      t.clock.advance(1_750)
      await quiet()
      expect(t.replies[0]?.raw.destroyed).toBe(false)
      // In the last step the route already had it, and cannot give it back.
      const tooLate = stage === "the takeover"
      expect(t.replies[0]?.sent).toBe(tooLate || how === "takes the answer over")
      finishHost(t.replies[0]!)
      await vi.waitFor(() => expect(t.observed).toEqual([418]))
      await quiet()

      expect(answers()).toHaveLength(1)
      expectHost(answers()[0])
      expect(t.completions).toEqual(mode === "composed host" ? [418] : [])
      expect(t.opened()).toEqual([])
      expect(t.leftovers(t.outputs[0]!)).toEqual([])
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  // Giving up makes the route take the response over, which tells the host before the route lets go.
  it.each(
    MODES.flatMap((mode) =>
      (["before", "after"] as const).map((order) => [order, mode] as const)
    )
  )("keeps what the host starts as the route gives up, ended %s the store answers, with %s", async (order, mode) => {
    const t = await startPipeline(mode, undefined, ONE_OPENING)
    const { client, connection, answers } = t.connect()
    const stored = Promise.withResolvers<void>()
    t.open.mockImplementationOnce(async (...call) => {
      await stored.promise
      return t.realOpen(...call)
    })
    t.meanwhile.watching = true
    const endHost = async () => {
      finishHost(t.replies[0]!)
      await vi.waitFor(() => expect(t.observed).toContain(418))
    }
    const endStore = async () => {
      // The place is taken until the late session is closed again.
      expect((await t.ask()).statusCode).toBe(503)
      expect(t.open).toHaveBeenCalledTimes(1)
      stored.resolve()
      await vi.waitFor(() => expect(t.close.mock.calls).toEqual([["session-1", BINDING]]))
    }
    try {
      client.write(INITIALIZE)
      await vi.waitFor(() => expect(t.open).toHaveBeenCalledTimes(1))
      const { raw, request } = t.replies[0]!
      const started = vi.fn(() => takeOver(t.replies[0]!, "starts the answer"))
      const hear = (name: string | symbol) => {
        if (name !== "close") return
        request.raw.off("removeListener", hear)
        started()
      }
      request.raw.on("removeListener", hear)

      t.cancel(raw)
      await quiet()
      expect(started).toHaveBeenCalledTimes(1)
      expect(raw.headersSent).toBe(true)
      expect(raw.destroyed).toBe(false)
      expect(connection.destroyed).toBe(false)
      t.clock.advance(1_750)
      await quiet()
      expect(raw.destroyed).toBe(false)

      if (order === "before") {
        await endHost()
        await endStore()
      } else {
        await endStore()
        expect(raw.destroyed).toBe(false)
        await endHost()
      }
      await quiet()

      expect(answers()).toHaveLength(1)
      expectHost(answers()[0])
      // The host is observed once. The other request that was refused came by injection.
      expect(t.observed.filter((status) => status === 418)).toEqual([418])
      expect(t.completions).toEqual(mode === "composed host" ? [418] : [])
      expect(t.opened()).toEqual([])
      expect(t.close).toHaveBeenCalledTimes(1)
      expect(t.clock.scheduled.size).toBe(0)
      expectOpened(await t.ask(), "session-2")
    } finally {
      stored.resolve()
      await settle()
    }
  })

  it.each(BY_TAKEOVER)("refuses nothing once the host %s, with %s", async (how, mode) => {
    const request = "GET /mcp/portfolio HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer synthetic-token-a\r\n\r\n"
    for (const stage of STAGES.slice(1, -1)) {
      const t = await startPipeline(mode)
      const { client, answers } = t.connect()
      t.loseAt(stage, () => takeOver(t.replies[0]!, how))

      client.write(request)
      await vi.waitFor(() =>
        expect(t.replies[0]?.sent || t.replies[0]?.raw.headersSent).toBe(true)
      )
      await quiet()
      expect(t.replies[0]?.sent).toBe(how === "takes the answer over")
      finishHost(t.replies[0]!)
      await vi.waitFor(() => expect(t.observed).toEqual([418]))
      await quiet()

      expect(answers()).toHaveLength(1)
      expectHost(answers()[0])
      expect(t.leftovers(t.outputs[0]!)).toEqual([])
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  // The host starts the answer and sends its body later, with a timeout of its own that is longer than
  // the one of the route. Until it ends, Fastify keeps that timeout and the signal of the request.
  const HOST_MS = 2_000
  const STARTS = [
    "while its own hook waits",
    "before the route runs",
    "while the route asks for the authorization",
  ] as const
  const ENDINGS = ["ends it", "times out", "loses its client"] as const
  it.each(
    MODES.flatMap((mode) =>
      STARTS.flatMap((when) => ENDINGS.map((ending) => [when, ending, mode] as const))
    )
  )("leaves to the host the answer that it started %s, until it %s, with %s", async (when, ending, mode) => {
    for (const message of [INITIALIZE, REFUSED_GET]) {
      // What Fastify runs after the hooks of the entry: the route must not be called again.
      const beyond = vi.fn()
      const t = await startPipeline(mode, undefined, ONE_OPENING, (app) => {
        app.addHook("onRoute", (route) => {
          if (route.url === "/mcp/portfolio") route.handlerTimeout = HOST_MS
        })
        app.addHook("preParsing", async (_request, _reply, payload) => {
          beyond()
          return payload
        })
      })
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      const hook = Promise.withResolvers<void>()
      try {
        const start = () => takeOver(t.replies[0]!, "starts the answer")
        if (when === "while the route asks for the authorization") t.meanwhile.authorizing = start
        else t.meanwhile.entering = start
        if (when === "while its own hook waits") t.meanwhile.holding = hook.promise
        const { client, connection, answers } = t.connect()
        client.write(message)
        await quiet()
        const reply = t.replies[0]!
        const { raw, request } = reply
        const expectUntouched = () => {
          expect(raw.headersSent).toBe(true)
          expect(raw.destroyed).toBe(false)
          expect(reply.sent).toBe(false)
          expect(request.signal.aborted).toBe(false)
          expect(vi.getTimerCount()).toBe(1)
          expect(beyond).not.toHaveBeenCalled()
          expect(t.open).not.toHaveBeenCalled()
        }
        expectUntouched()

        // The alarm of the route, and then the route itself, if it had not run yet.
        t.clock.advance(1_750)
        await quiet()
        expectUntouched()
        hook.resolve()
        await quiet()
        expectUntouched()
        const asked = when === "while the route asks for the authorization" ? 1 : 0
        expect(t.authorize).toHaveBeenCalledTimes(asked)

        if (ending === "ends it") {
          vi.advanceTimersByTime(HOST_MS - 1)
          await quiet()
          expectUntouched()
          finishHost(reply)
          await quiet()
          expect(answers()).toHaveLength(1)
          expectHost(answers()[0])
          expect(t.observed).toEqual([418])
          expect(t.completions).toEqual(mode === "composed host" ? [418] : [])
        } else {
          if (ending === "times out") {
            vi.advanceTimersByTime(HOST_MS - 1)
            expectUntouched()
            vi.advanceTimersByTime(1)
            expect(request.signal.reason).toMatchObject({ code: "FST_ERR_HANDLER_TIMEOUT" })
          } else connection.destroy()
          await quiet()
          expect(request.signal.aborted).toBe(true)
          expect(raw.destroyed).toBe(true)
          expect(answers().map(({ status, body }) => [status, body])).toEqual([[418, ""]])
          expect(t.observed).toEqual([])
          expect(t.completions).toEqual(mode === "composed host" ? [null] : [])
        }

        // Nothing is left behind, and the route neither ran again nor has anything to undo.
        expect(vi.getTimerCount()).toBe(0)
        expect(t.clock.scheduled.size).toBe(0)
        expect(beyond).not.toHaveBeenCalled()
        expect(t.authorize).toHaveBeenCalledTimes(asked)
        expect(t.open).not.toHaveBeenCalled()
        expect(t.close).not.toHaveBeenCalled()
      } finally {
        hook.resolve()
        vi.useRealTimers()
      }
      t.meanwhile.entering = () => {}
      t.meanwhile.authorizing = () => {}
      expectOpened(await t.ask())
    }
  })

  it.each(
    MODES.flatMap((mode) =>
      (["the host gives up", "the alarm runs"] as const).map((cause) => [cause, mode] as const)
    )
  )("delivers no ID once %s, and compensates in its place, with %s", async (cause, mode) => {
    for (const stage of STAGES) {
      const t = await startPipeline(mode, undefined, ONE_OPENING)
      const { client, answers } = t.connect()
      const compensated = Promise.withResolvers<void>()
      t.close.mockImplementationOnce(async (...call) => {
        await compensated.promise
        return t.realClose(...call)
      })
      t.loseAt(stage, () => {
        if (cause === "the alarm runs") t.clock.advance(1_750)
        else t.cancel(t.outputs[0]!)
      })
      try {
        client.write(INITIALIZE)
        await vi.waitFor(() => expect(t.close.mock.calls).toEqual([["session-1", BINDING]]))
        await quiet()

        // Given up before its answer, the request just goes. Later, the answer says it with a 503.
        const silent = cause === "the host gives up" && stage === "the end of the store"
        expect(answers()).toHaveLength(silent ? 0 : 1)
        if (!silent) expectRefused(answers()[0], 503)
        expect(t.observed).toEqual(silent ? [] : [503])
        expect(t.outputs[0]?.writableEnded || t.outputs[0]?.destroyed).toBe(true)
        expect((await t.ask()).statusCode).toBe(503)
        expect(t.open).toHaveBeenCalledTimes(1)
      } finally {
        compensated.resolve()
      }
      await quiet()
      expect(t.opened()).toEqual([])
      expectOpened(await t.ask(), "session-2")
      expect(t.close).toHaveBeenCalledTimes(1)
      expect(t.leftovers(t.outputs[0]!)).toEqual([])
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  const REFUSED_GET =
    "GET /mcp/portfolio HTTP/1.1\r\nHost: portfolio.invalid\r\n" +
    "Authorization: Bearer synthetic-token-a\r\n\r\n"

  // These marks only use events of Node, and no method of the response. The route is the only one to
  // listen to `close` right after `finish`, when its answer is ready and only the last look is missing.
  const onAnswering = (output: ServerResponse, run: () => void) => {
    let previous: string | symbol | undefined
    const hear = (name: string | symbol) => {
      if (previous === "finish" && name === "close") {
        output.off("newListener", hear)
        run()
      }
      previous = name
    }
    output.on("newListener", hear)
  }
  // Fastify stops listening to a request whose signal was read when its response is taken over.
  const onTakeover = (request: FastifyRequest, output: ServerResponse, run: () => void) => {
    expect(request.signal.aborted).toBe(false)
    onAnswering(output, () => {
      const hear = (name: string | symbol) => {
        if (name !== "close") return
        request.raw.off("removeListener", hear)
        run()
      }
      request.raw.on("removeListener", hear)
    })
  }

  it.each(MODES)("looks at the time again once it took the response over, with %s", async (mode) => {
    for (const [authorizedMs, wallMs, elapsed, status] of LOOKS) {
      const t = await startPipeline(mode, authorizedMs, ONE_OPENING)
      const { client, answers } = t.connect()
      const compensated = Promise.withResolvers<void>()
      t.close.mockImplementationOnce(async (...call) => {
        await compensated.promise
        return t.realClose(...call)
      })
      // No alarm runs: only the time passed.
      t.meanwhile.entering = (request, { raw }) => {
        t.meanwhile.entering = () => {}
        onTakeover(request, raw, () => t.moveTo(wallMs, elapsed))
      }

      client.write(INITIALIZE)
      await vi.waitFor(() => expect(t.observed).toEqual([status]))
      await quiet()

      expect(answers()).toHaveLength(1)
      if (status === 200) expectDelivered(answers()[0])
      else {
        expectRefused(answers()[0], status)
        expect(t.close.mock.calls).toEqual([["session-1", BINDING]])
        // Another request, whose own authorization is valid: only the place is missing.
        t.moveTo(0, 0)
        expect((await t.ask()).statusCode).toBe(503)
        expect(t.open).toHaveBeenCalledTimes(1)
        compensated.resolve()
        await quiet()
      }
      expect(t.opened()).toHaveLength(status === 200 ? 1 : 0)
      expect(t.close).toHaveBeenCalledTimes(status === 200 ? 0 : 1)
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  // With an `onTimeout` hook, what Fastify stops listening to is the connection.
  it.each(MODES)("looks again when the takeover is told by the connection, with %s", async (mode) => {
    const t = await startPipeline(mode, undefined, undefined, (app) => {
      app.addHook("onTimeout", async () => {})
    })
    const { client, connection, answers } = t.connect()
    t.meanwhile.entering = (_request, { raw }) =>
      onAnswering(raw, () => {
        connection.once("removeListener", (name) => {
          if (name === "timeout") t.moveTo(0, 1_750)
        })
      })

    client.write(INITIALIZE)
    await vi.waitFor(() => expect(t.observed).toEqual([503]))
    await quiet()

    expectRefused(answers()[0], 503)
    expect(t.close.mock.calls).toEqual([["session-1", BINDING]])
    expect(t.opened()).toEqual([])
  })

  it.each(MODES)("also looks again for an answer with no session, with %s", async (mode) => {
    for (const [wallMs, elapsed, status] of [
      [2 * TTL - 1, 1_749, 405],
      [2 * TTL, 1_749, 401],
      [2 * TTL, 1_750, 503],
    ] as const) {
      const t = await startPipeline(mode)
      const { client, answers } = t.connect()
      t.meanwhile.entering = (request, { raw }) =>
        onTakeover(request, raw, () => t.moveTo(wallMs, elapsed))

      client.write(REFUSED_GET)
      await vi.waitFor(() => expect(t.observed).toEqual([status]))
      await quiet()

      expectRefused(answers()[0], status)
      expect(answers()[0]?.headers.get("allow")).toBe(status === 405 ? "POST, DELETE" : null)
    }
  })

  it.each(
    MODES.flatMap((mode) =>
      (["the takeover", "the look after it"] as const).map((when) => [when, mode] as const)
    )
  )("says for the alarm what it cannot say itself during %s, with %s", async (when, mode) => {
    for (const request of [INITIALIZE, REFUSED_GET]) {
      const t = await startPipeline(mode)
      const { client, answers } = t.connect()
      const expire = () => t.clock.advance(1_750)
      t.meanwhile.entering = (input, { raw }) =>
        onTakeover(input, raw, () => {
          // The clock still gives the time from before the alarm.
          if (when === "the takeover") expire()
          else t.onMonotonicClock(expire)
        })

      client.write(request)
      await vi.waitFor(() => expect(t.observed).toEqual([503]))
      await quiet()

      expect(answers()).toHaveLength(1)
      expectRefused(answers()[0], 503)
      expect(t.opened()).toEqual([])
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  it.each(MODES)("reads each clock once when the takeover tells nobody, with %s", async (mode) => {
    for (const [watched, reads] of [
      [false, 1],
      [true, 2],
    ] as const) {
      const t = await startPipeline(mode)
      const { client, answers } = t.connect()
      const count = vi.fn()
      t.meanwhile.entering = (request, { raw }) => {
        const start = () => {
          const now = t.clock.timer.now.bind(t.clock.timer)
          vi.spyOn(t.clock.timer, "now").mockImplementation(() => {
            count()
            return now()
          })
        }
        // Who takes the response over in the last read is only seen if it comes before.
        if (watched) onTakeover(request, raw, () => {})
        onAnswering(raw, start)
      }

      client.write(REFUSED_GET)
      await vi.waitFor(() => expect(answers()).toHaveLength(1))

      expect(answers()[0]?.status).toBe(405)
      expect(count).toHaveBeenCalledTimes(reads)
    }
  })

  const ADDED = {
    "Mcp-Session-Id": "synthetic-leaked",
    "WWW-Authenticate": "synthetic-leaked",
    Allow: "synthetic-leaked",
    "Content-Type": "synthetic-leaked",
    "X-Late": "synthetic-leaked",
  }
  const OWN_HEADERS: Record<number, string[]> = {
    200: ["cache-control", "content-length", "content-type", "mcp-session-id"],
    401: ["cache-control", "content-length", "www-authenticate"],
    405: ["allow", "cache-control", "content-length"],
    503: ["cache-control", "content-length"],
  }
  it.each(
    MODES.flatMap((mode) =>
      (["the listeners", "the wall clock", "the monotonic clock", "the takeover"] as const).map(
        (when) => [when, mode] as const
      )
    )
  )("sends only its own headers, whatever the host adds during %s, with %s", async (when, mode) => {
    for (const [request, wallMs, elapsed, status] of [
      [INITIALIZE, 0, 0, 200],
      [INITIALIZE, 2 * TTL, 0, 401],
      [INITIALIZE, 0, 1_750, 503],
      [REFUSED_GET, 0, 0, 405],
      [REFUSED_GET, 2 * TTL, 0, 401],
      [REFUSED_GET, 0, 1_750, 503],
    ] as const) {
      const t = await startPipeline(mode)
      const { client, answers } = t.connect()
      t.meanwhile.entering = (input, { raw }) => {
        const add = () => {
          for (const [name, value] of Object.entries(ADDED)) raw.setHeader(name, value)
          raw.statusMessage = "synthetic-leaked"
        }
        if (when === "the takeover") onTakeover(input, raw, add)
        onAnswering(raw, () => {
          t.moveTo(wallMs, elapsed)
          if (when === "the listeners") add()
          if (when === "the wall clock") t.onWallClock(add)
          if (when === "the monotonic clock") t.onMonotonicClock(add)
        })
      }

      client.write(request)
      await vi.waitFor(() => expect(t.observed).toEqual([status]))
      await quiet()

      const { headers, reason } = answers()[0]!
      expect(reason).toBe(STATUS_CODES[status])
      const ofNode = ["connection", "date", "keep-alive"]
      const names = [...headers.keys()].filter((name) => !ofNode.includes(name)).sort()
      expect(names).toEqual(OWN_HEADERS[status])
      expect(JSON.stringify([...headers])).not.toContain("synthetic-leaked")
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  // Every status that the route answers with, over a reason that the host left before.
  const AUTHORIZED = "Authorization: Bearer synthetic-token-a"
  const MEDIA = ["Accept: application/json, text/event-stream", "Content-Type: application/json"]
  const requestOf = (lines: string[], payload?: string, path = "/mcp/portfolio") =>
    [
      `${payload === undefined ? "GET" : "POST"} ${path} HTTP/1.1`,
      "Host: portfolio.invalid",
      ...lines,
      ...(payload ? [`Content-Length: ${Buffer.byteLength(payload)}`] : []),
      "",
      payload ?? "",
    ].join("\r\n")
  const READY = JSON.stringify(INITIALIZED)
  const SESSION = ["Mcp-Session-Id: session-1", `MCP-Protocol-Version: ${VERSION}`]
  const PADDING = ["X-Fill: 1", "X-Fill: 2", "X-Fill: 3", "X-Fill: 4"]
  it.each(
    MODES.flatMap((mode) =>
      (
        [
          [200, INITIALIZE],
          [202, requestOf([AUTHORIZED, ...MEDIA, ...SESSION], READY)],
          [400, requestOf([AUTHORIZED, ...MEDIA], READY)],
          [401, requestOf([])],
          [403, requestOf([AUTHORIZED, "Origin: https://other.invalid"])],
          [404, requestOf([AUTHORIZED, ...MEDIA, "Mcp-Session-Id: none", SESSION[1]!], READY)],
          [405, requestOf([AUTHORIZED])],
          [406, requestOf([AUTHORIZED, MEDIA[1]!], PAYLOAD)],
          [413, requestOf([AUTHORIZED, ...MEDIA, "Content-Length: 16385"], "")],
          [415, requestOf([AUTHORIZED, MEDIA[0]!, "Content-Type: text/plain"], PAYLOAD)],
          // Exactly at the limit: the parser of Node refuses by itself what goes beyond it.
          [431, requestOf([AUTHORIZED, ...PADDING])],
          [500, requestOf([AUTHORIZED])],
          [503, requestOf([AUTHORIZED])],
        ] as const
      ).map(([status, request]) => [status, mode, request] as const)
    )
  )("answers %s with its own reason, with %s", async (status, mode, request) => {
    const t = await startPipeline(mode, undefined, undefined, (app) => {
      if (status === 431) app.server.maxHeadersCount = 6
    })
    if (status === 202) await t.realOpen(BINDING, new Date(WALL_START + TTL))
    t.meanwhile.entering = () => {
      if (status === 503) t.moveTo(0, 1_750)
      if (status === 500) throw new Error("synthetic")
    }
    const { client, answers } = t.connect()

    client.write(request)
    await vi.waitFor(() => expect(answers()).toHaveLength(1))

    expect([answers()[0]?.status, answers()[0]?.reason]).toEqual([status, STATUS_CODES[status]])
    expect(answers()[0]?.headers.get("x-host")).toBeNull()
  })

  it.each(MODES)("keeps a delivered session when the host gives up later, with %s", async (mode) => {
    const t = await startPipeline(mode)
    const { client, answers } = t.connect()
    client.write(INITIALIZE)
    await vi.waitFor(() => expect(answers()).toHaveLength(1))

    t.cancel(t.outputs[0]!)
    await quiet()

    expectDelivered(answers()[0])
    expect(t.close).not.toHaveBeenCalled()
    expect(t.opened()).toHaveLength(1)
  })

  // What a request in a session asks of the store, and how it is answered.
  const LIST = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  const IN_SESSION = [
    ["find", requestOf([AUTHORIZED, ...MEDIA, ...SESSION], LIST), 200],
    ["markReady", requestOf([AUTHORIZED, ...MEDIA, ...SESSION], READY), 202],
    ["close", requestOf([AUTHORIZED, ...SESSION]).replace(/^GET/, "DELETE"), 200],
  ] as const
  const BY_OPERATION = MODES.flatMap((mode) =>
    IN_SESSION.map(([name, request, status]) => [name, mode, request, status] as const)
  )
  // A ready session, which ends before its authorization.
  const startSession = async (mode: Mode, limits = LIMITS) => {
    const t = await startPipeline(mode, undefined, limits)
    await t.realOpen(BINDING, new Date(WALL_START + TTL))
    await t.realMarkReady("session-1", BINDING)
    return t
  }
  const expectServed = (answer: Answer | undefined, name: string, status: number) => {
    expect([answer?.status, answer?.reason]).toEqual([status, STATUS_CODES[status]])
    expect(answer?.headers.get("cache-control")).toBe("no-store")
    expect(answer?.headers.get("mcp-session-id")).toBeNull()
    expect(answer?.headers.get("x-host")).toBeNull()
    if (name !== "find") return expect(answer?.body).toBe("")
    expect(JSON.parse(answer?.body ?? "")).toStrictEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [] },
    })
  }

  it.each(MODES)("does not serve a tools/list that ended while it waited for its turn, with %s", async (mode) => {
    for (const [wallMs, elapsed, status, asked] of [
      [TTL - 1, 1_749, 200, 1],
      [TTL, 1_749, 404, 1],
      [2 * TTL, 1_749, 401, 0],
      [2 * TTL, 1_750, 503, 0],
      [0, 1_750, 503, 0],
    ] as const) {
      const t = await startSession(mode)
      const sdk = watchSdk()
      const { client, answers } = t.connect()
      client.write(FIRST + IN_SESSION[0][1])
      await t.waitForQueue()
      await quiet()
      // It was valid when it came in, and nobody was asked for it yet.
      expect(t.find).not.toHaveBeenCalled()
      expect(sdk.connect).not.toHaveBeenCalled()

      // No alarm runs: only the time passed.
      t.moveTo(wallMs, elapsed)
      t.gate.resolve()
      await vi.waitFor(() => expect(t.observed).toEqual([200, status]))
      await quiet()

      expect(answers()).toHaveLength(2)
      if (status === 200) expectServed(answers()[1], "find", 200)
      else expectRefused(answers()[1], status)
      expect(t.find).toHaveBeenCalledTimes(asked)
      expect(sdk.connect).toHaveBeenCalledTimes(status === 200 ? 1 : 0)
      expect(t.clock.scheduled.size).toBe(0)
      sdk.restore()
    }
  })

  it.each(BY_OPERATION)("asks for %s only in its turn, in a place that it already has, with %s", async (name, mode, request, status) => {
    const t = await startSession(mode)
    const first = t.connect()
    const second = t.connect()
    const third = t.connect()
    first.client.write(FIRST + request)
    second.client.write(FIRST + request)
    await t.waitForQueue(2)
    await quiet()
    expect(t[name]).not.toHaveBeenCalled()

    // Another one does not wait, although nothing is before it, and asks nobody.
    third.client.write(request)
    await vi.waitFor(() => expect(third.answers()).toHaveLength(1))
    expectRefused(third.answers()[0], 503)
    expect(t[name]).not.toHaveBeenCalled()

    // Who leaves the queue gives its place back at once.
    first.connection.destroy()
    await quiet()
    third.client.write(request)
    await vi.waitFor(() => expect(third.answers()).toHaveLength(2))
    expectServed(third.answers()[1], name, status)
    expect(t[name].mock.calls).toEqual([["session-1", BINDING]])

    t.gate.resolve()
    await vi.waitFor(() => expect(second.answers()).toHaveLength(2))
    // By then the other one had ended the session.
    if (name === "close") expectRefused(second.answers()[1], 404)
    else expectServed(second.answers()[1], name, status)
    await quiet()
    expect(t[name]).toHaveBeenCalledTimes(2)
    expect(first.answers()).toEqual([])
    expect(t.clock.scheduled.size).toBe(0)
  })

  it.each(BY_OPERATION)("queues the 503 of the alarm at once, and never asks for %s, with %s", async (name, mode, request, status) => {
    const t = await startSession(mode, {
      ...LIMITS,
      maxPendingContinuations: 1,
      maxPendingClosures: 1,
    })
    const { client, answers } = t.connect()
    client.write(FIRST + request)
    await t.waitForQueue()

    t.clock.advance(1_750)
    // Already written, and still in its order.
    expect(t.outputs[0]?.writableEnded).toBe(true)
    await quiet()
    expect(answers()).toEqual([])
    expect(t.outputs[0]?.listenerCount("socket")).toBe(0)
    expect(t[name]).not.toHaveBeenCalled()
    const other = t.connect()
    other.client.write(request)
    await vi.waitFor(() => expect(other.answers()).toHaveLength(1))
    expectServed(other.answers()[0], name, status)

    t.gate.resolve()
    await vi.waitFor(() => expect(answers()).toHaveLength(2))
    expect(answers()[0]?.body).toBe("first")
    expectRefused(answers()[1], 503)
    expect(t[name]).toHaveBeenCalledTimes(1)
    expect(t.clock.scheduled.size).toBe(0)
  })

  it.each(MODES)("reads the body while the response waits for its turn, with %s", async (mode) => {
    const t = await startSession(mode)
    const { client, answers } = t.connect()
    const request = IN_SESSION[0][1]
    client.write(FIRST + request.slice(0, -5))
    await vi.waitFor(() => expect(t.outputs[0]?.req.listenerCount("data")).toBe(1))
    const output = t.outputs[0]!
    expect(output.socket).toBeNull()
    expect(output.listenerCount("socket")).toBe(0)

    client.write(request.slice(-5))
    await t.waitForQueue()
    expect(output.req.readableEnded).toBe(true)
    expect(output.socket).toBeNull()
    expect(t.find).not.toHaveBeenCalled()

    t.gate.resolve()
    await vi.waitFor(() => expect(answers()).toHaveLength(2))
    expectServed(answers()[1], "find", 200)
  })

  it.each(BY_OPERATION)("does not ask for %s when the connection is lost in its turn, with %s", async (name, mode, request) => {
    for (const stage of TURN_STAGES) {
      const t = await startSession(mode)
      const { client, connection, answers } = t.connect()
      client.write(FIRST + request)
      await t.waitForQueue()
      const output = t.outputs[0]!
      // No event of the loss can arrive first.
      t.loseInTurn(output, stage, () => connection.destroy())

      t.gate.resolve()
      await vi.waitFor(() => expect(output.destroyed).toBe(true))
      await quiet()

      expect(t[name]).not.toHaveBeenCalled()
      expect(answers().map(({ body }) => body)).toEqual(["first"])
      expect(t.observed).toEqual([200])
      expect(t.opened()).toHaveLength(1)
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  it.each(MODES)("keeps the place of what the store still does for a lost connection, with %s", async (mode) => {
    const t = await startSession(mode, { ...LIMITS, maxPendingContinuations: 1 })
    const late = Promise.withResolvers<boolean>()
    t.markReady.mockReturnValueOnce(late.promise)
    const request = IN_SESSION[1][1]
    const { client, connection } = t.connect()
    const other = t.connect()
    try {
      client.write(FIRST + request)
      await t.waitForQueue()
      t.gate.resolve()
      await vi.waitFor(() => expect(t.markReady).toHaveBeenCalledTimes(1))

      connection.destroy()
      await quiet()
      other.client.write(request)
      await vi.waitFor(() => expect(other.answers()).toHaveLength(1))
      expectRefused(other.answers()[0], 503)
      expect(t.markReady).toHaveBeenCalledTimes(1)

      late.resolve(true)
      await quiet()
      other.client.write(request)
      await vi.waitFor(() => expect(other.answers()).toHaveLength(2))
      expectServed(other.answers()[1], "markReady", 202)
    } finally {
      late.resolve(false)
      await settle()
    }
  })

  // From the end of the store to the write of what it said. The first stage is only for an opening.
  const ANSWER_STAGES = STAGES.slice(1)

  it.each(BY_OPERATION)("does not tell what %s said once the host gives up, with %s", async (name, mode, request) => {
    for (const stage of ANSWER_STAGES) {
      // With and without the session: neither its 200 or 202 nor its 404 goes out.
      for (const exists of [true, false]) {
        const t = exists ? await startSession(mode) : await startPipeline(mode)
        const { client, answers } = t.connect()
        t.loseAt(stage, () => t.cancel(t.outputs[0]!))

        client.write(request)
        await vi.waitFor(() => expect(t.observed).toEqual([503]))
        await quiet()

        expect(answers()).toHaveLength(1)
        expectRefused(answers()[0], 503)
        expect(t.completions).toEqual(mode === "composed host" ? [503] : [])
        // Asked once, and what it did stays done.
        expect(t[name].mock.calls).toEqual([["session-1", BINDING]])
        expect(t.opened()).toHaveLength(exists && name !== "close" ? 1 : 0)
        expect(t.leftovers(t.outputs[0]!)).toEqual([])
        expect(t.clock.scheduled.size).toBe(0)
      }
    }
  })

  it.each(
    BY_OPERATION.flatMap(([name, mode, request]) =>
      (["destroyed", "ended"] as const).map((kind) => [name, kind, mode, request] as const)
    )
  )("reports no status of %s to a connection %s before the write, with %s", async (name, kind, mode, request) => {
    for (const stage of ANSWER_STAGES) {
      const t = await startSession(mode, {
        ...LIMITS,
        maxPendingContinuations: 1,
        maxPendingClosures: 1,
      })
      const { client, connection, answers } = t.connect()
      t.loseAt(stage, () => {
        if (kind === "destroyed") connection.destroy()
        else connection.end(HOST_ANSWER)
      })

      client.write(request)
      await vi.waitFor(() => expect(t.outputs[0]?.destroyed).toBe(true))
      await quiet()

      expect(t.outputs[0]?.headersSent).toBe(false)
      expect(answers().map(({ status }) => status)).toEqual(kind === "ended" ? [400] : [])
      expect(t.observed).toEqual([])
      expect(t.completions).toEqual(mode === "composed host" ? [null] : [])
      expect(t[name]).toHaveBeenCalledTimes(1)
      expect(t.leftovers(t.outputs[0]!)).toEqual([])
      expect(t.clock.scheduled.size).toBe(0)
      // The place is free again.
      const other = t.connect()
      other.client.write(request)
      await vi.waitFor(() => expect(other.answers()).toHaveLength(1))
      expect(t[name]).toHaveBeenCalledTimes(2)
    }
  })

  it.each(
    MODES.flatMap((mode) => (["loses", "changes"] as const).map((kind) => [kind, mode] as const))
  )("does not tell a tools/list elsewhere when its response %s its connection, with %s", async (kind, mode) => {
    for (const stage of ANSWER_STAGES) {
      const t = await startSession(mode)
      const second = t.createSink()
      let lose = () => {}
      t.loseAt(stage, () => lose())
      const { socket, wire, output } = t.sendByHand(true, LIST, inSession("a", "session-1"))
      lose = () => {
        output.detachSocket(socket)
        if (kind === "changes") output.assignSocket(second.socket)
      }
      await vi.waitFor(() => expect(output.writableEnded).toBe(true))
      await quiet()
      if (kind === "loses") output.assignSocket(second.socket)
      await vi.waitFor(() => expect(t.observed).toEqual([503]))

      expect(t.find).toHaveBeenCalledTimes(1)
      expect(wire()).toBe("")
      expect(second.wire()).toMatch(/^HTTP\/1\.1 503 Service Unavailable\r\n/)
      expect(second.wire()).toMatch(/\r\ncontent-length: 0\r\n/i)
      expect(second.wire()).not.toMatch(/tools|x-host/i)
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  it.each(BY_TAKEOVER)("leaves alone the host that %s over what the store said, with %s", async (how, mode) => {
    for (const [name, request] of IN_SESSION) {
      for (const stage of ANSWER_STAGES) {
        if (stage === "the takeover" && how === "takes the answer over") continue
        const t = await startSession(mode)
        const { client, answers } = t.connect()
        // Also when it gives up on the request right after that.
        t.loseAt(stage, () => {
          takeOver(t.replies[0]!, how)
          t.cancel(t.outputs[0]!)
        })

        client.write(request)
        await vi.waitFor(() =>
          expect(t.replies[0]?.sent || t.replies[0]?.raw.headersSent).toBe(true)
        )
        await quiet()
        t.clock.advance(1_750)
        await quiet()
        expect(t.outputs[0]?.destroyed).toBe(false)
        finishHost(t.replies[0]!)
        await vi.waitFor(() => expect(t.observed).toEqual([418]))
        await quiet()

        expect(answers()).toHaveLength(1)
        expectHost(answers()[0])
        expect(t[name]).toHaveBeenCalledTimes(1)
        expect(t.leftovers(t.outputs[0]!)).toEqual([])
        expect(t.clock.scheduled.size).toBe(0)
      }
    }
  })

  // The control: a refusal that says nothing of a session goes out as it was decided.
  it.each(MODES)("still refuses a GET when the host gives up on the way, with %s", async (mode) => {
    for (const stage of ANSWER_STAGES) {
      const t = await startPipeline(mode)
      const { client, answers } = t.connect()
      const giveUp = vi.fn(() => t.cancel(t.outputs[0]!))
      t.loseAt(stage, giveUp)

      client.write(REFUSED_GET)
      await vi.waitFor(() => expect(t.observed).toEqual([405]))

      expect(giveUp).toHaveBeenCalledTimes(1)
      expectRefused(answers()[0], 405)
      expect(answers()[0]?.headers.get("allow")).toBe("POST, DELETE")
    }
  })

  // Once the whole message arrived the host forgets it: a later failure of the parser is for the
  // fallback, and only loses the response along with its connection.
  it("does not give up on a whole initialize when the parser fails later", async () => {
    const t = await startPipeline("composed host")
    const fallback = vi.fn()
    const failure = Object.assign(new Error("synthetic"), { code: "HPE_INVALID_CONSTANT" })
    const { client, connection, answers } = t.connect()
    t.loseAt("the monotonic clock", () => t.host!.clientErrorHandler(fallback)(failure, connection))

    client.write(INITIALIZE)
    await vi.waitFor(() => expect(answers()).toHaveLength(1))

    expect(fallback).toHaveBeenCalledTimes(1)
    expectDelivered(answers()[0])
    expect(t.opened()).toHaveLength(1)
  })

  it("lets the 400 of the parser win over a refusal that is not written yet", async () => {
    for (const stage of ["the close listener", "the wall clock", "the monotonic clock"] as const) {
      const t = await startPipeline("composed host")
      const failure = Object.assign(new Error("synthetic"), { code: "HPE_INVALID_CHUNK_SIZE" })
      const { client, connection, answers } = t.connect()
      t.loseAt(stage, () => t.host!.clientErrorHandler(vi.fn())(failure, connection))

      // Refused by its media type, before any of its body.
      client.write(
        "POST /mcp/portfolio HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer synthetic-token-a\r\n" +
          "Content-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n"
      )
      await vi.waitFor(() => expect(t.observed).toEqual([400]))
      await quiet()

      expect(answers()).toHaveLength(1)
      expectRefused(answers()[0], 400)
      expect(answers()[0]?.headers.get("connection")).toBe("close")
      expect(t.completions).toEqual([400])
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  it.each(MODES)("leaves alone the answer that the host gives in the last clock, with %s", async (mode) => {
    const t = await startPipeline(mode)
    const { client, answers } = t.connect()
    t.loseAt("the monotonic clock", () => {
      t.outputs[0]!.writeHead(418, { "content-length": "4" }).end("host")
    })

    client.write(INITIALIZE)
    await vi.waitFor(() => expect(t.observed).toHaveLength(1))
    await quiet()

    // Also in what is observed: nothing of the answer that did not go out stays behind.
    expect(answers().map(({ status, body }) => [status, body])).toEqual([[418, "host"]])
    expect(t.observed).toEqual([418])
    expect(t.completions).toEqual(mode === "composed host" ? [418] : [])
    expect(t.close.mock.calls).toEqual([["session-1", BINDING]])
    expect(t.leftovers(t.outputs[0]!)).toEqual([])
    expect(t.clock.scheduled.size).toBe(0)
  })

  it.each(MODES)("takes a turn that comes while it starts to wait, with %s", async (mode) => {
    const t = await startPipeline(mode)
    const { socket, wire, output } = t.sendByHand(false)
    // Node tells of the listener before it adds it, and only tells of the turn once.
    const hear = (name: string | symbol) => {
      if (name !== "socket") return
      output.off("newListener", hear)
      output.assignSocket(socket)
    }
    output.on("newListener", hear)

    await vi.waitFor(() => expect(t.observed).toEqual([200]))

    expect(wire()).toMatch(/\r\nmcp-session-id: session-1\r\n/i)
    expect(output.listenerCount("socket")).toBe(0)
    expect(t.clock.scheduled.size).toBe(0)
  })

  it.each(MODES)("lets go of a response whose connection closes at that moment, with %s", async (mode) => {
    const t = await startPipeline(mode)
    const { sink, socket, output, listeners } = t.sendByHand(true)
    vi.spyOn(sink, "_write").mockImplementation(() => {})
    t.loseAt("the end of the store", () => {
      // Ended with something still to send, and out of reach of the response.
      sink.end("synthetic")
      output.detachSocket(socket)
      sink.on("newListener", (name) => {
        if (name === "finish") sink.destroy()
      })
    })

    await vi.waitFor(() => expect(output.destroyed).toBe(true))
    await quiet()

    expect(output.headersSent).toBe(false)
    expect(t.observed).toEqual([])
    expect(t.close.mock.calls).toEqual([["session-1", BINDING]])
    expect(sink.listenerCount("finish")).toBe(0)
    expect(sink.listenerCount("close")).toBe(listeners)
    expect(t.clock.scheduled.size).toBe(0)
  })

  it.each(
    MODES.flatMap((mode) => (["destroyed", "ended"] as const).map((kind) => [kind, mode] as const))
  )("asks no store in the turn of a connection already %s, with %s", async (kind, mode) => {
    for (const stage of ["an earlier listener", ...TURN_STAGES] as const) {
      const t = await startPipeline(mode, undefined, ONE_OPENING)
      const { client, connection, answers } = t.connect()
      client.write(FIRST + INITIALIZE)
      await t.waitForQueue()
      const output = t.outputs[0]!
      const lose = () => {
        if (kind === "destroyed") connection.destroy()
        else connection.end()
      }
      if (stage === "an earlier listener") output.prependOnceListener("socket", lose)
      else t.loseInTurn(output, stage, lose)

      t.gate.resolve()
      await vi.waitFor(() => expect(output.destroyed).toBe(true))
      await quiet()

      expect(t.open).not.toHaveBeenCalled()
      expect(answers().map(({ body }) => body)).toEqual(["first"])
      expect(t.observed).toEqual([200])
      expectOpened(await t.ask())
      expect(t.clock.scheduled.size).toBe(0)
    }
  })

  it.each(MODES)("reports no status when the deadline and the connection are both over, with %s", async (mode) => {
    const t = await startPipeline(mode)
    const { client, connection, answers } = t.connect()
    t.loseAt("the end of the store", () => {
      t.moveTo(0, 1_750)
      connection.destroy()
    })

    client.write(INITIALIZE)
    await vi.waitFor(() => expect(t.outputs[0]?.destroyed).toBe(true))
    await quiet()

    expect(answers()).toEqual([])
    expect(t.observed).toEqual([])
    expect(t.outputs[0]?.headersSent).toBe(false)
    expect(t.close.mock.calls).toEqual([["session-1", BINDING]])
    expect(t.clock.scheduled.size).toBe(0)
  })

  it.each(MODES)("lets the answer of the host out before letting go, with %s", async (mode) => {
    const t = await startPipeline(mode)
    const { client, connection, answers } = t.connect({ highWaterMark: 1 })
    client.pause()
    t.loseAt("the end of the store", () => {
      connection.write("HTTP/1.1 400 Bad Request\r\nContent-Length: 4\r\n\r\n")
      connection.end("host")
    })

    client.write(INITIALIZE)
    await vi.waitFor(() => expect(t.close.mock.calls).toEqual([["session-1", BINDING]]))
    await quiet()
    expect(connection.destroyed).toBe(false)

    client.resume()
    await vi.waitFor(() => expect(t.outputs[0]?.destroyed).toBe(true))
    await quiet()
    expect(answers().map(({ status, body }) => [status, body])).toEqual([[400, "host"]])
    expect(t.observed).toEqual([])
    expect(t.clock.scheduled.size).toBe(0)
  })

  it.each(MODES)("delivers to a client that reads slowly, with %s", async (mode) => {
    const t = await startPipeline(mode, undefined, ONE_OPENING)
    const { client, connection, answers } = t.connect({ highWaterMark: 1 })
    client.pause()
    // The buffer is already full when the ID is written.
    t.loseAt("the end of the store", () => t.outputs[0]!.writeProcessing())

    client.write(INITIALIZE)
    await vi.waitFor(() => expect(t.outputs[0]?.writableEnded).toBe(true))
    await quiet()
    expect(connection.writableNeedDrain).toBe(true)
    expect(t.opened()).toHaveLength(1)
    expectOpened(await t.ask(), "session-2")

    client.resume()
    await vi.waitFor(() => expect(answers()).toHaveLength(2))
    expect(answers()[0]?.status).toBe(102)
    expectDelivered(answers()[1])
    expect(t.close).not.toHaveBeenCalled()
    expect(t.clock.scheduled.size).toBe(0)
  })
})
