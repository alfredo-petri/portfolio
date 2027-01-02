import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server"

export const VERSION = "2025-11-25"
const silent = () => {}

type Message<Method extends string> = {
  jsonrpc: "2.0"
  method: Method
  id: number | string
  params?: Record<string, unknown>
}
export type InitializeMessage = Message<"initialize">
type ContinuationMessage = Message<"ping" | "tools/call" | "tools/list">

// The body is what the SDK said, still to be checked and projected by whoever asked.
type SdkExchange = { kind: "answered"; body: unknown } | { kind: "cancelled" } | { kind: "failed" }

export const createMcpSdkServer = (serverInfo: { name: string; version: string }) =>
  new McpServer(serverInfo, {
    supportedProtocolVersions: [VERSION],
    capabilities: { tools: { listChanged: false } },
    logger: { debug: silent, warn: silent },
    openTelemetry: false,
  })

class ExchangeTransport extends WebStandardStreamableHTTPServerTransport {
  private answered = false
  private readonly onSendFailure: () => void

  constructor(onSendFailure: () => void) {
    super({ enableJsonResponse: true })
    this.onSendFailure = onSendFailure
  }

  get hasAnswered() {
    return this.answered
  }

  override async send(...args: Parameters<WebStandardStreamableHTTPServerTransport["send"]>) {
    const [message] = args
    if ("result" in message || "error" in message) {
      if (this.answered) return
      this.answered = true
    }
    try {
      await super.send(...args)
    } catch (error) {
      this.onSendFailure()
      throw error
    }
  }
}

// One JSON exchange, which closes the server and only then tells how it ended. It stays in this
// module: with the server of someone else, a continuation could run a tool.
const exchange = async (
  server: McpServer,
  resource: string,
  message: ContinuationMessage | InitializeMessage,
  signal: AbortSignal
): Promise<SdkExchange> => {
  if (signal.aborted) return { kind: "cancelled" }
  const { id, method } = message
  const unableToSettle = Promise.withResolvers<null>()
  const transport = new ExchangeTransport(() => unableToSettle.resolve(null))
  let entered = false
  let closing: Promise<boolean> | undefined
  // Once, whoever asks first. Its failure is only a fact here; the cause goes nowhere.
  const close = () =>
    (closing ??= (async () => server.close())().then(
      () => true,
      () => false
    ))
  const cancel = () => {
    if (!entered) {
      // Start closing now, before the SDK can register a JSON wait and dispatch the request.
      void close()
      return
    }
    if (transport.hasAnswered) return
    // The SDK has registered the correlation ID by the time it calls onmessage. Settle its
    // JSON promise before close removes it. The response remains internal and is discarded.
    void transport
      .send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Request cancelled" } })
      .catch(silent)
  }
  transport.onmessage = (request) => {
    entered =
      "method" in request && request.method === method && "id" in request && request.id === id
    if (signal.aborted) cancel()
  }
  const receive = async (): Promise<{ body: unknown } | undefined> => {
    await server.connect(transport)
    // The message belongs to the caller, who could have changed it in the meantime.
    if (signal.aborted || message.id !== id || message.method !== method) return undefined
    signal.addEventListener("abort", cancel, { once: true })
    const request = new Request(resource, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        // Only `initialize` negotiates it. The session stays with the route.
        ...(method !== "initialize" && { "mcp-protocol-version": VERSION }),
      },
    })
    const response = await Promise.race([
      transport.handleRequest(request, { parsedBody: message }),
      unableToSettle.promise,
    ])
    if (response === null) return undefined
    if (
      signal.aborted ||
      response.status !== 200 ||
      response.headers.get("content-type") !== "application/json" ||
      response.headers.has("mcp-session-id")
    ) {
      await response.body?.cancel()
      return undefined
    }
    return { body: await response.json() }
  }

  const received = await receive().catch(() => undefined)
  signal.removeEventListener("abort", cancel)
  unableToSettle.resolve(null)
  const closed = await close()
  // Closing runs code of the server, which can also cancel.
  if (signal.aborted) return { kind: "cancelled" }
  return closed && received ? { kind: "answered", body: received.body } : { kind: "failed" }
}

// The only exchange with a server of the caller, and for nothing but `initialize`.
export const exchangeInitialize = async (
  server: McpServer,
  resource: string,
  message: InitializeMessage,
  signal: AbortSignal
): Promise<SdkExchange> =>
  message.method === "initialize"
    ? exchange(server, resource, message, signal)
    : { kind: "failed" }

// Each continuation has a server of its own, which nobody else sees and where no tool exists. Its
// name is not in any answer.
export const exchangeContinuation = async (
  resource: string,
  message: ContinuationMessage,
  signal: AbortSignal
): Promise<SdkExchange> =>
  exchange(createMcpSdkServer({ name: "continuation", version: "0" }), resource, message, signal)
