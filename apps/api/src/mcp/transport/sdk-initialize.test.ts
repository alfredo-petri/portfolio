import { getEventListeners } from "node:events"

import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createMcpSdkServer, initializeWithSdk } from "./sdk-initialize.ts"

const RESOURCE = "https://portfolio.invalid/mcp/portfolio"
const VERSION = "2025-11-25"
const SERVER_INFO = { name: "synthetic-portfolio", version: "0.0.0" }
const CAPABILITIES = { tools: { listChanged: false } }
const message = (protocolVersion = VERSION) => ({
  jsonrpc: "2.0" as const,
  id: 1,
  method: "initialize" as const,
  params: {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "synthetic-client", version: "0.0.0" },
  },
})

// Leave time for promise reactions, without advancing a clock or waiting on a timer.
const checkpoint = async () => {
  for (let turn = 0; turn < 32; turn += 1) await Promise.resolve()
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("Isolated MCP SDK initialize (C04)", () => {
  it.each([VERSION, "2025-06-18"])("negotiates the only supported version from %s", async (offered) => {
    const server = createMcpSdkServer(SERVER_INFO)
    const close = vi.fn()
    server.server.onclose = close
    const handle = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest")
    const body = message(offered)

    const result = await initializeWithSdk(server, RESOURCE, body, new AbortController().signal)

    expect(result).toStrictEqual({
      kind: "initialized",
      reply: {
        jsonrpc: "2.0",
        id: body.id,
        result: { protocolVersion: VERSION, capabilities: CAPABILITIES, serverInfo: SERVER_INFO },
      },
    })
    expect(handle).toHaveBeenCalledTimes(1)
    const [request, options] = handle.mock.calls[0]!
    expect(request.url).toBe(RESOURCE)
    expect(request.method).toBe("POST")
    expect(request.body).toBeNull()
    expect([...request.headers]).toEqual([
      ["accept", "application/json, text/event-stream"],
      ["content-type", "application/json"],
    ])
    expect(options).toEqual({ parsedBody: body })
    expect(options?.parsedBody).toBe(body)
    expect((await handle.mock.results[0]!.value).headers.has("mcp-session-id")).toBe(false)
    expect(close).toHaveBeenCalledTimes(1)
    expect(server.isConnected()).toBe(false)
  })

  it("does not project an unexpected capability from a real SDK response", async () => {
    const server = new McpServer(SERVER_INFO, {
      supportedProtocolVersions: [VERSION],
      capabilities: { ...CAPABILITIES, logging: {} },
      logger: { debug: () => {}, warn: () => {} },
      openTelemetry: false,
    })

    expect(
      await initializeWithSdk(server, RESOURCE, message(), new AbortController().signal)
    ).toStrictEqual({ kind: "failed" })
    expect(server.isConnected()).toBe(false)
  })

  it("does not take another method to the server of the caller", async () => {
    const server = createMcpSdkServer(SERVER_INFO)
    const handler = vi.fn(async () => ({ content: [] }))
    server.registerTool("synthetic-tool", {}, handler)
    const handle = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest")
    const call = { method: "tools/call", params: { name: "synthetic-tool" } }
    const { signal } = new AbortController()

    const other = Object.assign(message(), call) as unknown as ReturnType<typeof message>
    expect(await initializeWithSdk(server, RESOURCE, other, signal)).toStrictEqual({
      kind: "failed",
    })

    // Neither does a message that becomes another one while the server connects.
    const changing = message()
    const connect = server.connect.bind(server)
    vi.spyOn(server, "connect").mockImplementation(async (transport) => {
      await connect(transport)
      Object.assign(changing, call)
    })
    expect(await initializeWithSdk(server, RESOURCE, changing, signal)).toStrictEqual({
      kind: "failed",
    })
    expect(handle).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
    expect(server.isConnected()).toBe(false)
  })

  it("answers with the ID that was asked, even if the message changes later", async () => {
    const body = message()
    const original = WebStandardStreamableHTTPServerTransport.prototype.handleRequest
    vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest").mockImplementation(
      function (this: WebStandardStreamableHTTPServerTransport, request, options) {
        const pending = original.call(this, request, options)
        body.id = 2
        return pending
      }
    )

    const { signal } = new AbortController()
    expect(
      await initializeWithSdk(createMcpSdkServer(SERVER_INFO), RESOURCE, body, signal)
    ).toMatchObject({ kind: "initialized", reply: { id: 1 } })
  })

  it.each([
    ["cancelled", true, false],
    ["failed", false, true],
    ["cancelled", true, true],
  ])("ends %s after closing (cancels: %s, fails: %s)", async (kind, cancels, fails) => {
    const server = createMcpSdkServer(SERVER_INFO)
    const controller = new AbortController()
    const close = vi.spyOn(server, "close")
    server.server.onclose = () => {
      if (cancels) controller.abort("synthetic-reason")
      if (fails) throw new Error("synthetic-private")
    }

    expect(await initializeWithSdk(server, RESOURCE, message(), controller.signal)).toStrictEqual({
      kind,
    })
    expect(close).toHaveBeenCalledTimes(1)
    expect(server.isConnected()).toBe(false)
    expect(getEventListeners(controller.signal, "abort")).toEqual([])
  })

  it.each(["before connect", "during connect"] as const)(
    "does not send or dispatch when cancelled %s",
    async (when) => {
      const server = createMcpSdkServer(SERVER_INFO)
      const signal = new AbortController()
      const handle = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest")
      const send = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "send")
      const connect = server.connect.bind(server)
      const connected = vi.spyOn(server, "connect").mockImplementation(async (transport) => {
        await connect(transport)
        signal.abort("synthetic-reason")
      })
      if (when === "before connect") signal.abort("synthetic-reason")

      expect(await initializeWithSdk(server, RESOURCE, message(), signal.signal)).toStrictEqual({
        kind: "cancelled",
      })
      expect(connected).toHaveBeenCalledTimes(when === "before connect" ? 0 : 1)
      expect(handle).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
      expect(server.isConnected()).toBe(false)
      expect(getEventListeners(signal.signal, "abort")).toEqual([])
    }
  )

  it("closes before SDK dispatch when cancelled as handleRequest starts", async () => {
    const server = createMcpSdkServer(SERVER_INFO)
    const controller = new AbortController()
    const close = vi.spyOn(server, "close")
    const send = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "send")
    const original = WebStandardStreamableHTTPServerTransport.prototype.handleRequest
    let disconnectedOnAbort = false
    const handle = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest")
    handle.mockImplementation(function (
      this: WebStandardStreamableHTTPServerTransport,
      request,
      options
    ) {
      const pending = original.call(this, request, options)
      controller.abort("synthetic-reason")
      disconnectedOnAbort = !server.isConnected()
      return pending
    })

    const result = await initializeWithSdk(server, RESOURCE, message(), controller.signal)
    expect(handle).toHaveBeenCalledTimes(1)
    const response = await handle.mock.results[0]!.value

    expect(result).toStrictEqual({ kind: "cancelled" })
    expect(server.server.getClientVersion()).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
    expect(disconnectedOnAbort).toBe(true)
    expect(close).toHaveBeenCalledTimes(1)
    expect(response.status).toBe(404)
    expect(response.bodyUsed).toBe(true)
    expect(getEventListeners(controller.signal, "abort")).toEqual([])
  })

  it("settles the SDK JSON wait before closing and discards a late handler reply", async () => {
    const server = createMcpSdkServer(SERVER_INFO)
    const signal = new AbortController()
    const entered = Promise.withResolvers<AbortSignal>()
    const release = Promise.withResolvers<void>()
    const handlerDone = Promise.withResolvers<void>()
    const send = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "send")
    const original = WebStandardStreamableHTTPServerTransport.prototype.handleRequest
    let sdkResponse: Response | undefined
    vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest").mockImplementation(
      async function (this: WebStandardStreamableHTTPServerTransport, request, options) {
        sdkResponse = await original.call(this, request, options)
        return sdkResponse
      }
    )
    const close = vi.fn(() => sdkResponse?.bodyUsed)
    server.server.onclose = close
    server.server.removeRequestHandler("initialize")
    server.server.setRequestHandler("initialize", async (_request, { mcpReq }) => {
      entered.resolve(mcpReq.signal)
      await release.promise
      handlerDone.resolve()
      throw new Error("synthetic-late-error")
    })
    const result = initializeWithSdk(server, RESOURCE, message(), signal.signal)
    let outcome: Awaited<typeof result> | undefined
    const observed = result.then((value) => {
      outcome = value
    })
    try {
      const sdkSignal = await entered.promise
      expect(send).not.toHaveBeenCalled()
      signal.abort("synthetic-reason")
      await checkpoint()

      expect(outcome).toStrictEqual({ kind: "cancelled" })
      expect(sdkSignal.aborted).toBe(true)
      expect(close).toHaveBeenCalledTimes(1)
      expect(close).toHaveReturnedWith(true)
      expect(server.isConnected()).toBe(false)
      expect(getEventListeners(signal.signal, "abort")).toEqual([])
      expect(send).toHaveBeenCalledTimes(1)
      expect(send.mock.calls[0]![0]).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32603, message: "Request cancelled" },
      })
    } finally {
      // Also settle the real SDK exchange on the RED path by releasing the handler.
      release.resolve()
      await handlerDone.promise
      await observed
      await checkpoint()
    }
    expect(send).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })
})
