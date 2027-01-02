import { once } from "node:events"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import {
  Client,
  InsufficientScopeError,
  ProtocolError,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client"
import Fastify from "fastify"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { createSessions } from "../../../test/session-store.fixture.ts"
import type { AuthorizationResolver, AuthorizationResult } from "./ports.ts"
import { createMcpHttp1Host, registerMcpTransport } from "./routes.ts"

const VERSION = "2025-11-25"
const SERVER_INFO = { name: "portfolio-test", version: "0.0.0" }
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

// In the credentials, in the authority behind them and in what the client asks for. No answer may
// carry it.
const PRIVATE_MARKER = "private-marker"
const TOKEN_A = `${PRIVATE_MARKER}-token-a`
const TOKEN_B = `${PRIVATE_MARKER}-token-b`

const holder = (suffix: string) => ({
  reference: `${PRIVATE_MARKER}-reference-${suffix}`,
  authorizationId: `${PRIVATE_MARKER}-authorization-${suffix}`,
  organizationId: `${PRIVATE_MARKER}-organization`,
  subjectId: `${PRIVATE_MARKER}-subject-${suffix}`,
  clientId: `${PRIVATE_MARKER}-client`,
})
const authorized = (suffix: string): AuthorizationResult => ({
  kind: "authorized",
  ...holder(suffix),
  expiresAt: new Date("2099-01-01T00:00:00.000Z"),
})

// The experimental HTTP/1 host on a real listener, with the two readers that it knows. It listens
// before the routes exist, because they need its real origin.
const startHost = async () => {
  const server = createServer()
  const completions: (number | null)[] = []
  const http1 = createMcpHttp1Host(undefined, (status) => completions.push(status))
  const app = Fastify({
    clientErrorHandler: http1.clientErrorHandler((_error, socket) => {
      socket.destroy()
    }),
    serverFactory: (handler) =>
      server.on("request", (input, output) => {
        http1.track(input)
        handler(input, output)
      }),
  })
  onTestFinished(async () => {
    try {
      await app.close()
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
  })
  app.addHook("onRequest", http1.arrivals.mark)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const grants = new Map([
    [TOKEN_A, authorized("a")],
    [TOKEN_B, authorized("b")],
  ])
  const authorize = vi.fn<AuthorizationResolver>(
    async ({ token }) => grants.get(token) ?? { kind: "unauthenticated" }
  )
  const { store, opened, control } = createSessions(4)
  const open = vi.spyOn(store, "open")
  const find = vi.spyOn(store, "find")
  const close = vi.spyOn(store, "close")
  await registerMcpTransport(app, {
    origin,
    clients: [],
    serverInfo: SERVER_INFO,
    authorize,
    sessions: store,
    limits: LIMITS,
    arrivals: http1.arrivals,
    clock: { now: () => control.now },
  })
  await app.ready()
  const resource = `${origin}/mcp/portfolio`
  return { origin, resource, grants, authorize, opened, open, find, close, completions }
}

type Exchange = {
  method: string
  sent: { headers: Headers; message?: { id?: number | string; method: string; params?: unknown } }
  status: number
  headers: Record<string, string>
  body: string
}

// The client of the SDK over its own transport. `fetch` only observes: it changes nothing of what
// is sent or answered. With `resumed`, the client goes on in a session, as the SDK offers it.
const createReader = (
  resource: string,
  token: string,
  resumed?: { sessionId: string; protocolVersion: string }
) => {
  const exchanges: Exchange[] = []
  const errors: Error[] = []
  const streamAnswered = Promise.withResolvers<void>()
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    ...resumed,
    authProvider: { token: async () => token },
    fetch: async (url, init) => {
      if (String(url) !== resource) throw new Error("The request left the resource of the test")
      const response = await fetch(url, init)
      const method = init?.method ?? "GET"
      exchanges.push({
        method,
        sent: {
          headers: new Headers(init?.headers),
          ...(typeof init?.body === "string" && { message: JSON.parse(init.body) }),
        },
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.clone().text(),
      })
      if (method === "GET") streamAnswered.resolve()
      return response
    },
  })
  const client = new Client({ name: "portfolio-cycle-test", version: "1.0.0" })
  client.onerror = (error) => errors.push(error)
  onTestFinished(() => client.close())
  const connect = () => client.connect(transport)
  // After the 202 the client asks for a stream by itself, and waits for nobody.
  const open = async () => {
    await connect()
    await streamAnswered.promise
  }
  return { client, transport, exchanges, errors, connect, open }
}

const failureOf = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (error: unknown) => error
  )
const expectHttpFailure = async (call: Promise<unknown>, status: number) => {
  const failure = await failureOf(call)
  expect(failure).toBeInstanceOf(SdkHttpError)
  expect((failure as SdkHttpError).status).toBe(status)
}

