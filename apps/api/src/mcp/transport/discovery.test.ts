import { EventEmitter, once } from "node:events"
import {
  createServer,
  maxHeaderSize,
  request,
  STATUS_CODES,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import { createConnection, type AddressInfo } from "node:net"
import { Readable, type Duplex } from "node:stream"

import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/client"
import Fastify, { type FastifyInstance } from "fastify"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import { createSessions } from "../../../test/session-store.fixture.ts"
import type { AuthorizationResolver, SessionStore } from "./ports.ts"
import { createArrivals, createMcpHttp1Host, registerMcpTransport } from "./routes.ts"

const CLIENT_ID = "test-native-client"
const REDIRECT_URI = "http://127.0.0.1:43119/callback"
const SCOPE = "portfolio:operation:read"
const STATE = "state-chosen-by-the-client"

type Exchange = { method: string; url: string; response: Response }

// Registration data and permissions that no public document may carry.
const PRIVATE_MARKER = "private-marker"
const OTHER_CLIENT = {
  clientId: `${PRIVATE_MARKER}-client`,
  name: `${PRIVATE_MARKER} name`,
  redirectUris: [`http://127.0.0.1:43121/${PRIVATE_MARKER}`],
  permissions: [`${PRIVATE_MARKER}:operation:read`],
}

// Nothing of these may reach the metadata or the challenge.
const FOREIGN_HEADERS = {
  host: "host.invalid",
  forwarded: "for=192.0.2.1;host=forwarded.invalid;proto=https",
  "x-forwarded-host": "x-forwarded-host.invalid",
  "x-forwarded-proto": "https",
  "x-forwarded-port": "444",
}

const closeListener = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })

// The listener is closed even when closing the application fails.
const stopServer = async (app: { close: () => PromiseLike<unknown> }, server: Server) => {
  try {
    await app.close()
  } finally {
    await closeListener(server)
  }
}

type DiscoveryListener = EventEmitter &
  Pick<Server, "address"> & {
    listen: (port: number, host: string) => void
  }

const listen = async (server: DiscoveryListener): Promise<string> => {
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      server.off("listening", onListening)
      server.off("error", onError)
    }
    const onListening = () => {
      cleanup()
      resolve()
    }
    const onError = (error: unknown) => {
      cleanup()
      reject(error)
    }

    server.once("listening", onListening)
    server.once("error", onError)
    try {
      server.listen(0, "127.0.0.1")
    } catch (error) {
      onError(error)
    }
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

describe("discovery listener startup", () => {
  it.each(["listening", "error", "throw"] as const)("settles and cleans up on %s", async (outcome) => {
    const failure = new Error("synthetic bind failure")
    const events = new EventEmitter()
    const server = Object.assign(events, {
      listen: (_port: number, _host: string, callback?: () => void) => {
        if (callback) events.once("listening", callback)
        if (outcome === "throw") throw failure
      },
      address: () => ({ address: "127.0.0.1", family: "IPv4", port: 32123 }),
    })
    const settled = listen(server).then(
      (origin) => ({ origin }),
      (error: unknown) => ({ error })
    )

    if (outcome !== "throw") {
      expect(() => events.emit(outcome, failure)).not.toThrow()
    }
    const result = await Promise.race([
      settled,
      new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined))),
    ])

    if (outcome === "listening") {
      expect(result).toEqual({ origin: "http://127.0.0.1:32123" })
    } else {
      expect(result && "error" in result ? result.error : undefined).toBe(failure)
    }
    expect(events.listenerCount("listening")).toBe(0)
    expect(events.listenerCount("error")).toBe(0)
  })
})

const unused = async (): Promise<never> => {
  throw new Error("Discovery carries no credential")
}

