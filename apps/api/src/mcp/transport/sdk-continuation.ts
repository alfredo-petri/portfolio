import { z } from "zod"

import { exchangeContinuation } from "./sdk-exchange.ts"

const envelope = { jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.int()]) }
const pong = z.strictObject({ ...envelope, result: z.strictObject({}) })
const noTools = z.strictObject({ ...envelope, result: z.strictObject({ tools: z.tuple([]) }) })
const refusal = z.strictObject({
  ...envelope,
  error: z.strictObject({ code: z.literal(-32602), message: z.string() }),
})
const UNAVAILABLE = { code: -32602, message: "Tool unavailable" } as const

// All that a ready session can ask for while no tool exists. The rest of a message stays outside.
export type SdkCall = { id: number | string } & (
  | { method: "ping" | "tools/list" }
  | { method: "tools/call"; name: string }
)

type SdkReply =
  | z.infer<typeof pong>
  | z.infer<typeof noTools>
  | { jsonrpc: "2.0"; id: number | string; error: typeof UNAVAILABLE }

type ContinuationResult =
  | { kind: "answered"; reply: SdkReply }
  | { kind: "cancelled" }
  | { kind: "failed" }

// Only the known fields, out of reach of who made the call.
const copyOf = (given: SdkCall): SdkCall | undefined => {
  const call = { ...given }
  switch (call.method) {
    case "ping":
    case "tools/list":
      return { id: call.id, method: call.method }
    case "tools/call":
      return { id: call.id, method: call.method, name: call.name }
    default:
      return undefined
  }
}

const project = (call: SdkCall, body: unknown): SdkReply | undefined => {
  if (call.method !== "tools/call") {
    const parsed = (call.method === "ping" ? pong : noTools).safeParse(body)
    return parsed.success && parsed.data.id === call.id ? parsed.data : undefined
  }
  const parsed = refusal.safeParse(body)
  if (!parsed.success || parsed.data.id !== call.id) return undefined
  // The SDK uses this code for other failures too, and its text repeats the name. It says
  // "disabled" for a name like `constructor`, which it finds in the prototype of its own list.
  const { message } = parsed.data.error
  if (message !== `Tool ${call.name} not found` && message !== `Tool ${call.name} disabled`) {
    return undefined
  }
  return { jsonrpc: "2.0", id: call.id, error: UNAVAILABLE }
}

// For a call already authorized, of a session already ready. No server comes in: see the exchange.
export const continueWithSdk = async (
  resource: string,
  given: SdkCall,
  signal: AbortSignal
): Promise<ContinuationResult> => {
  const call = copyOf(given)
  if (!call) return { kind: "failed" }
  const params = call.method === "tools/call" ? { params: { name: call.name } } : {}
  const message = { jsonrpc: "2.0", id: call.id, method: call.method, ...params } as const
  const exchange = await exchangeContinuation(resource, message, signal)
  if (exchange.kind !== "answered") return exchange
  const reply = project(call, exchange.body)
  return reply ? { kind: "answered", reply } : { kind: "failed" }
}