const summaryOf = (exchanges: Exchange[]) =>
  exchanges.map(({ method, sent, status }) => [method, sent.message?.method, status])

// What the client was given, whatever the answer: nothing private and nothing to keep.
const expectNothingPrivate = (exchanges: Exchange[]) => {
  for (const { headers, body } of exchanges) {
    expect(headers["cache-control"]).toBe("no-store")
    expect(JSON.stringify(headers) + body).not.toContain(PRIVATE_MARKER)
  }
}

// It needs loopback, like `discovery.test.ts`: on the development machine, leave it to the CI.
describe("MCP cycle of the real client over HTTP/1 (C04)", () => {
  it("takes an authorized reader from initialize to the end of its session", async () => {
    const host = await startHost()
    const reader = createReader(host.resource, TOKEN_A)
    const { client, transport, exchanges } = reader

    await reader.open()

    expect(client.getNegotiatedProtocolVersion()).toBe(VERSION)
    expect(client.getServerVersion()).toEqual(SERVER_INFO)
    expect(client.getServerCapabilities()).toEqual({ tools: { listChanged: false } })
    expect(transport.sessionId).toBe("session-1")
    expect(host.opened()).toMatchObject([
      { binding: { resource: host.resource, ...holder("a") }, ready: true },
    ])

    expect(await client.ping()).toEqual({})
    expect((await client.listTools()).tools).toEqual([])
    const refusal = await failureOf(
      client.callTool({
        name: `${PRIVATE_MARKER}-tool`,
        arguments: { value: `${PRIVATE_MARKER}-argument` },
      })
    )
    expect(refusal).toBeInstanceOf(ProtocolError)
    const { code, message } = refusal as ProtocolError
    expect([code, message]).toEqual([-32602, "Tool unavailable"])

    // The client forgets the ID when it ends the session. Another one, which resumed it before with
    // the same Bearer, can still tell what became of it.
    const resumed = createReader(host.resource, TOKEN_A, {
      sessionId: "session-1",
      protocolVersion: VERSION,
    })
    await resumed.connect()
    expect(await resumed.client.ping()).toEqual({})

    await transport.terminateSession()

    expect(transport.sessionId).toBeUndefined()
    expect(host.opened()).toEqual([])
    await expectHttpFailure(resumed.client.ping(), 404)
    await expectHttpFailure(resumed.transport.terminateSession(), 404)

    // The whole lists: nothing was sent twice, and the 405 was no error for the client.
    expect(summaryOf(exchanges)).toEqual([
      ["POST", "initialize", 200],
      ["POST", "notifications/initialized", 202],
      ["GET", undefined, 405],
      ["POST", "ping", 200],
      ["POST", "tools/list", 200],
      ["POST", "tools/call", 200],
      ["DELETE", undefined, 200],
    ])
    expect(reader.errors).toEqual([])
    expect(summaryOf(resumed.exchanges)).toEqual([
      ["POST", "ping", 200],
      ["POST", "ping", 404],
      ["DELETE", undefined, 404],
    ])

    // The client names the session and the version in all that follows its initialize.
    const all = [...exchanges, ...resumed.exchanges]
    const [first, ...following] = all
    expect(first?.sent.message?.params).toMatchObject({ protocolVersion: VERSION })
    expect(first?.sent.headers.get("mcp-session-id")).toBeNull()
    expect(first?.headers["mcp-session-id"]).toBe("session-1")
    for (const { sent, headers } of following) {
      expect(sent.headers.get("mcp-session-id")).toBe("session-1")
      expect(sent.headers.get("mcp-protocol-version")).toBe(VERSION)
      expect(headers["mcp-session-id"]).toBeUndefined()
    }

    const [, ready, stream, ping, list, call, end] = exchanges
    expect(stream?.headers.allow).toBe("POST, DELETE")
    for (const [exchange, outcome] of [
      [ping, { result: {} }],
      [list, { result: { tools: [] } }],
      [call, { error: { code: -32602, message: "Tool unavailable" } }],
    ] as const) {
      expect(JSON.parse(exchange?.body ?? "")).toStrictEqual({
        jsonrpc: "2.0",
        id: exchange?.sent.message?.id,
        ...outcome,
      })
    }
    for (const exchange of [ready, stream, end, ...resumed.exchanges.slice(1)]) {
      expect(exchange?.body).toBe("")
    }
    expectNothingPrivate(all)

    // Each request brought its own credential, and each one was asked about.
    expect(host.authorize.mock.calls.map(([{ token, resource }]) => [token, resource])).toEqual(
      all.map(() => [TOKEN_A, host.resource])
    )
    expect(host.open).toHaveBeenCalledTimes(1)
    await vi.waitFor(() =>
      expect(host.completions).toEqual([200, 202, 405, 200, 200, 200, 200, 200, 404, 404])
    )
  })

  it("asks for the permission again in each call of a ready session", async () => {
    const host = await startHost()
    const reader = createReader(host.resource, TOKEN_A)
    const { client, transport, exchanges } = reader
    await reader.open()

    host.grants.set(TOKEN_A, { kind: "unauthenticated" })
    expect(await failureOf(client.ping())).toBeInstanceOf(UnauthorizedError)
    await expectHttpFailure(transport.terminateSession(), 401)

    host.grants.set(TOKEN_A, { kind: "insufficient-scope" })
    expect(await failureOf(client.listTools())).toBeInstanceOf(InsufficientScopeError)
    expect(await failureOf(client.callTool({ name: "any" }))).toBeInstanceOf(InsufficientScopeError)
    await expectHttpFailure(transport.terminateSession(), 403)

    // Nobody asked about the session, which neither ended nor was lost by the client.
    expect(host.find).not.toHaveBeenCalled()
    expect(host.close).not.toHaveBeenCalled()
    expect(transport.sessionId).toBe("session-1")

    host.grants.set(TOKEN_A, authorized("a"))
    expect(await client.ping()).toEqual({})
    const binding = { resource: host.resource, ...holder("a") }
    expect(host.find.mock.calls).toEqual([["session-1", binding]])

    // One request for each call: no refusal was tried again.
    expect(summaryOf(exchanges).slice(3)).toEqual([
      ["POST", "ping", 401],
      ["DELETE", undefined, 401],
      ["POST", "tools/list", 403],
      ["POST", "tools/call", 403],
      ["DELETE", undefined, 403],
      ["POST", "ping", 200],
    ])
    const metadata = `resource_metadata="${host.origin}/.well-known/oauth-protected-resource/mcp/portfolio"`
    for (const { status, headers, body } of exchanges.slice(3, -1)) {
      expect(headers["www-authenticate"]).toBe(
        status === 401
          ? `Bearer error="invalid_token", ${metadata}`
          : `Bearer error="insufficient_scope", scope="portfolio:operation:read", ${metadata}`
      )
      expect(body).toBe("")
    }
    expectNothingPrivate(exchanges)
    expect(host.authorize).toHaveBeenCalledTimes(exchanges.length)

    // Who is not authorized does not even open one.
    const stranger = createReader(host.resource, `${PRIVATE_MARKER}-token-unknown`)
    expect(await failureOf(stranger.connect())).toBeInstanceOf(UnauthorizedError)
    expect(summaryOf(stranger.exchanges)).toEqual([["POST", "initialize", 401]])
    expectNothingPrivate(stranger.exchanges)
    expect(host.open).toHaveBeenCalledTimes(1)
  })

  it("keeps the sessions of two readers apart, and tells neither of the other", async () => {
    const host = await startHost()
    const a = createReader(host.resource, TOKEN_A)
    const b = createReader(host.resource, TOKEN_B)
    await a.open()
    await b.open()
    expect([a.transport.sessionId, b.transport.sessionId]).toEqual(["session-1", "session-2"])

    // With its own valid Bearer, in the session of the other reader and in one that never existed.
    const answers: { status: number; headers: [string, string][]; body: string }[][] = []
    for (const sessionId of ["session-1", "session-unknown"]) {
      const intruder = createReader(host.resource, TOKEN_B, { sessionId, protocolVersion: VERSION })
      await intruder.connect()
      await expectHttpFailure(intruder.client.ping(), 404)
      await expectHttpFailure(intruder.transport.terminateSession(), 404)
      expectNothingPrivate(intruder.exchanges)
      answers.push(
        intruder.exchanges.map(({ status, headers, body }) => ({
          status,
          headers: Object.entries(headers).filter(([name]) => name !== "date"),
          body,
        }))
      )
      expect(JSON.stringify(answers)).not.toContain("session-")
    }
    // The two cannot be told apart.
    expect(answers[0]).toHaveLength(2)
    expect(answers[0]).toEqual(answers[1])
    expect(answers[0]?.map(({ body }) => body)).toEqual(["", ""])

    // Neither session felt it, and the end of one is not the end of the other.
    expect(host.opened()).toHaveLength(2)
    expect(await a.client.ping()).toEqual({})
    await a.transport.terminateSession()
    expect(host.opened()).toMatchObject([{ binding: holder("b"), ready: true }])
    expect(await b.client.ping()).toEqual({})
    expectNothingPrivate([...a.exchanges, ...b.exchanges])
    expect([...a.errors, ...b.errors]).toEqual([])
  })
})
