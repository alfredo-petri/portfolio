import { getEventListeners } from "node:events"
import { createRequire } from "node:module"

import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server"
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { continueWithSdk, type SdkCall } from "./sdk-continuation.ts"
import * as sdkExchange from "./sdk-exchange.ts"
import { createMcpSdkServer, initializeWithSdk } from "./sdk-initialize.ts"

const RESOURCE = "https://portfolio.invalid/mcp/portfolio"
const SERVER_INFO = { name: "synthetic-portfolio", version: "0.0.0" }
const NAME = "synthetic-private"
const UNAVAILABLE = { error: { code: -32602, message: "Tool unavailable" } }

const PING: SdkCall = { id: 1, method: "ping" }
const LIST: SdkCall = { id: 1, method: "tools/list" }
const CALL: SdkCall = { id: 1, method: "tools/call", name: NAME }
const EXCHANGES: [string, SdkCall, object][] = [
  ["ping", PING, { result: {} }],
  ["tools/list", LIST, { result: { tools: [] } }],
  ["tools/call", CALL, UNAVAILABLE],
]
const METHODS: [string, SdkCall][] = EXCHANGES.map(([method, call]) => [method, call])

const transportOf = WebStandardStreamableHTTPServerTransport.prototype
const proceed = (call: SdkCall, signal = new AbortController().signal) =>
  continueWithSdk(RESOURCE, call, signal)

// A continuation keeps its server to itself. Only a test reaches it, as it connects.
const watchServers = (
  around: (server: McpServer, connect: () => Promise<void>) => Promise<void> = (_server, connect) =>
    connect()
) => {
  const servers: McpServer[] = []
  const original = McpServer.prototype.connect
  vi.spyOn(McpServer.prototype, "connect").mockImplementation(async function (
    this: McpServer,
    transport
  ) {
    servers.push(this)
    await around(this, () => original.call(this, transport))
  })
  return servers
}

