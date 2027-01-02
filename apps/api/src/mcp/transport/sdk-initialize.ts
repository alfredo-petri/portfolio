import { isInitializeRequest, type McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"

import { exchangeInitialize, type InitializeMessage, VERSION } from "./sdk-exchange.ts"

export { createMcpSdkServer } from "./sdk-exchange.ts"

// The only fields of the params in 2025-11-25. The SDK knows what each of them holds.
const initializationParams = z.strictObject({
  protocolVersion: z.unknown(),
  capabilities: z.unknown(),
  clientInfo: z.unknown(),
  _meta: z.unknown().optional(),
})

export const isInitializeMessage = (message: {
  jsonrpc: "2.0"
  method: string
  id: number | string
  params?: Record<string, unknown> | undefined
}): message is InitializeMessage => {
  try {
    return initializationParams.safeParse(message.params).success && isInitializeRequest(message)
  } catch {
    // The schema of the SDK is recursive: capabilities nested deep enough exhaust the stack.
    return false
  }
}

const initializationReply = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.int()]),
  result: z.strictObject({
    protocolVersion: z.literal(VERSION),
    capabilities: z.strictObject({ tools: z.strictObject({ listChanged: z.literal(false) }) }),
    serverInfo: z.strictObject({ name: z.string().min(1), version: z.string().min(1) }),
  }),
})

type InitializeResult =
  | { kind: "initialized"; reply: z.infer<typeof initializationReply> }
  | { kind: "cancelled" }
  | { kind: "failed" }

// The caller supplies an admitted message and the configured resource, never an incoming Request.
export const initializeWithSdk = async (
  server: McpServer,
  resource: string,
  message: InitializeMessage,
  signal: AbortSignal
): Promise<InitializeResult> => {
  const { id } = message
  const exchange = await exchangeInitialize(server, resource, message, signal)
  if (exchange.kind !== "answered") return exchange
  const parsed = initializationReply.safeParse(exchange.body)
  return parsed.success && parsed.data.id === id
    ? { kind: "initialized", reply: parsed.data }
    : { kind: "failed" }
}