// These are fixture policies, not a fallback supplied by the transport.
const fixtureClientError =
  (json: boolean) => (error: Error & { code?: string }, socket: Duplex) => {
    if (error.code === "ECONNRESET" || socket.destroyed || !socket.writable || socket.writableEnded) {
      return
    }
    const [status, message] =
      error.code === "ERR_HTTP_REQUEST_TIMEOUT"
        ? ([408, "Client Timeout"] as const)
        : error.code === "HPE_HEADER_OVERFLOW"
          ? ([431, "Exceeded maximum allowed HTTP header size"] as const)
          : ([400, "Client Error"] as const)
    const reason = STATUS_CODES[status]
    const response = `HTTP/1.1 ${status} ${reason}\r\n`
    if (!json) {
      socket.end(`${response}Connection: close\r\n\r\n`)
      return
    }
    const body = JSON.stringify({ error: reason, message, statusCode: status })
    socket.end(
      `${response}Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    )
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

// The server listens before the routes exist, because the metadata carries its real origin.
const startIsolatedServer = async (
  authorize: AuthorizationResolver = unused,
  sessions: SessionStore = { open: unused, find: unused, markReady: unused, close: unused },
  limits = LIMITS,
  prepare?: (app: FastifyInstance) => void,
  arrivals = createArrivals(),
  http1?: ReturnType<typeof createMcpHttp1Host>,
  clock?: { now: () => Date }
): Promise<string> => {
  const server = createServer()
  // Trusting the proxy makes Fastify believe the forwarded headers, which the transport must not.
  const app = Fastify({
    trustProxy: true,
    ...(http1 && { clientErrorHandler: http1.clientErrorHandler(fixtureClientError(true)) }),
    serverFactory: (handler) => {
      if (!http1) return server.on("request", handler)
      return server.on("request", (input, output) => {
        http1.track(input)
        handler(input, output)
      })
    },
  })
  onTestFinished(() => stopServer(app, server))
  // The host marks the arrival of each request before anything else.
  const arrivalSource = http1?.arrivals ?? arrivals
  app.addHook("onRequest", arrivalSource.mark)
  prepare?.(app)
  const origin = await listen(server)

  // No issuer is passed on purpose: a double would announce S256 by itself (C03a).
  await registerMcpTransport(app, {
    origin,
    clients: [
      { clientId: CLIENT_ID, name: "Test native client", redirectUris: [REDIRECT_URI] },
      OTHER_CLIENT,
    ],
    serverInfo: SERVER_INFO,
    authorize,
    sessions,
    limits,
    arrivals: arrivalSource,
    clock,
  })
  await app.ready()
  return origin
}

// The whole documents: a permission, a client or anything else added to them fails here.
const expectClosedMetadata = (origin: string, protectedResource: unknown, issuer: unknown) => {
  expect(protectedResource).toStrictEqual({
    resource: `${origin}/mcp/portfolio`,
    authorization_servers: [origin],
    scopes_supported: [SCOPE],
  })

  // Neither registration nor any other native endpoint of the issuer is announced.
  expect(issuer).toStrictEqual({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    // Left out, it would mean client_secret_basic (RFC 8414, section 2).
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
  })
  expect(JSON.stringify([protectedResource, issuer])).not.toContain(PRIVATE_MARKER)
}

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "portfolio-discovery-test", version: "1.0.0" },
  },
})

// `fetch` does not let a caller replace Host. A POST is a well-formed initialize.
const requestAsForeignHost = (url: string, method: "GET" | "POST") =>
  new Promise<{ status: number | undefined; challenge: string | undefined; body: string }>(
    (resolve, reject) => {
      const headers = {
        ...FOREIGN_HEADERS,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      }
      request(url, { method, headers, agent: false }, (response) => {
        let body = ""
        response.setEncoding("utf8")
        response.on("data", (chunk: string) => {
          body += chunk
        })
        response.on("error", reject)
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            challenge: response.headers["www-authenticate"],
            body,
          })
        )
      })
        .on("error", reject)
        .end(method === "POST" ? INITIALIZE : undefined)
    }
  )

// A public native client registered beforehand. It has no secret, no refresh grant, no scope of its
// own, no cached discovery and no way to save a registration: the rest must come from the server.
const createNativeClient = () => {
  const redirects: URL[] = []
  const provider: OAuthClientProvider = {
    redirectUrl: REDIRECT_URI,
    clientMetadata: {
      client_name: "Test native client",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    state: () => STATE,
    clientInformation: () => ({ client_id: CLIENT_ID }),
    tokens: () => undefined,
    saveTokens: () => {
      throw new Error("Discovery must not issue a token")
    },
    saveCodeVerifier: () => undefined,
    codeVerifier: () => {
      throw new Error("Discovery must not exchange a code")
    },
    redirectToAuthorization: (url) => {
      redirects.push(url)
    },
  }
  return { provider, redirects }
}

const initializeHeaderLines = (url: string, lines: string[]) => [
  ...["Host", new URL(url).host],
  ...["Accept", "application/json, text/event-stream"],
  ...["Content-Type", "application/json"],
  ...["Content-Length", String(Buffer.byteLength(INITIALIZE))],
  ...lines,
]

// An initialize with these header lines as they are: an object would keep one line per name.
const postHeaderLines = (url: string, lines: string[]) =>
  new Promise<{
    status: number | undefined
    headers: IncomingHttpHeaders
    trailers: IncomingHttpHeaders
    body: string
  }>((resolve, reject) => {
    const headers = initializeHeaderLines(url, lines)
    request(url, { method: "POST", headers, agent: false }, (response) => {
      let body = ""
      response.setEncoding("utf8")
      response.on("data", (chunk: string) => {
        body += chunk
      })
      response.on("error", reject)
      response.on("end", () =>
        resolve({
          status: response.statusCode,
          headers: response.headers,
          trailers: response.trailers,
          body,
        })
      )
    })
      .on("error", reject)
      .end(INITIALIZE)
  })

// The whole answer to INITIALIZE when it opened a session.
const INITIALIZED_BODY = {
  jsonrpc: "2.0",
  id: 1,
  result: {
    protocolVersion: "2025-11-25",
    capabilities: { tools: { listChanged: false } },
    serverInfo: SERVER_INFO,
  },
}
const expectOpened = (
  {
    status,
    headers,
    body,
  }: { status: number | undefined; headers: NodeJS.Dict<string | string[]>; body: string },
  sessionId: string
) => {
  expect(status).toBe(200)
  expect(headers["mcp-session-id"]).toBe(sessionId)
  expect(headers["cache-control"]).toBe("no-store")
  expect(headers["content-type"]).toBe("application/json")
  expect(headers["content-length"]).toBe(String(Buffer.byteLength(body)))
  expect(headers["www-authenticate"]).toBeUndefined()
  expect(JSON.parse(body)).toStrictEqual(INITIALIZED_BODY)
}

// A list of headers at the limit of its count reaches the route, which cannot tell it from a cut one.
const expectRefusedByRoute = ({
  status,
  headers,
  body,
}: Awaited<ReturnType<typeof postHeaderLines>>) => {
  expect(status).toBe(431)
  expect(headers["cache-control"]).toBe("no-store")
  expect(headers["content-length"]).toBe("0")
  expect(headers["www-authenticate"]).toBeUndefined()
  expect(body).toBe("")
  expect(JSON.stringify(headers)).not.toContain("synthetic-")
}

// Beyond the limit, the parser of Node 26.15.1 refuses the request before any hook, and the listener
// answers. A parser that cuts the list instead still hands it over, and then the route refuses it.
const PARSER_REFUSES_EXCESS =
  process.versions.node.localeCompare("26.15.1", "en", { numeric: true }) >= 0
const expectExcessRefused = (
  response: Awaited<ReturnType<typeof postHeaderLines>>,
  reachedRoute: boolean
) => {
  if (PARSER_REFUSES_EXCESS) expect(reachedRoute).toBe(false)
  if (reachedRoute) return expectRefusedByRoute(response)
  const { status, headers, body } = response
  expect(status).toBe(431)
  // The answer is the one of Fastify, and has nothing of the route.
  expect(JSON.parse(body)).toMatchObject({ statusCode: 431 })
  expect(headers["cache-control"]).toBeUndefined()
  expect(headers["www-authenticate"]).toBeUndefined()
  expect(headers["mcp-session-id"]).toBeUndefined()
  expect(JSON.stringify(headers) + body).not.toContain("synthetic-")
}

// The whole header is the contract of the Portfolio. It does not rely on how the SDK reads it: a
// search for the parameter also finds a prefixed, repeated or quoted name.
const isPortfolioChallenge = (header: string | null | undefined, resourceMetadata: string) =>
  header === `Bearer resource_metadata="${resourceMetadata}"`

const authorizeTestClient: AuthorizationResolver = async () => ({
  kind: "authorized",
  reference: "test-reference",
  authorizationId: "test-authorization-id",
  organizationId: "test-organization",
  subjectId: "test-subject",
  clientId: CLIENT_ID,
  expiresAt: new Date("2099-01-01T00:00:00.000Z"),
})

describe("MCP HTTP/1 header count (C04)", () => {
  it("uses the count limit of the listener that accepted the connection", async () => {
    const secondary = createServer()
    secondary.maxHeadersCount = 7
    onTestFinished(() => closeListener(secondary))
    const authorize = vi.fn(authorizeTestClient)
    const observed: { secondary: boolean; count: number }[] = []
    const { store, opened } = createSessions()
    const primaryOrigin = await startIsolatedServer(authorize, store, undefined, (app) => {
      app.server.maxHeadersCount = 0
      // Both listeners dispatch to the exact same Fastify HTTP handler, as with multiple bindings.
      secondary.on("request", app.routing)
      app.addHook("onRequest", async ({ raw }) => {
        observed.push({
          secondary: raw.socket.server === secondary,
          count: raw.rawHeaders.length / 2,
        })
      })
    })
    const secondaryOrigin = await listen(secondary)
    const primaryUrl = `${primaryOrigin}/mcp/portfolio`
    const secondaryUrl = `${secondaryOrigin}/mcp/portfolio`
    const complete = ["Connection", "close", "Authorization", "Bearer synthetic-valid"]
    const capped = [...complete, "X-Test-Fill", "synthetic-padding"]

    const refused = await postHeaderLines(secondaryUrl, capped)

    expect(refused.status).toBe(431)
    expect(refused.headers["cache-control"]).toBe("no-store")
    expect(refused.headers["content-length"]).toBe("0")
    expect(refused.headers["www-authenticate"]).toBeUndefined()
    expect(refused.body).toBe("")
    expect(JSON.stringify(refused.headers)).not.toContain("synthetic-")
    expect(authorize).not.toHaveBeenCalled()
    expect(opened()).toEqual([])

    expectOpened(await postHeaderLines(secondaryUrl, complete), "session-1")
    expectOpened(await postHeaderLines(primaryUrl, capped), "session-2")
    expect(authorize).toHaveBeenCalledTimes(2)
    expect(observed).toEqual([
      { secondary: true, count: 7 },
      { secondary: true, count: 6 },
      { secondary: false, count: 7 },
    ])
  })

  it("refuses a possibly truncated list without relying on the headers that survived", async () => {
    let now = 1_000
    const limits = LIMITS
    // Let the monotonic clock pass the deadline without delivering the alarm.
    const arrivals = createArrivals({ now: () => now, alarm: () => () => {} })
    const received: { count: number; authorizations: number; origin: boolean }[] = []
    const authorize = vi.fn(authorizeTestClient)
    const { store, opened } = createSessions()
    const origin = await startIsolatedServer(
      authorize,
      store,
      limits,
      (app) => {
        app.server.maxHeadersCount = 7
        app.addHook("onRequest", async ({ raw, routeOptions }) => {
          if (routeOptions.url !== "/mcp/portfolio") return
          received.push({
            count: raw.rawHeaders.length / 2,
            authorizations: raw.rawHeaders.filter(
              (name, index) => index % 2 === 0 && name.toLowerCase() === "authorization"
            ).length,
            origin: raw.headers.origin !== undefined,
          })
          if (raw.url?.endsWith("?case=synthetic-deadline")) now += limits.requestMs
        })
        app.post("/sibling", async () => "sibling response")
      },
      arrivals
    )
    // postHeaderLines sends four fields before these; Connection is explicit to fix the count.
    const complete = ["Connection", "close", "Authorization", "Bearer synthetic-valid"]
    const saturated = [...complete, "X-Test-Fill", "synthetic-padding"]
    const url = `${origin}/mcp/portfolio`
    // What does not fit is what would change the answer.
    const duplicate = await postHeaderLines(url, [
      ...saturated,
      "AUTHORIZATION",
      "Bearer synthetic-repeat",
    ])
    const withOrigin = await postHeaderLines(url, [
      ...saturated,
      "Origin",
      "https://synthetic-origin.invalid",
    ])
    const reachedRoute = received.length > 0
    const exact = await postHeaderLines(url, saturated)
    const expired = await postHeaderLines(`${url}?case=synthetic-deadline`, saturated)

    // Both excesses went the same way, and a cut list looks just like a whole one at the limit.
    const full = { count: 7, authorizations: 1, origin: false }
    expect(received).toEqual([...(reachedRoute ? [full, full] : []), full, full])
    expectExcessRefused(duplicate, reachedRoute)
    expectExcessRefused(withOrigin, reachedRoute)
    expectRefusedByRoute(exact)
    expect(expired.status).toBe(503)
    expect(expired.headers["cache-control"]).toBe("no-store")
    expect(expired.headers["content-length"]).toBe("0")
    expect(expired.headers["www-authenticate"]).toBeUndefined()
    expect(expired.body).toBe("")
    expect(JSON.stringify(expired.headers)).not.toContain("synthetic-")
    expect(authorize).not.toHaveBeenCalled()
    expect(opened()).toEqual([])

    expectOpened(await postHeaderLines(url, complete), "session-1")
    expect(received.at(-1)).toEqual({ count: 6, authorizations: 1, origin: false })
    expect(authorize).toHaveBeenCalledTimes(1)
    const sibling = await postHeaderLines(`${origin}/sibling`, saturated)
    expect(sibling.status).toBe(200)
    expect(sibling.body).toBe("sibling response")
  })

  it("observes the default Node HTTP/1 count limit below the byte limit", async () => {
    const authorize = vi.fn(authorizeTestClient)
    const received: { count: number; authorizations: number; origin: boolean }[] = []
    const { store, opened } = createSessions()
    const origin = await startIsolatedServer(authorize, store, undefined, (app) => {
      expect(app.server.maxHeadersCount).toBeNull()
      app.addHook("onRequest", async ({ raw }) => {
        received.push({
          count: raw.rawHeaders.length / 2,
          authorizations: raw.rawHeaders.filter(
            (name, index) => index % 2 === 0 && name.toLowerCase() === "authorization"
          ).length,
          origin: raw.headers.origin !== undefined,
        })
      })
    })

    const url = `${origin}/mcp/portfolio`
    // An explicit Connection keeps the client from adding a field. Repeating a short field keeps
    // even the full requests (including the lines in excess) below the parser's byte limit, so that
    // only their count can refuse them.
    const bearer = ["Connection", "close", "Authorization", "Bearer synthetic-valid"]
    const baseCount = initializeHeaderLines(url, bearer).length / 2
    const padding = Array.from({ length: 2_000 - baseCount }, () => ["X", "y"]).flat()
    const atLimit = [...bearer, ...padding]
    const underLimit = atLimit.slice(0, -2)
    const send = (lines: string[]) => {
      const headers = initializeHeaderLines(url, lines)
      const requestLines = [`POST ${new URL(url).pathname} HTTP/1.1`]
      for (let i = 0; i < headers.length; i += 2) {
        requestLines.push(`${headers[i]}: ${headers[i + 1]}`)
      }
      expect(Buffer.byteLength([...requestLines, "", INITIALIZE].join("\r\n"))).toBeLessThan(
        maxHeaderSize
      )
      return postHeaderLines(url, lines)
    }

    const capped = { count: 2_000, authorizations: 1, origin: false }
    expectRefusedByRoute(await send(atLimit))
    expect(received).toEqual([capped])

    const duplicate = await send([...atLimit, "AUTHORIZATION", "Bearer synthetic-repeat"])
    const withOrigin = await send([...atLimit, "Origin", "https://synthetic-origin.invalid"])
    const reachedRoute = received.length > 1
    expect(received).toEqual([capped, ...(reachedRoute ? [capped, capped] : [])])
    expectExcessRefused(duplicate, reachedRoute)
    expectExcessRefused(withOrigin, reachedRoute)
    expect(authorize).not.toHaveBeenCalled()
    expect(opened()).toEqual([])

    expectOpened(await send(underLimit), "session-1")
    expect(received.at(-1)).toEqual({ count: 1_999, authorizations: 1, origin: false })
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({ token: "synthetic-valid", resource: url })
    )
  })
})

describe("MCP HTTP/1 framing boundary (C04)", () => {
  it.each(["reading body", "late hook"] as const)(
    "writes the queued deadline response in HTTP order with %s",
    async (mode) => {
      const releaseFirst = Promise.withResolvers<void>()
      const late = Promise.withResolvers<void>()
      const changed = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<{ input: IncomingMessage; output: ServerResponse }>()
      onTestFinished(() => {
        late.resolve()
        releaseFirst.resolve()
      })
      let now = 1_000
      const limits = LIMITS
      const deadline = now + limits.requestMs
      const expire = Promise.withResolvers<() => void>()
      const completions: (number | null)[] = []
      const responses: number[] = []
      const host = createMcpHttp1Host(
        {
          now: () => now,
          alarm: (at, run) => {
            if (at === deadline) expire.resolve(run)
            return () => {}
          },
        },
        (status) => completions.push(status)
      )
      const origin = await startIsolatedServer(
        authorizeTestClient,
        undefined,
        limits,
        (app) => {
          app.get("/pipeline-first", async () => {
            await releaseFirst.promise
            return "sibling"
          })
          app.addHook("onRequest", async (request, reply) => {
            if (request.routeOptions.url !== "/mcp/portfolio") return
            entered.resolve({ input: request.raw, output: reply.raw })
            if (mode !== "late hook") return
            await late.promise
            reply.code(418).send("synthetic-private-late-body")
            changed.resolve()
          })
          app.addHook("onResponse", async (_request, reply) => {
            responses.push(reply.statusCode)
          })
        },
        undefined,
        host
      )
      const { host: authority, port } = new URL(origin)
      const socket = createConnection({ host: "127.0.0.1", port: Number(port) })
      onTestFinished(() => void socket.destroy())
      let wire = ""
      socket.setEncoding("latin1")
      socket.on("data", (part: string) => {
        wire += part
      })
      const ended = once(socket, "end").then(
        () => ({ error: undefined }),
        (error: unknown) => ({ error })
      )
      socket.write(
        [
          "GET /pipeline-first HTTP/1.1",
          `Host: ${authority}`,
          "",
          "POST /mcp/portfolio HTTP/1.1",
          `Host: ${authority}`,
          "Connection: close",
          "Authorization: Bearer synthetic-valid",
          "Accept: application/json, text/event-stream",
          "Content-Type: application/json",
          "Transfer-Encoding: chunked",
          "",
          "",
        ].join("\r\n")
      )
      try {
        const { input, output } = await entered.promise
        if (mode === "reading body") {
          await vi.waitFor(() => expect(input.listenerCount("data")).toBe(1))
          const chunk = once(input, "data")
          socket.write("1\r\nx\r\n")
          expect(await chunk).toEqual([Buffer.of(0x78)])
        }
        expect(input.complete).toBe(false)
        expect(output.socket).toBeNull()
        now = deadline
        const run = await expire.promise
        run()

        expect(input.listenerCount("data")).toBe(0)
        expect(output.writableEnded).toBe(true)
        expect(output.writableFinished).toBe(false)
        if (mode === "late hook") {
          late.resolve()
          await changed.promise
          expect(output.statusCode).toBe(418)
          expect(output.writableFinished).toBe(false)
        }
        expect(wire).toBe("")
        expect(responses).toEqual([])
        expect(completions).toEqual([])

        releaseFirst.resolve()
        expect((await ended).error).toBeUndefined()
        expect(wire.match(/HTTP\/1\.1 \d{3}/g)).toEqual(["HTTP/1.1 200", "HTTP/1.1 503"])
        expect(wire).toMatch(/\r\n\r\nsiblingHTTP\/1\.1 503 /)
        const [headers, ...body] = wire.slice(wire.indexOf("HTTP/1.1 503")).split("\r\n\r\n")
        expect(headers).toMatch(/\r\ncache-control: no-store(?:\r\n|$)/i)
        expect(headers).toMatch(/\r\ncontent-length: 0(?:\r\n|$)/i)
        expect(body).toEqual([""])
        expect(wire).not.toMatch(/www-authenticate|synthetic-private/i)
        expect(responses).toEqual([200, 503])
        expect(completions).toEqual([503])
      } finally {
        late.resolve()
        releaseFirst.resolve()
        socket.destroy()
      }
    }
  )

  it.each(["primary", "secondary"] as const)(
    "owns a parser error after the MCP reader starts on the %s listener",
    async (listener) => {
      const completions: (number | null)[] = []
      const host = createMcpHttp1Host(
        { now: () => 1_000, alarm: () => () => {} },
        (status) => completions.push(status)
      )
      const secondary = createServer()
      const started = Promise.withResolvers<IncomingMessage>()
      const observed: number[] = []
      onTestFinished(() => closeListener(secondary))
      const primary = await startIsolatedServer(
        authorizeTestClient,
        undefined,
        undefined,
        (app) => {
          app.addHook("onRequest", async (request) => {
            if (request.routeOptions.url === "/mcp/portfolio") started.resolve(request.raw)
          })
          app.addHook("onResponse", async (request, reply) => {
            if (request.routeOptions.url === "/mcp/portfolio") observed.push(reply.statusCode)
          })
          secondary.on("request", (input, output) => {
            host.track(input)
            app.routing(input, output)
          })
          secondary.on("clientError", host.clientErrorHandler(fixtureClientError(false)))
        },
        undefined,
        host
      )
      const origin = listener === "primary" ? primary : await listen(secondary)
      const socket = createConnection({ host: "127.0.0.1", port: Number(new URL(origin).port) })
      onTestFinished(() => void socket.destroy())
      const wire = new Promise<string>((resolve, reject) => {
        let response = ""
        socket.setEncoding("latin1")
        socket.on("data", (part: string) => {
          response += part
        })
        socket.once("error", reject)
        socket.once("end", () => resolve(response))
      }).then(
        (response) => ({ response, error: undefined }),
        (error: unknown) => ({ response: "", error })
      )

      socket.write(
        [
          "POST /mcp/portfolio?query=synthetic-private-url HTTP/1.1",
          `Host: ${new URL(origin).host}`,
          "Authorization: Bearer synthetic-valid",
          "Accept: application/json, text/event-stream",
          "Content-Type: application/json",
          "Transfer-Encoding: chunked",
          "",
          "",
        ].join("\r\n")
      )
      const input = await started.promise
      await vi.waitFor(() => expect(input.listenerCount("data")).toBe(1))
      const firstByte = Promise.withResolvers<Buffer>()
      input.once("data", firstByte.resolve)
      socket.write("1\r\nx\r\n")
      expect(await firstByte.promise).toEqual(Buffer.of(0x78))
      expect(input.complete).toBe(false)
      socket.write("?\r\n")

      const { response, error } = await wire
      expect(error).toBeUndefined()
      expect(response).toMatch(/^HTTP\/1\.1 400 /)
      expect(response.match(/HTTP\/1\.1 /g)).toHaveLength(1)
      expect(response).toMatch(/\r\ncache-control: no-store\r\n/i)
      expect(response).toMatch(/\r\ncontent-length: 0\r\n/i)
      expect(response).toMatch(/\r\nconnection: close\r\n/i)
      expect(response).toMatch(/\r\n\r\n$/)
      expect(response).not.toContain("synthetic-private")
      expect(observed).toEqual([400])
      expect(completions).toEqual([400])
      expect(input.listenerCount("data")).toBe(0)

      const beforeHooks = await postHeaderLines(`${origin}/mcp/portfolio`, [
        "Content-Length",
        String(Buffer.byteLength(INITIALIZE)),
      ])
      expect(beforeHooks.status).toBe(400)
      expect(beforeHooks.headers["cache-control"]).toBeUndefined()
      expect(observed).toEqual([400])
      expect(completions).toEqual([400])
    }
  )

  it.each([
    ["primary", 400],
    ["primary", 401],
    ["primary", 503],
    ["secondary", 401],
  ])(
    "answers a malformed first chunk of an admitted DELETE on the %s listener with %s",
    async (listener, status) => {
      let monotonic = 1_000
      let wall = new Date("2026-01-01T00:00:00.000Z")
      const completions: (number | null)[] = []
      const host = createMcpHttp1Host({ now: () => monotonic, alarm: () => () => {} }, (written) =>
        completions.push(written)
      )
      const secondary = createServer()
      onTestFinished(() => closeListener(secondary))
      const started = Promise.withResolvers<IncomingMessage>()
      const observed: number[] = []
      const authorize = vi.fn(authorizeTestClient)
      const sessionCall = vi.fn(unused)
      const primary = await startIsolatedServer(
        authorize,
        { open: sessionCall, find: sessionCall, markReady: sessionCall, close: sessionCall },
        undefined,
        (app) => {
          app.addHook("onRequest", async (request) => started.resolve(request.raw))
          app.addHook("onResponse", async (_request, reply) => {
            observed.push(reply.statusCode)
          })
          secondary.on("request", (input, output) => {
            host.track(input)
            app.routing(input, output)
          })
          secondary.on("clientError", host.clientErrorHandler(fixtureClientError(false)))
        },
        undefined,
        host,
        { now: () => wall }
      )
      const origin = listener === "primary" ? primary : await listen(secondary)
      const { host: authority, port } = new URL(origin)
      const socket = createConnection({ host: "127.0.0.1", port: Number(port) })
      onTestFinished(() => void socket.destroy())
      let wire = ""
      socket.setEncoding("latin1")
      socket.on("data", (part: string) => {
        wire += part
      })
      const ended = once(socket, "end").then(
        () => undefined,
        (error: unknown) => error
      )
      socket.write(
        [
          "DELETE /mcp/portfolio?query=synthetic-private-url HTTP/1.1",
          `Host: ${authority}`,
          "Authorization: Bearer synthetic-valid",
          "Mcp-Session-Id: synthetic-private-session",
          "MCP-Protocol-Version: 2025-11-25",
          "Transfer-Encoding: chunked",
          "",
          "",
        ].join("\r\n")
      )
      const input = await started.promise
      // The reader only starts once the resolver has admitted the request.
      await vi.waitFor(() => expect(input.listenerCount("data")).toBe(1))
      expect(input.complete).toBe(false)
      if (status !== 400) wall = new Date("2099-01-01T00:00:00.000Z")
      if (status === 503) monotonic += 1_750

      socket.write("?\r\n")

      expect(await ended).toBeUndefined()
      expect(wire.match(/HTTP\/1\.1 \d{3}/g)).toEqual([`HTTP/1.1 ${status}`])
      const [headers, ...body] = wire.split("\r\n\r\n")
      expect(headers).toMatch(/\r\ncache-control: no-store(?:\r\n|$)/i)
      expect(headers).toMatch(/\r\ncontent-length: 0(?:\r\n|$)/i)
      expect(headers).toMatch(/\r\nconnection: close(?:\r\n|$)/i)
      expect(headers).not.toMatch(/\r\nallow:/i)
      const challenge = /\r\nwww-authenticate: ([^\r]*)/i.exec(headers!)?.[1]
      // The resource is the configured one, also when the other listener answers.
      expect(challenge).toBe(
        status === 401
          ? `Bearer error="invalid_token", resource_metadata="${primary}/.well-known/oauth-protected-resource/mcp/portfolio"`
          : undefined
      )
      expect(body).toEqual([""])
      expect(wire).not.toContain("synthetic-private")
      expect(observed).toEqual([status])
      expect(completions).toEqual([status])
      expect(input.listenerCount("data")).toBe(0)
      expect(authorize).toHaveBeenCalledTimes(1)
      expect(sessionCall).not.toHaveBeenCalled()
    }
  )

  it("returns 413 before the final chunk and leaves the sibling route available", async () => {
    const observed: number[] = []
    const origin = await startIsolatedServer(authorizeTestClient, undefined, undefined, (app) => {
      app.addHook("onResponse", async (request, reply) => {
        if (request.routeOptions.url === "/mcp/portfolio") observed.push(reply.statusCode)
      })
      app.post("/sibling", async () => "sibling response")
    })
    const client = request(`${origin}/mcp/portfolio`, {
      method: "POST",
      agent: false,
      headers: {
        authorization: "Bearer synthetic-valid",
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "transfer-encoding": "chunked",
      },
    })
    onTestFinished(() => void client.destroy())
    const done = new Promise<{
      status: number | undefined
      headers: IncomingHttpHeaders
      body: string
    }>((resolve, reject) => {
      client.once("error", reject)
      client.once("response", (response) => {
        let body = ""
        response.setEncoding("utf8")
        response.on("data", (part: string) => {
          body += part
        })
        response.once("error", reject)
        response.once("end", () =>
          resolve({ status: response.statusCode, headers: response.headers, body })
        )
      })
    })

    try {
      client.write(Buffer.alloc(16_385))
      const response = await done
      expect(client.writableEnded).toBe(false)
      expect(response.status).toBe(413)
      expect(response.headers["cache-control"]).toBe("no-store")
      expect(response.headers["content-length"]).toBe("0")
      expect(response.headers["www-authenticate"]).toBeUndefined()
      expect(response.body).toBe("")
    } finally {
      client.destroy()
    }

    const sibling = await postHeaderLines(`${origin}/sibling`, [])
    expect(sibling.status).toBe(200)
    expect(sibling.body).toBe("sibling response")
    expect(observed).toEqual([413])
  })

  it("opens a session for a POST whose media headers were set by StreamableHTTPClientTransport", async () => {
    const token = "synthetic-valid"
    const authorize = vi.fn<AuthorizationResolver>(async (input) =>
      input.token === token ? authorizeTestClient(input) : { kind: "unauthenticated" }
    )
    const { store, opened } = createSessions()
    const open = vi.spyOn(store, "open")
    const sessionCall = vi.fn(unused)
    const observed: {
      method: string
      accept: string | undefined
      contentType: string | undefined
    }[] = []
    const origin = await startIsolatedServer(
      authorize,
      { open: store.open, find: sessionCall, markReady: sessionCall, close: sessionCall },
      undefined,
      (app) => {
        app.addHook("onRequest", async (request) => {
          observed.push({
            method: request.method,
            accept: request.headers.accept,
            contentType: request.headers["content-type"],
          })
        })
      }
    )
    const resource = `${origin}/mcp/portfolio`
    const exchanges: Exchange[] = []
    const transport = new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (url, init) => {
        if (String(url) !== resource || init?.method !== "POST") {
          throw new Error("The SDK may only send the POST to the test resource")
        }
        const response = await fetch(url, { ...init, redirect: "manual" })
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel()
          throw new Error("The test follows no redirect")
        }
        exchanges.push({ url: String(url), method: init.method, response: response.clone() })
        return response
      },
    })
    onTestFinished(() => transport.close())

    await transport.start()
    await transport.send(JSON.parse(INITIALIZE))

    expect(exchanges.map(({ method, url, response }) => [method, url, response.status])).toEqual([
      ["POST", resource, 200],
    ])
    const response = exchanges[0]!.response
    const headers = Object.fromEntries(response.headers)
    expectOpened({ status: response.status, headers, body: await response.text() }, "session-1")
    expect(observed).toEqual([
      { method: "POST", accept: "application/json, text/event-stream", contentType: "application/json" },
    ])
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ token, resource }))
    expect(open).toHaveBeenCalledTimes(1)
    expect(opened()).toMatchObject([{ binding: { resource, clientId: CLIENT_ID }, ready: false }])
    expect(sessionCall).not.toHaveBeenCalled()
    expect(transport.sessionId).toBe("session-1")
  })

  it.each(["answered", "dropped"] as const)(
    "opens no session before the turn of a pipelined initialize that is %s",
    async (ending) => {
      const releaseFirst = Promise.withResolvers<void>()
      onTestFinished(() => releaseFirst.resolve())
      const queued = Promise.withResolvers<ServerResponse>()
      const { store, opened } = createSessions()
      const open = vi.spyOn(store, "open")
      const origin = await startIsolatedServer(authorizeTestClient, store, undefined, (app) => {
        app.get("/pipeline-first", async () => {
          await releaseFirst.promise
          return "sibling"
        })
        app.addHook("onRequest", async (request, reply) => {
          if (request.routeOptions.url === "/mcp/portfolio") queued.resolve(reply.raw)
        })
      })
      const { host: authority, port } = new URL(origin)
      const socket = createConnection({ host: "127.0.0.1", port: Number(port) })
      onTestFinished(() => void socket.destroy())
      let wire = ""
      socket.setEncoding("latin1")
      socket.on("data", (part: string) => {
        wire += part
      })
      const ended = once(socket, "close")
      socket.write(
        [
          "GET /pipeline-first HTTP/1.1",
          `Host: ${authority}`,
          "",
          "POST /mcp/portfolio HTTP/1.1",
          `Host: ${authority}`,
          "Connection: close",
          "Authorization: Bearer synthetic-valid",
          "Accept: application/json, text/event-stream",
          "Content-Type: application/json",
          `Content-Length: ${Buffer.byteLength(INITIALIZE)}`,
          "",
          INITIALIZE,
        ].join("\r\n")
      )
      const output = await queued.promise
      // Only the turn is missing by then.
      await vi.waitFor(() => expect(output.listenerCount("socket")).toBe(1))
      expect(output.socket).toBeNull()
      expect(open).not.toHaveBeenCalled()

      if (ending === "dropped") {
        socket.destroy()
        await vi.waitFor(() => expect(output.destroyed).toBe(true))
      }
      releaseFirst.resolve()
      await ended

      if (ending === "dropped") {
        expect(wire).toBe("")
        expect(open).not.toHaveBeenCalled()
        expect(opened()).toEqual([])
        return
      }
      expect(wire.match(/HTTP\/1\.1 \d{3}/g)).toEqual(["HTTP/1.1 200", "HTTP/1.1 200"])
      const answer = wire.slice(wire.lastIndexOf("HTTP/1.1 200"))
      expect(answer).toMatch(/\r\nmcp-session-id: session-1\r\n/i)
      expect(JSON.parse(answer.slice(answer.indexOf("\r\n\r\n")))).toStrictEqual(INITIALIZED_BODY)
      expect(open).toHaveBeenCalledTimes(1)
      expect(opened()).toHaveLength(1)
    }
  )

  it("distinguishes a rejection by the Node parser from a rejection by the route", async () => {
    const authorize = vi.fn(authorizeTestClient)
    const observed = vi.fn()
    const origin = await startIsolatedServer(authorize, undefined, undefined, (app) => {
      app.addHook("onRequest", async () => {
        observed()
      })
    })
    const url = `${origin}/mcp/portfolio`
    const bearer = ["Authorization", "Bearer synthetic-valid"]

    const native = await postHeaderLines(url, [
      ...bearer,
      "Content-Length",
      String(Buffer.byteLength(INITIALIZE)),
    ])
    expect(native.status).toBe(400)
    expect(native.headers["cache-control"]).toBeUndefined()
    expect(observed).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()

    const media = await postHeaderLines(url, [...bearer, "Content-Type", "application/json"])
    expect(media.status).toBe(415)
    expect(media.headers["cache-control"]).toBe("no-store")
    expect(media.headers["www-authenticate"]).toBeUndefined()
    expect(media.body).toBe("")
    expect(observed).toHaveBeenCalledTimes(1)
    expect(authorize).toHaveBeenCalledTimes(1)
  })
})

describe("MCP authorization discovery (C03a)", () => {
  it("sends a finite challenge over HTTP while a sibling can still stream and send trailers", async () => {
    const hooks: string[] = []
    const events: { path: string | undefined; status: number }[] = []
    const origin = await startIsolatedServer(undefined, undefined, undefined, (app) => {
      app.addHook("onRequest", async (request, reply) => {
        reply.trailer("server-timing", async () => {
          hooks.push(`trailer ${request.routeOptions.url}`)
          return "sibling;dur=1"
        })
      })
      app.addHook("onSend", async (request) => {
        hooks.push(`stream ${request.routeOptions.url}`)
        return Readable.from(["sibling stream"])
      })
      app.addHook("onResponse", async (request, reply) => {
        events.push({ path: request.routeOptions.url, status: reply.statusCode })
      })
      app.post("/sibling", async () => "a normal response")
    })

    const sibling = await postHeaderLines(`${origin}/sibling`, [])
    expect(sibling.body).toBe("sibling stream")
    expect(sibling.trailers["server-timing"]).toBe("sibling;dur=1")

    const admission = await postHeaderLines(`${origin}/mcp/portfolio?source=synthetic-query`, [])

    expect(admission.status).toBe(401)
    expect(admission.headers["www-authenticate"]).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp/portfolio"`
    )
    expect(admission.headers["cache-control"]).toBe("no-store")
    expect(admission.headers["content-length"]).toBe("0")
    expect(admission.headers["transfer-encoding"]).toBeUndefined()
    expect(admission.headers.trailer).toBeUndefined()
    expect(admission.trailers).toEqual({})
    expect(admission.body).toBe("")
    expect(hooks).toEqual(["stream /sibling", "trailer /sibling"])
    expect(events).toEqual([
      { path: "/sibling", status: 200 },
      { path: "/mcp/portfolio", status: 401 },
    ])
  })

  it("leads a registered native client from the 401 to an S256 request for the exact resource", async () => {
    const origin = await startIsolatedServer()
    const resource = `${origin}/mcp/portfolio`
    const resourceMetadata = `${origin}/.well-known/oauth-protected-resource/mcp/portfolio`
    const issuerMetadata = `${origin}/.well-known/oauth-authorization-server`

    const exchanges: Exchange[] = []
    const refused: string[] = []
    const { provider, redirects } = createNativeClient()
    const client = new Client({ name: "portfolio-discovery-test", version: "1.0.0" })
    onTestFinished(() => client.close())
    const transport = new StreamableHTTPClientTransport(new URL(resource), {
      authProvider: provider,
      // Observes without changing any response. Wrong metadata or a redirect cannot leave the server
      // of this test: other origins and every redirect are refused.
      fetch: async (url, init) => {
        if (new URL(url).origin !== origin) {
          refused.push(String(url))
          throw new Error("The request left the origin of the test")
        }
        const response = await fetch(url, { ...init, redirect: "manual" })
        exchanges.push({
          method: init?.method ?? "GET",
          url: String(url),
          response: response.clone(),
        })
        // Not even to the same origin: the SDK would follow a redirect that it got back.
        if (response.status >= 300 && response.status < 400) {
          refused.push(String(url))
          throw new Error("The test follows no redirect")
        }
        return response
      },
    })

    const failure: unknown = await client.connect(transport).then(
      () => undefined,
      (error: unknown) => error
    )

    // The whole list also excludes a client registration and the SDK fallbacks for absent metadata.
    expect(
      exchanges.map(({ method, url, response }) => ({ method, url, status: response.status }))
    ).toEqual([
      { method: "POST", url: resource, status: 401 },
      { method: "GET", url: resourceMetadata, status: 200 },
      { method: "GET", url: issuerMetadata, status: 200 },
    ])
    expect(refused).toEqual([])
    expect(failure).toBeInstanceOf(UnauthorizedError)
    const [challenge, protectedResource, issuer] = exchanges.map(({ response }) => response)

    expect(
      isPortfolioChallenge(challenge?.headers.get("www-authenticate"), resourceMetadata)
    ).toBe(true)
    expect(challenge?.headers.get("cache-control")).toBe("no-store")

    // The SDK accepts metadata without code_challenge_methods_supported, so S256 is checked here.
    expectClosedMetadata(origin, await protectedResource?.json(), await issuer?.json())

    expect(redirects).toHaveLength(1)
    const authorization = redirects[0]!
    expect(`${authorization.origin}${authorization.pathname}`).toBe(`${origin}/oauth/authorize`)
    expect([...authorization.searchParams].sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ["client_id", CLIENT_ID],
      ["code_challenge", expect.stringMatching(/^[\w-]{43}$/)],
      ["code_challenge_method", "S256"],
      ["redirect_uri", REDIRECT_URI],
      ["resource", resource],
      ["response_type", "code"],
      ["scope", SCOPE],
      ["state", STATE],
    ])
  })

  it("keeps the configured origin when Host and the forwarded headers say otherwise", async () => {
    const origin = await startIsolatedServer()
    const resourceMetadata = `${origin}/.well-known/oauth-protected-resource/mcp/portfolio`

    const [challenged, protectedResource, issuer] = await Promise.all([
      requestAsForeignHost(`${origin}/mcp/portfolio`, "POST"),
      requestAsForeignHost(resourceMetadata, "GET"),
      requestAsForeignHost(`${origin}/.well-known/oauth-authorization-server`, "GET"),
    ])

    expect([challenged.status, protectedResource.status, issuer.status]).toEqual([401, 200, 200])
    expect(isPortfolioChallenge(challenged.challenge, resourceMetadata)).toBe(true)
    expectClosedMetadata(origin, JSON.parse(protectedResource.body), JSON.parse(issuer.body))
  })

  it.each<[string, string[]]>([
    [
      "the same line twice",
      ["Authorization", "Bearer synthetic-a", "Authorization", "Bearer synthetic-a"],
    ],
    [
      "two different tokens",
      ["Authorization", "Bearer synthetic-a", "Authorization", "Bearer synthetic-b"],
    ],
    [
      "two casings",
      ["authorization", "Bearer synthetic-a", "AUTHORIZATION", "Bearer synthetic-b"],
    ],
  ])("never resolves Authorization sent as %s", async (_case, lines) => {
    const calls: string[] = []
    const record = async (): Promise<never> => {
      calls.push("called")
      throw new Error("Nothing may be called")
    }
    const origin = await startIsolatedServer(record, {
      open: record,
      find: record,
      markReady: record,
      close: record,
    })

    const response = await postHeaderLines(`${origin}/mcp/portfolio`, lines)

    expect(response.status).toBe(401)
    expect(response.headers["www-authenticate"]).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp/portfolio"`
    )
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers).not.toHaveProperty("mcp-session-id")
    expect(response.body).toBe("")
    expect(calls).toEqual([])
  })

  // The control of the test above: one line, in any casing, reaches the resolver.
  it("resolves a single Authorization line sent in capitals", async () => {
    const tokens: string[] = []
    const origin = await startIsolatedServer(async ({ token }) => {
      tokens.push(token)
      return { kind: "unauthenticated" }
    })

    const response = await postHeaderLines(`${origin}/mcp/portfolio`, [
      "AUTHORIZATION",
      "Bearer synthetic-a",
    ])

    expect(response.status).toBe(401)
    expect(tokens).toEqual(["synthetic-a"])
  })

  it("closes an encoded form of the path that Fastify routes to the transport", async () => {
    const origin = await startIsolatedServer()

    const response = await postHeaderLines(`${origin}/mcp/%70ortfolio`, [
      "Authorization",
      "Bearer synthetic-a",
    ])

    expect(response.status).toBe(404)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers).not.toHaveProperty("www-authenticate")
  })

  // The limits are far away, so that only the disconnection can abort the signal.
  it("aborts the signal of the resolver when the client leaves", async () => {
    const asked = Promise.withResolvers<AbortSignal>()
    const origin = await startIsolatedServer(
      ({ signal }) => {
        asked.resolve(signal)
        return new Promise<never>(() => {})
      },
      undefined,
      { ...LIMITS, requestMs: 60_000, resolveMs: 60_000 }
    )
    const client = request(`${origin}/mcp/portfolio`, {
      method: "POST",
      agent: false,
      headers: { authorization: "Bearer synthetic-a", "content-type": "application/json" },
    })
    client.on("error", () => {})
    client.end(INITIALIZE)
    const signal = await asked.promise
    expect(signal.aborted).toBe(false)

    client.destroy()

    await vi.waitFor(() => expect(signal.aborted).toBe(true))
  })

  it("closes the listener of the test even when closing the application fails", async () => {
    const server = createServer()
    onTestFinished(() => void server.close())
    await listen(server)
    const failure = new Error("synthetic failure of a close hook")

    await expect(stopServer({ close: () => Promise.reject(failure) }, server)).rejects.toBe(failure)

    expect(server.listening).toBe(false)
  })

  const url = "http://127.0.0.1:43120/.well-known/oauth-protected-resource/mcp/portfolio"

  it.each([
    ["x_ prefix", `Bearer x_resource_metadata="${url}"`],
    ["x- prefix", `Bearer x-resource_metadata="${url}"`],
    ["repeated parameter", `Bearer resource_metadata="${url}", resource_metadata="${url}"`],
    [
      "conflicting repetition",
      `Bearer resource_metadata="${url}", resource_metadata="https://other.invalid/"`,
    ],
    ["name inside another value", `Bearer error_description="resource_metadata=${url} "`],
  ])("refuses a challenge with %s", (_case, header) => {
    expect(isPortfolioChallenge(header, url)).toBe(false)
  })
})