// Leave time for promise reactions, without advancing a clock or waiting on a timer.
const checkpoint = async () => {
  for (let turn = 0; turn < 32; turn += 1) await Promise.resolve()
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("Isolated MCP SDK continuation (C04)", () => {
  it.each(EXCHANGES)("answers %s with no session and no output", async (method, call, outcome) => {
    const close = vi.fn()
    const servers = watchServers((server, connect) => {
      server.server.onclose = close
      return connect()
    })
    const handle = vi.spyOn(transportOf, "handleRequest")
    const send = vi.spyOn(transportOf, "send")
    const output = (["debug", "error", "info", "log", "warn"] as const).map((level) =>
      vi.spyOn(console, level)
    )
    const { signal } = new AbortController()

    const result = await proceed(call, signal)

    expect(result).toStrictEqual({
      kind: "answered",
      reply: { jsonrpc: "2.0", id: 1, ...outcome },
    })
    expect(handle).toHaveBeenCalledTimes(1)
    const [request, options] = handle.mock.calls[0]!
    expect(request.url).toBe(RESOURCE)
    expect(request.method).toBe("POST")
    expect(request.body).toBeNull()
    expect([...request.headers]).toEqual([
      ["accept", "application/json, text/event-stream"],
      ["content-type", "application/json"],
      ["mcp-protocol-version", "2025-11-25"],
    ])
    expect(options).toStrictEqual({
      parsedBody: {
        jsonrpc: "2.0",
        id: 1,
        method,
        ...(method === "tools/call" && { params: { name: NAME } }),
      },
    })
    expect((await handle.mock.results[0]!.value).headers.has("mcp-session-id")).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(servers.map((server) => server.isConnected())).toEqual([false])
    expect(getEventListeners(signal, "abort")).toEqual([])
    for (const write of output) expect(write).not.toHaveBeenCalled()
  })

  it.each(EXCHANGES)("keeps the exact ID of %s", async (_method, call, outcome) => {
    for (const id of ["", "1", "sintético-☃", 0, -1, Number.MAX_SAFE_INTEGER, -(2 ** 53 - 1)]) {
      expect(await proceed({ ...call, id })).toStrictEqual({
        kind: "answered",
        reply: { jsonrpc: "2.0", id, ...outcome },
      })
    }
  })

  it.each([2 ** 53, 1.5])("fails with %s as the ID", async (id) => {
    expect(await proceed({ ...PING, id })).toStrictEqual({ kind: "failed" })
  })

  // The last names are inherited by the object in which the SDK looks tools up.
  it.each([NAME, "", "constructor", "toString", "__proto__"])(
    "does not repeat the name %j, which the SDK does",
    async (name) => {
      const send = vi.spyOn(transportOf, "send")

      const result = await proceed({ ...CALL, name })

      expect(send.mock.calls[0]![0]).toMatchObject({
        error: { code: -32602, message: expect.stringContaining(`Tool ${name} `) },
      })
      expect(result).toStrictEqual({
        kind: "answered",
        reply: { jsonrpc: "2.0", id: 1, ...UNAVAILABLE },
      })
    }
  )

  it("serves each call from a new server, even with the same ID", async () => {
    const servers = watchServers()

    const results = await Promise.all(EXCHANGES.map(([, call]) => proceed(call)))

    expect(results).toStrictEqual(
      EXCHANGES.map(([, , outcome]) => ({
        kind: "answered",
        reply: { jsonrpc: "2.0", id: 1, ...outcome },
      }))
    )
    expect(new Set(servers).size).toBe(3)
  })

  it("cannot reach a tool registered in the server of someone else", async () => {
    const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: NAME }] }))
    const other = createMcpSdkServer(SERVER_INFO)
    other.registerTool(NAME, {}, handler)
    const servers = watchServers()

    for (const [, call, outcome] of EXCHANGES) {
      const smuggled = { ...call, server: other }
      expect(await proceed(smuggled)).toStrictEqual({
        kind: "answered",
        reply: { jsonrpc: "2.0", id: 1, ...outcome },
      })
    }

    expect(handler).not.toHaveBeenCalled()
    expect(servers).toHaveLength(3)
    expect(servers).not.toContain(other)
    // No way around it: nothing exported takes a server and any message.
    expect(Object.keys(sdkExchange).sort()).toEqual([
      "VERSION",
      "createMcpSdkServer",
      "exchangeContinuation",
      "exchangeInitialize",
    ])
  })

  it("does not hand another method to the SDK", async () => {
    const servers = watchServers()

    for (const method of ["initialize", "resources/list", "toString"]) {
      expect(await proceed({ id: 1, method } as unknown as SdkCall)).toStrictEqual({
        kind: "failed",
      })
    }
    expect(servers).toEqual([])
  })

  it.each(EXCHANGES)("answers %s as asked, whatever changes later", async (_m, call, outcome) => {
    let given = { ...call }
    const change = () =>
      Object.assign(given, { id: 2, method: "tools/call", name: "synthetic-other" })
    const answer = { kind: "answered", reply: { jsonrpc: "2.0", id: 1, ...outcome } }

    watchServers(async (_server, connect) => {
      await connect()
      change()
    })
    expect(await proceed(given)).toStrictEqual(answer)
    expect(given.id).toBe(2)
    vi.mocked(McpServer.prototype.connect).mockRestore()

    given = { ...call }
    const original = transportOf.handleRequest
    vi.spyOn(transportOf, "handleRequest").mockImplementation(function (
      this: WebStandardStreamableHTTPServerTransport,
      request,
      options
    ) {
      const pending = original.call(this, request, options)
      change()
      return pending
    })
    expect(await proceed(given)).toStrictEqual(answer)
    expect(given.id).toBe(2)
  })

  const NOT_FOUND = { code: -32602, message: `Tool ${NAME} not found` }
  it.each<[string, SdkCall, object, ResponseInit?]>([
    ["another ID", PING, { id: 2, result: {} }],
    ["the ID in another type", PING, { id: "1", result: {} }],
    ["no ID", PING, { id: null, result: {} }],
    ["content in a pong", PING, { id: 1, result: { _meta: {} } }],
    ["an error for a ping", PING, { id: 1, error: NOT_FOUND }],
    ["another member", PING, { id: 1, result: {}, extra: NAME }],
    ["a cursor", LIST, { id: 1, result: { tools: [], nextCursor: NAME } }],
    ["a tool", LIST, { id: 1, result: { tools: [{ name: NAME }] } }],
    ["a result for a call", CALL, { id: 1, result: { content: [] } }],
    ["another code", CALL, { id: 1, error: { ...NOT_FOUND, code: -32603 } }],
    ["error data", CALL, { id: 1, error: { ...NOT_FOUND, data: NAME } }],
    ["another tool", CALL, { id: 1, error: { ...NOT_FOUND, message: "Tool other not found" } }],
    ["another reason", CALL, { id: 1, error: { ...NOT_FOUND, message: `Invalid ${NAME}` } }],
    ["another status", PING, { id: 1, result: {} }, { status: 202 }],
    ["a session", PING, { id: 1, result: {} }, { headers: { "mcp-session-id": NAME } }],
  ])("fails when the SDK answers with %s", async (_case, call, body, init) => {
    const servers = watchServers()
    vi.spyOn(transportOf, "handleRequest").mockResolvedValue(
      new Response(JSON.stringify({ jsonrpc: "2.0", ...body }), {
        ...init,
        headers: { "content-type": "application/json", ...init?.headers },
      })
    )

    expect(await proceed(call)).toStrictEqual({ kind: "failed" })
    expect(servers.map((server) => server.isConnected())).toEqual([false])
  })

  it.each(METHODS)("does not dispatch %s when cancelled up to the connection", async (_m, call) => {
    const handle = vi.spyOn(transportOf, "handleRequest")
    const send = vi.spyOn(transportOf, "send")
    let controller = new AbortController()
    const servers = watchServers(async (_server, connect) => {
      await connect()
      controller.abort("synthetic-reason")
    })

    controller.abort("synthetic-reason")
    expect(await proceed(call, controller.signal)).toStrictEqual({ kind: "cancelled" })
    expect(servers).toEqual([])

    controller = new AbortController()
    expect(await proceed(call, controller.signal)).toStrictEqual({ kind: "cancelled" })
    expect(servers.map((server) => server.isConnected())).toEqual([false])
    expect(getEventListeners(controller.signal, "abort")).toEqual([])
    expect(handle).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it.each(METHODS)("closes before the SDK dispatches a cancelled %s", async (_method, call) => {
    const servers = watchServers()
    const controller = new AbortController()
    const close = vi.spyOn(McpServer.prototype, "close")
    const send = vi.spyOn(transportOf, "send")
    const original = transportOf.handleRequest
    let disconnectedOnAbort = false
    const handle = vi.spyOn(transportOf, "handleRequest").mockImplementation(function (
      this: WebStandardStreamableHTTPServerTransport,
      request,
      options
    ) {
      const pending = original.call(this, request, options)
      controller.abort("synthetic-reason")
      disconnectedOnAbort = !servers[0]!.isConnected()
      return pending
    })

    const result = await proceed(call, controller.signal)
    const response = await handle.mock.results[0]!.value

    expect(result).toStrictEqual({ kind: "cancelled" })
    expect(disconnectedOnAbort).toBe(true)
    expect(send).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
    expect(response.status).toBe(404)
    expect(response.bodyUsed).toBe(true)
    expect(getEventListeners(controller.signal, "abort")).toEqual([])
  })

  it.each<[string, boolean, SdkCall]>([
    ["ping", true, PING],
    ["ping", false, PING],
    ["tools/list", true, LIST],
    ["tools/list", false, LIST],
    ["tools/call", true, CALL],
    ["tools/call", false, CALL],
  ])(
    "settles a cancelled %s before closing and discards its late end (success: %s)",
    async (_method, succeeds, call) => {
      const controller = new AbortController()
      const entered = Promise.withResolvers<AbortSignal>()
      const release = Promise.withResolvers<void>()
      const handlerDone = Promise.withResolvers<void>()
      const send = vi.spyOn(transportOf, "send")
      const original = transportOf.handleRequest
      let sdkResponse: Response | undefined
      vi.spyOn(transportOf, "handleRequest").mockImplementation(async function (
        this: WebStandardStreamableHTTPServerTransport,
        request,
        options
      ) {
        sdkResponse = await original.call(this, request, options)
        return sdkResponse
      })
      const close = vi.fn(() => sdkResponse?.bodyUsed)
      const servers = watchServers(({ server }, connect) => {
        server.onclose = close
        server.removeRequestHandler(call.method)
        // The three methods share this handler; its type only matters for the first.
        server.setRequestHandler(call.method as "ping", async (_request, { mcpReq }) => {
          entered.resolve(mcpReq.signal)
          await release.promise
          handlerDone.resolve()
          if (succeeds) return {}
          throw new Error("synthetic-late-error")
        })
        return connect()
      })
      let outcome: Awaited<ReturnType<typeof continueWithSdk>> | undefined
      const observed = proceed(call, controller.signal).then((value) => {
        outcome = value
      })
      try {
        const sdkSignal = await entered.promise
        expect(send).not.toHaveBeenCalled()
        controller.abort("synthetic-reason")
        await checkpoint()

        expect(outcome).toStrictEqual({ kind: "cancelled" })
        expect(sdkSignal.aborted).toBe(true)
        expect(close).toHaveBeenCalledTimes(1)
        expect(close).toHaveReturnedWith(true)
        expect(servers.map((server) => server.isConnected())).toEqual([false])
        expect(getEventListeners(controller.signal, "abort")).toEqual([])
        expect(send).toHaveBeenCalledTimes(1)
      } finally {
        release.resolve()
        await handlerDone.promise
        await observed
        await checkpoint()
      }
      expect(send).toHaveBeenCalledTimes(1)
      expect(close).toHaveBeenCalledTimes(1)
    }
  )

  it.each(METHODS)("discards the answer of %s when cancelled right after it", async (_m, call) => {
    const servers = watchServers()
    const controller = new AbortController()
    const original = transportOf.send
    const send = vi.spyOn(transportOf, "send").mockImplementation(async function (
      this: WebStandardStreamableHTTPServerTransport,
      ...args
    ) {
      await original.apply(this, args)
      controller.abort("synthetic-reason")
    })

    expect(await proceed(call, controller.signal)).toStrictEqual({ kind: "cancelled" })
    expect(send).toHaveBeenCalledTimes(1)
    expect(servers.map((server) => server.isConnected())).toEqual([false])
  })

  it.each(METHODS)("tells the end of %s only after closing", async (_method, call) => {
    const close = vi.spyOn(McpServer.prototype, "close")
    for (const [cancels, fails, kind] of [
      [true, false, "cancelled"],
      [false, true, "failed"],
      [true, true, "cancelled"],
    ] as const) {
      close.mockClear()
      const controller = new AbortController()
      watchServers(({ server }, connect) => {
        server.onclose = () => {
          if (cancels) controller.abort("synthetic-reason")
          if (fails) throw new Error("synthetic-private")
        }
        return connect()
      })

      expect(await proceed(call, controller.signal)).toStrictEqual({ kind })
      expect(close).toHaveBeenCalledTimes(1)
      expect(getEventListeners(controller.signal, "abort")).toEqual([])
      vi.mocked(McpServer.prototype.connect).mockRestore()
    }
  })

  it.each(METHODS)("ends %s when the SDK cannot deliver its answer", async (_method, call) => {
    const servers = watchServers()
    vi.spyOn(transportOf, "send").mockRejectedValue(new Error("synthetic-private"))

    expect(await proceed(call)).toStrictEqual({ kind: "failed" })
    expect(servers.map((server) => server.isConnected())).toEqual([false])
  })

  it("leaves no span in a global provider, which would see the SDK", async () => {
    // The API that the product resolves; this package does not declare it.
    const productRequire = createRequire(
      createRequire(import.meta.url).resolve("@opentelemetry/sdk-trace")
    )
    const { trace } = productRequire("@opentelemetry/api") as {
      trace: {
        setGlobalTracerProvider: (provider: TracerProvider) => boolean
        disable: () => void
      }
    }
    const exporter = new InMemorySpanExporter()
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
    onTestFinished(async () => {
      trace.disable()
      await provider.shutdown()
    })
    expect(trace.setGlobalTracerProvider(provider)).toBe(true)

    for (const [, call] of METHODS) expect((await proceed(call)).kind).toBe("answered")
    await provider.forceFlush()
    expect(exporter.getFinishedSpans()).toEqual([])

    // The control: a server with telemetry turned on, which only `initialize` can take.
    const traced = new McpServer(SERVER_INFO, {
      capabilities: { tools: { listChanged: false } },
      openTelemetry: true,
    })
    const { signal } = new AbortController()
    const params = {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "synthetic-client", version: "0.0.0" },
    }
    const message = { jsonrpc: "2.0", id: 1, method: "initialize", params } as const
    expect((await initializeWithSdk(traced, RESOURCE, message, signal)).kind).toBe("initialized")
    await provider.forceFlush()
    expect(exporter.getFinishedSpans().map(({ name }) => name)).toEqual(["initialize"])
  })
})
