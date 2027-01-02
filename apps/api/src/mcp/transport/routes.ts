import { STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import type { Duplex, Readable } from "node:stream"

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"

import { isExactOrigin, isLoopbackHttpOrigin } from "@portfolio/runtime-config"
import type { Clock } from "@portfolio/shared-kernel"

import type {
  Arrivals,
  AuthorizationResolver,
  AuthorizationResult,
  McpLimits,
  SessionBinding,
  SessionStore,
  Timer,
} from "./ports.ts"
import { continueWithSdk, type SdkCall } from "./sdk-continuation.ts"
import type { InitializeMessage } from "./sdk-exchange.ts"
import { createMcpSdkServer, initializeWithSdk, isInitializeMessage } from "./sdk-initialize.ts"
import { createSessionOpening } from "./session-opening.ts"

// A public client registered beforehand; each redirect URI is compared literally, port included.
export type McpClient = {
  clientId: string
  name: string
  redirectUris: readonly string[]
}

export type McpTransportOptions = {
  // Trusted origin of the resource, the issuer and their metadata; never read from the request.
  origin: string
  clients: readonly McpClient[]
  // Public: every client that initializes a session gets both.
  serverInfo: { name: string; version: string }
  authorize: AuthorizationResolver
  sessions: SessionStore
  limits: McpLimits
  // The arrival of each request, marked by the host, and the monotonic timer of the deadlines.
  arrivals: Arrivals
  // Wall clock, for what expires.
  clock?: Clock
}

const PATH = "/mcp/portfolio"
// What a 405 offers instead: there is no SSE stream to GET.
const OTHER_METHODS = "POST, DELETE"
const PROTOCOL_VERSION = "2025-11-25"
const REQUEST_MS = Symbol("mcpRequestMs")
// Lets a route declare it in its typed config.
declare module "fastify" {
  interface FastifyContextConfig {
    [REQUEST_MS]?: number
  }
}
const NODE_HTTP1_DEFAULT_MAX_HEADERS = 2_000
const MAX_BODY_BYTES = 16_384
const JSON_MEDIA = "application/json"
const SSE_MEDIA = "text/event-stream"

// The whole header: the scheme, spaces and one b64token (RFC 6750, section 2.1).
const BEARER_CREDENTIAL = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i

const INVALID_TOKEN = 'error="invalid_token"'

// A longer delay overflows and the timer runs at once.
const MAX_DELAY_MS = 2 ** 31 - 1

// What a resolver may answer. Anything else leaves the authority unknown.
const RESOLUTION = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("authorized"),
    reference: z.string().min(1),
    authorizationId: z.string().min(1),
    organizationId: z.string().min(1),
    subjectId: z.string().min(1),
    clientId: z.string().min(1),
    expiresAt: z.date(),
  }),
  z.object({ kind: z.enum(["unauthenticated", "insufficient-scope", "unavailable"]) }),
])

// The authority of one request, in values that nobody else can change while it waits.
type Authority = { kind: "authorized"; binding: SessionBinding; expiresAt: number }
type Resolution = Authority | Exclude<AuthorizationResult, { kind: "authorized" }>

const UNAVAILABLE: Resolution = { kind: "unavailable" }

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const MESSAGE_ENVELOPE = z.strictObject({
  jsonrpc: z.literal("2.0"),
  method: z.string(),
  id: z.union([z.string(), z.int()]).optional(),
  // At this boundary, params is opaque beyond its outer object shape.
  params: z.custom<Record<string, unknown>>(isJsonObject).optional(),
})

const INITIALIZED = "notifications/initialized"

// Params in 2025-11-25. The known metadata has a shape; any other is opaque, whatever it holds, and
// none is used. Nothing else fits beside `_meta`, not even a cursor: no list here ever gives one.
const META = z
  .looseObject({
    progressToken: z.union([z.string(), z.int()]).optional(),
    "io.modelcontextprotocol/related-task": z.looseObject({ taskId: z.string() }).optional(),
  })
  .optional()
const META_ONLY_PARAMS = z.strictObject({ _meta: META }).optional()
// The arguments are not looked into: that is for the tool, and there is none.
const CALL_PARAMS = z.strictObject({
  name: z.string(),
  arguments: z.custom<Record<string, unknown>>(isJsonObject).optional(),
  _meta: META,
})

// What a store may say of a session. Anything else leaves it unknown.
const SESSION_VIEW = z.object({ ready: z.boolean() }).nullable()

type McpMessage = z.infer<typeof MESSAGE_ENVELOPE>
type McpRequest = McpMessage & { id: number | string }
type InputError = -32700 | -32600

const isMcpMessage = (value: unknown): value is McpMessage =>
  isJsonObject(value) && MESSAGE_ENVELOPE.safeParse({ __proto__: null, ...value }).success

// Keep the BOM, if present: this boundary uses the JSON grammar without a prefix.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const parseMcpMessage = (bytes: Buffer): McpMessage | InputError => {
  let message: unknown
  try {
    message = JSON.parse(utf8.decode(bytes))
  } catch {
    return -32700
  }
  // Keep the original parsed object for the dispatch, not the validator's output.
  return isMcpMessage(message) ? message : -32600
}

const ERROR_MESSAGES = {
  [-32700]: "Parse error",
  [-32600]: "Invalid Request",
  [-32601]: "Method not found",
  [-32602]: "Invalid params",
}

const jsonBodyOf = (message: object) => Buffer.from(JSON.stringify(message))
const errorBody = (code: keyof typeof ERROR_MESSAGES, id: number | string | null) =>
  jsonBodyOf({ jsonrpc: "2.0", id, error: { code, message: ERROR_MESSAGES[code] } })

// The exchange with the SDK that a request asks for, or the error that it gets without one.
const sdkCallOf = ({ id, method, params }: McpRequest): SdkCall | -32601 | -32602 => {
  switch (method) {
    case "ping":
    case "tools/list":
      return META_ONLY_PARAMS.safeParse(params).success ? { id, method } : -32602
    case "tools/call": {
      const { success, data } = CALL_PARAMS.safeParse(params)
      return success ? { id, method, name: data.name } : -32602
    }
    default:
      return -32601
  }
}

const systemTimer: Timer = {
  now: () => performance.now(),
  alarm: (at, expire) => {
    const remaining = () => at - performance.now()
    const arm = () =>
      setTimeout(check, Math.min(MAX_DELAY_MS, Math.max(0, Math.ceil(remaining()))))
    const check = () => {
      // A busy event loop can deliver this late. Never deliver it early, and check deadlines
      // again at handoff points without relying on the alarm having run.
      if (remaining() > 0) timeout = arm()
      else expire()
    }
    let timeout = arm()
    return () => clearTimeout(timeout)
  },
}

const systemClock: Clock = { now: () => new Date() }

const entryRefusal = (request: FastifyRequest): 404 | 403 | undefined => {
  // Fastify also routes encoded forms of the path here. Only the path as sent counts.
  if (request.raw.url?.split("?", 1)[0] !== PATH) return 404
  if (request.headers.origin !== undefined) return 403
}

// An authorization that the answer still depends on, and the challenge to send if it is over.
type Validity = { clock: Clock; expiresAt: number; challenge: string }

// The validity of each admitted request, for the HTTP/1 host: it can have to answer a parser failure
// in the place of the route. By request and never by socket, which a later request can share.
const admittedValidity = new WeakMap<IncomingMessage, Validity>()

// The responses whose alarm already ran. It answers by itself, unless the route had just taken the
// response over: then the answer being written has to say it.
const overdue = new WeakSet<ServerResponse>()

// Whether taking the response over runs code of the host: Fastify may then stop listening to the
// request or to its socket, which only tells who listens to that.
const tellsTakeover = ({ raw }: FastifyRequest): boolean =>
  raw.listenerCount("removeListener") > 0 || raw.socket.listenerCount("removeListener") > 0

type AdmissionStatus =
  | 200
  | 202
  | 400
  | 401
  | 403
  | 404
  | 405
  | 406
  | 413
  | 415
  | 431
  | 500
  | 503

// Where an answer had its turn, and whether somebody gave up on the request since, which `signal`
// tells. What is said of a session only goes out there, and only until then.
type Turn = { connection: Socket; signal: AbortSignal }

// A session that only the answer with its ID delivers, in its turn.
type NewSession = Turn & { id: string; expiresAt: number }

// Whether somebody took the response over, in Fastify or by starting it, even if it has not ended.
const isAnswered = ({ sent, raw }: FastifyReply): boolean => sent || raw.headersSent

// Keeps Fastify from answering, which also ends its timeout and its watch over the signal of the
// request. An answer that the host started still depends on both, so it stays with Fastify.
const claim = (reply: FastifyReply): void => {
  if (!isAnswered(reply)) reply.hijack()
}

// The end of an answer that the host started. Fastify goes on to the parser and the handler when a
// hook ends before that, and stops by itself after it. A response that closes without ending never
// gets there: Fastify hears of the loss from the request, and nothing is left for it to run.
const hostEnds = (response: ServerResponse): Promise<void> =>
  new Promise((resolve) => {
    response.once("finish", () => resolve())
  })

// A full buffer is no loss: Node keeps what it could not send yet.
const canWrite = (connection: Socket): boolean =>
  !connection.destroyed && connection.writable && !connection.writableEnded

// What goes in `Mcp-Session-Id`: visible ASCII, and no comma, which a continuation refuses. Anything
// else could also make the write throw, when nobody could answer the request any longer.
const SESSION_ID = /^[\x21-\x2b\x2d-\x7e]+$/

type Emission = {
  allow?: string
  challenge?: string
  close?: boolean
  jsonBody?: Buffer
  // Only along with the validity, whose clock it shares.
  session?: NewSession
  // Of an answer that tells what the store said. A new session has its own.
  turn?: Turn
  validity?: Validity
}

// Host hooks observe the request and its completion. The route owns the response: never start an
// onSend chain or a trailer producer. The raw finish event still runs Fastify's onResponse hooks.
// It owns it only from the write: until then the alarm or the host can answer first, and what they
// started, headers included, stays as it is.
// True only if this very answer was written, and not another one in its place. For what is said of a
// session, that is to the connection of its turn, which still does not tell that the client received
// it. If that connection is dead nothing is written, and the caller lets go of the response.
const writeAdmission = (
  reply: FastifyReply,
  timer: Timer,
  deadline: number | null,
  status: AdmissionStatus,
  { allow, challenge, close = false, jsonBody, session, turn = session, validity }: Emission = {}
): boolean => {
  const raw = reply.raw
  const isTaken = () => isAnswered(reply) || raw.destroyed
  if (isTaken()) {
    claim(reply)
    return false
  }
  // Nothing is cleared yet: whoever answers first keeps its headers. The controls in the tests take
  // this call for the start of the preparation.
  raw.getHeaderNames()
  const empty = {
    "cache-control": "no-store",
    "content-length": "0",
    ...(close ? { connection: "close" } : {}),
  }
  const headers = {
    ...empty,
    ...(allow === undefined ? {} : { allow }),
    ...(challenge === undefined ? {} : { "www-authenticate": challenge }),
    ...(session === undefined ? {} : { "mcp-session-id": session.id }),
    ...(jsonBody === undefined
      ? {}
      : { "content-type": JSON_MEDIA, "content-length": String(jsonBody.length) }),
  }
  // A late hook can change statusCode while the serialized response waits for its turn. Listening
  // comes before the last look, because it runs the `newListener` of the host.
  let writtenStatus = status
  const restoreStatus = () => {
    raw.off("close", discardStatus)
    raw.statusCode = writtenStatus
  }
  const discardStatus = () => raw.off("finish", restoreStatus)
  raw.prependOnceListener("finish", restoreStatus)
  raw.once("close", discardStatus)
  // Check after preparation: an alarm can be due without its callback having run yet. One sample of
  // each clock, the monotonic one last: reading them is host code. The two are not read at once, so
  // the validity is the one sampled just before.
  const look = () => ({ wall: validity?.clock.now().getTime(), monotonic: timer.now() })
  let now = look()
  // Until here somebody else could answer, and Fastify has a single mark for that. Taking it over can
  // also run host code, and take time: only then the clocks are read again. From there on only state
  // is read, and nothing else is called before the write.
  const taken = isTaken()
  const told = !taken && tellsTakeover(reply.request)
  claim(reply)
  if (told) now = look()
  const expired = deadline !== null && (now.monotonic >= deadline || overdue.has(raw))
  const dead = turn !== undefined && !canWrite(raw.socket ?? turn.connection)
  if (taken || dead || raw.destroyed || raw.headersSent) {
    raw.off("finish", restoreStatus)
    raw.off("close", discardStatus)
    return false
  }
  const over = validity !== undefined && !(now.wall! < validity.expiresAt)
  // What is said of a session is not for a queue, for another connection nor for a request given up:
  // the response can still say so, and by now nobody else would. A new session can also end before
  // its authorization, which then has nothing to be challenged for.
  const undelivered =
    (turn !== undefined && (turn.signal.aborted || raw.socket !== turn.connection)) ||
    (session !== undefined && !(now.wall! < session.expiresAt))
  const replaced = expired || over || undelivered
  writtenStatus = expired ? 503 : over ? 401 : undelivered ? 503 : status
  // All that is there by now, whoever set it and whenever: the answer only has its own headers. Its
  // reason is given too, or Node would use the one that the host left in the response.
  for (const name of raw.getHeaderNames()) raw.removeHeader(name)
  raw.writeHead(
    writtenStatus,
    STATUS_CODES[writtenStatus],
    expired
      ? empty
      : over
        ? { ...empty, "www-authenticate": validity.challenge }
        : undelivered
          ? empty
          : headers
  )
  raw.end(replaced ? undefined : jsonBody)
  return !replaced
}

const emitAdmission = (...emission: Parameters<typeof writeAdmission>): undefined => {
  writeAdmission(...emission)
}

// The host adds `mark` as its first `onRequest` hook and hands the same object to the transport.
const markArrivals = (
  timer: Timer,
  marked?: (request: FastifyRequest, reply: FastifyReply, deadline: number, release: () => void) => void
): Arrivals => {
  const marks = new WeakMap<FastifyRequest["raw"], { at: number; deadlineAbort: AbortSignal }>()
  return {
    timer,
    mark: (request, reply, done) => {
      const { config } = request.routeOptions
      const requestMs = REQUEST_MS in config ? config[REQUEST_MS] : undefined
      if (typeof requestMs !== "number" || marks.has(request.raw)) return done()
      const at = timer.now()
      const expiry = new AbortController()
      marks.set(request.raw, { at, deadlineAbort: expiry.signal })
      reply.header("cache-control", "no-store")
      const raw = reply.raw
      let released = false
      const release = () => {
        if (released) return
        released = true
        cancel()
        raw.off("finish", release)
        raw.off("close", release)
      }
      const deadline = at + requestMs
      const cancel = timer.alarm(deadline, () => {
        release()
        overdue.add(raw)
        expiry.abort()
        emitAdmission(reply, timer, deadline, 503)
      })
      raw.once("finish", release)
      raw.once("close", release)
      marked?.(request, reply, deadline, release)
      done()
    },
    of: ({ raw }) => marks.get(raw)?.at ?? null,
    deadlineAbort: ({ raw }) => marks.get(raw)?.deadlineAbort,
  }
}

export const createArrivals = (timer: Timer = systemTimer): Arrivals => markArrivals(timer)

type ClientErrorHandler = (error: Error & { code?: string }, socket: Duplex) => void

const observeCompletion = (raw: ServerResponse, report: (status: number | null) => void) => {
  let observed = false
  const complete = (status: number | null) => {
    if (observed) return
    observed = true
    raw.off("finish", finish)
    raw.off("close", closed)
    report(status)
  }
  const finish = () => complete(raw.statusCode)
  const closed = () => complete(null)
  raw.once("finish", finish)
  raw.once("close", closed)
  return closed
}

// The host calls track on every HTTP/1 request before dispatch, on each listener it owns.
export const createMcpHttp1Host = (
  timer: Timer = systemTimer,
  observe?: (status: number | null) => void
) => {
  type Marked = {
    reply: FastifyReply
    deadline: number
    releaseArrival: () => void
    forget: () => void
    abort: AbortController
    observeAbort: (() => void) | undefined
  }
  type Entry = { input: IncomingMessage; clear: () => void; marked?: Marked }
  type Connection = {
    current: Entry | undefined
    pending: Map<IncomingMessage, Marked>
    closed: () => void
  }
  const connections = new WeakMap<Duplex, Connection>()
  const closing = new WeakSet<Duplex>()
  const stop = ({ releaseArrival, abort }: Marked) => {
    releaseArrival()
    abort.abort()
  }
  const releaseIdle = (socket: Duplex, connection: Connection) => {
    if (connection.current || connection.pending.size > 0) return
    if (connections.get(socket) !== connection) return
    socket.off("close", connection.closed)
    connections.delete(socket)
  }
  const arrivals: Arrivals = {
    ...markArrivals(timer, (request, reply, deadline, releaseArrival) => {
      const { raw: input } = request
      const { socket } = input
      const connection = connections.get(socket)
      const entry = connection?.current
      if (!connection || entry?.input !== input) return

      const forget = () => {
        reply.raw.off("finish", forget)
        reply.raw.off("close", lost)
        connection.pending.delete(input)
        releaseIdle(socket, connection)
      }
      const lost = () => {
        forget()
        claim(reply)
        stop(marked)
      }
      const marked: Marked = {
        reply,
        deadline,
        releaseArrival,
        forget,
        abort: new AbortController(),
        observeAbort: observe && observeCompletion(reply.raw, observe),
      }
      // A different request can start parsing while this reply is still waiting for its turn.
      entry.marked = marked
      connection.pending.set(input, marked)
      reply.raw.once("finish", forget)
      reply.raw.once("close", lost)
    }),
    parserAbort: ({ raw }) => connections.get(raw.socket)?.pending.get(raw)?.abort.signal,
  }
  const getConnection = (socket: Duplex): Connection => {
    const existing = connections.get(socket)
    if (existing) return existing
    const connection: Connection = {
      current: undefined,
      pending: new Map(),
      closed: () => {
        connection.current?.clear()
        for (const marked of connection.pending.values()) {
          const { reply } = marked
          marked.forget()
          claim(reply)
          stop(marked)
          if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.destroy()
          marked.observeAbort?.()
        }
        releaseIdle(socket, connection)
      },
    }
    connections.set(socket, connection)
    socket.once("close", connection.closed)
    return connection
  }
  const track = (input: IncomingMessage): void => {
    const { socket } = input
    const connection = getConnection(socket)
    const previous = connection.current
    const clear = () => {
      if (connection.current === entry) connection.current = undefined
      input.off("end", clear)
      delete entry.marked
      releaseIdle(socket, connection)
    }
    const entry: Entry = { input, clear }
    connection.current = entry
    previous?.clear()
    input.once("end", clear)
  }

  const clientErrorHandler =
    (fallback: ClientErrorHandler): ClientErrorHandler =>
    (error, socket) => {
      if (closing.has(socket)) return
      const entry = connections.get(socket)?.current
      // complete is about the HTTP message, even if the application has not yet observed EOF.
      if (!entry?.marked || entry.input.complete) {
        if (entry?.input.complete) entry.clear()
        return fallback(error, socket)
      }

      const marked = entry.marked
      const { reply, deadline } = marked
      const raw = reply.raw
      closing.add(socket)
      entry.clear()
      marked.forget()
      stop(marked)

      if (error.code === "ECONNRESET" || socket.destroyed || !socket.writable || socket.writableEnded) {
        claim(reply)
        marked.observeAbort?.()
        return
      }
      if (raw.writableFinished || (raw.headersSent && raw.socket === socket)) {
        // An earlier response is already on this socket. Flush without writing a second status.
        socket.end()
        return
      }
      if (raw.socket !== socket || raw.destroyed || reply.sent) {
        claim(reply)
        socket.destroy()
        if (!raw.destroyed && !raw.writableEnded) raw.destroy()
        marked.observeAbort?.()
        return
      }
      // Use the ordered ServerResponse, not a raw socket write; Node closes after the response.
      // An admitted request still depends on its authorization here.
      const validity = admittedValidity.get(entry.input)
      emitAdmission(reply, timer, deadline, 400, { close: true, validity })
    }

  return { arrivals, track, clientErrorHandler }
}

// As the client gets it. Anything else would fail every initialize.
const SERVER_INFO = z.strictObject({ name: z.string().min(1), version: z.string().min(1) })

// The messages name the option and never its value.
const checkOptions = ({ origin, serverInfo, limits }: McpTransportOptions): void => {
  for (const name of [
    "requestMs",
    "resolveMs",
    "maxPendingResolutions",
    "maxPendingClosures",
    "maxPendingContinuations",
    "maxPendingOpenings",
    "sessionTtlMs",
  ] as const) {
    const value = limits[name]
    if (!Number.isInteger(value) || value <= 0 || value > MAX_DELAY_MS) {
      throw new TypeError(`MCP transport: limits.${name} must be a positive integer`)
    }
  }
  if (!isExactOrigin(origin) || !(origin.startsWith("https://") || isLoopbackHttpOrigin(origin))) {
    throw new TypeError("MCP transport: origin must be an exact HTTPS origin, or HTTP on loopback")
  }
  if (!SERVER_INFO.safeParse(serverInfo).success) {
    throw new TypeError("MCP transport: serverInfo must be a name and a version, and nothing else")
  }
}

// Node keeps only the first `Authorization` of a request in `headers`; the raw lines show them all.
// Several of them are ambiguous, so none counts.
const singleAuthorization = ({ raw }: FastifyRequest): string => {
  const lines = raw.rawHeaders.filter(
    (name, index) => index % 2 === 0 && name.toLowerCase() === "authorization"
  )
  return lines.length === 1 ? (raw.headers.authorization ?? "") : ""
}

const ADMISSION_HEADERS = new Set([
  "accept",
  "content-type",
  "content-encoding",
  "content-length",
  "transfer-encoding",
])
const HTTP_TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+"
const QUOTED_VALUE = String.raw`"(?:[\t\x20-\x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t\x20-\x7e\x80-\xff])*"`
const MEDIA_PARAMETER = String.raw`[ \t]*;[ \t]*(?<name>${HTTP_TOKEN})[ \t]*=[ \t]*(?<value>${HTTP_TOKEN}|${QUOTED_VALUE})`
// Sticky matching consumes the field in order. A quoted value can contain commas and semicolons.
const MEDIA_FIELD = new RegExp(
  String.raw`[ \t]*(?:(?<type>${HTTP_TOKEN}/${HTTP_TOKEN})(?<parameters>(?:${MEDIA_PARAMETER})*)[ \t]*)?(?<separator>,|(?![\s\S]))`,
  "gy"
)
const MEDIA_PARAMETERS = new RegExp(MEDIA_PARAMETER, "g")
const QUALITY = /^(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/

type MediaType = { type: string; parameters: Map<string, string> }

const parseMediaField = (field: string, list: boolean): MediaType[] | null => {
  const entries: MediaType[] = []
  let end = 0
  for (const match of field.matchAll(MEDIA_FIELD)) {
    const { type, parameters, separator } = match.groups!
    if (!list && separator === ",") return null
    end = match.index + match[0].length
    // Empty members carry no preference in an HTTP list.
    if (type === undefined) continue
    const values = new Map<string, string>()
    for (const parameter of parameters!.matchAll(MEDIA_PARAMETERS)) {
      const { name, value } = parameter.groups!
      const key = name!.toLowerCase()
      if (values.has(key)) return null
      values.set(key, value!)
    }
    entries.push({ type: type.toLowerCase(), parameters: values })
  }
  return end === field.length ? entries : null
}

const isOws = (character: string | undefined): boolean => character === " " || character === "\t"

const trimOws = (value: string): string => {
  let start = 0
  let end = value.length
  while (start < end && isOws(value[start])) start += 1
  while (end > start && isOws(value[end - 1])) end -= 1
  return value.slice(start, end)
}

const isUtf8 = (charset: string | undefined): boolean => {
  if (charset === undefined) return true
  const value = charset.startsWith('"') ? charset.slice(1, -1).replace(/\\(.)/g, "$1") : charset
  return value.toLowerCase() === "utf-8"
}

const acceptsMcpMedia = (lines: string[]): boolean => {
  const entries = parseMediaField(lines.join(","), true)
  if (!entries) return false
  const accepted = new Set<string>()
  for (const { type, parameters } of entries) {
    const quality = parameters.get("q")
    if (quality !== undefined && !QUALITY.test(quality)) return false
    if (quality !== undefined && Number(quality) === 0) continue
    // The offered types have no other representation parameters.
    if (!isUtf8(parameters.get("charset"))) continue
    if ([...parameters.keys()].some((name) => name !== "q" && name !== "charset")) continue
    accepted.add(type)
  }
  return accepted.has(JSON_MEDIA) && accepted.has(SSE_MEDIA)
}

type Framing = { declaredLength: number | undefined }

const admissionLines = ({ rawHeaders }: IncomingMessage): Map<string, string[]> => {
  const lines = new Map<string, string[]>()
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!.toLowerCase()
    if (!ADMISSION_HEADERS.has(name)) continue
    const value = rawHeaders[i + 1]!
    const previous = lines.get(name)
    if (previous) previous.push(value)
    else lines.set(name, [value])
  }
  return lines
}

// Reject ambiguous framing before applying either the declared size limit or the media rules.
const framingOf = (lines: Map<string, string[]>, httpVersion: string): 400 | 413 | Framing => {
  const lengths = lines.get("content-length") ?? []
  const transfer = lines.get("transfer-encoding") ?? []
  if (lengths.length > 1 || transfer.length > 1) return 400
  const [lengthHeader] = lengths
  const [transferHeader] = transfer
  if (transferHeader !== undefined) {
    if (lengthHeader !== undefined || httpVersion === "1.0") return 400
    if (trimOws(transferHeader).toLowerCase() !== "chunked") return 400
  }
  let declaredLength: number | undefined
  if (lengthHeader !== undefined) {
    const length = trimOws(lengthHeader)
    if (length === "" || /[^0-9]/.test(length)) return 400
    const parsed = BigInt(length)
    if (parsed > BigInt(MAX_BODY_BYTES)) return 413
    declaredLength = Number(parsed)
  }
  return { declaredLength }
}

const headerAdmission = ({ raw }: FastifyRequest): 400 | 406 | 413 | 415 | Framing => {
  const lines = admissionLines(raw)
  const framing = framingOf(lines, raw.httpVersion)
  if (typeof framing === "number") return framing

  const types = lines.get("content-type") ?? []
  if (types.length !== 1) return 415
  const content = parseMediaField(types[0]!, false)?.[0]
  if (content?.type !== JSON_MEDIA || !isUtf8(content.parameters.get("charset"))) return 415
  const encodings = lines.get("content-encoding") ?? []
  if (encodings.length > 1) return 415
  if (encodings[0] !== undefined && trimOws(encodings[0]).toLowerCase() !== "identity") return 415
  return acceptsMcpMedia(lines.get("accept") ?? []) ? framing : 406
}

const headerValues = ({ rawHeaders }: IncomingMessage, name: string): string[] =>
  rawHeaders
    .filter((_, index) => index % 2 === 1 && rawHeaders[index - 1]!.toLowerCase() === name)
    .map(trimOws)

// The session that a request continues. Each header counts only when sent once with one value: a
// comma can be what is left of two lines. Whether the session exists is for the store to say.
const continuedSession = ({ raw }: FastifyRequest): string | 400 => {
  const versions = headerValues(raw, "mcp-protocol-version")
  if (versions.length !== 1 || versions[0] !== PROTOCOL_VERSION) return 400
  const ids = headerValues(raw, "mcp-session-id")
  const [id] = ids
  return ids.length !== 1 || !id || id.includes(",") ? 400 : id
}

// A missing result means reading was cancelled. The arrival alarm owns the 503 even while
// the response is queued behind an earlier one.
export const readMcpBody = (
  input: Readable,
  response: ServerResponse,
  declaredLength: number | undefined,
  timer: Timer,
  deadline: number,
  abort?: AbortSignal,
  maxBytes = MAX_BODY_BYTES
): Promise<Buffer | 400 | 413 | 503 | undefined> =>
  new Promise((resolve) => {
    let body: Buffer | undefined
    let bytes = 0
    let finished = false
    const finish = (result: Buffer | 400 | 413 | 503 | undefined) => {
      if (finished) return
      finished = true
      input.off("data", onData)
      input.off("end", onEnd)
      input.off("error", onError)
      input.off("close", cancel)
      response.off("finish", cancel)
      response.off("error", cancel)
      response.off("close", cancel)
      abort?.removeEventListener("abort", cancel)
      body = undefined
      resolve(result)
    }
    const cancel = () => finish(undefined)
    const onData = (chunk: unknown) => {
      if (finished) return
      if (timer.now() >= deadline) return finish(503)
      // IncomingMessage supplies Buffer chunks. A decoding reader would lose original bytes.
      if (!Buffer.isBuffer(chunk)) return finish(400)
      if (chunk.length > maxBytes - bytes) return finish(413)
      if (chunk.length === 0) return
      body ??= Buffer.alloc(maxBytes)
      bytes += chunk.copy(body, bytes)
    }
    const onEnd = () => {
      if (timer.now() >= deadline) return finish(503)
      if (declaredLength !== undefined && declaredLength !== bytes) return finish(400)
      finish(body?.subarray(0, bytes) ?? Buffer.alloc(0))
    }
    const onError = () => {
      if (input.destroyed || response.destroyed || response.writableEnded) return cancel()
      finish(400)
    }

    if (response.destroyed || response.writableEnded || input.readableAborted || abort?.aborted) {
      return cancel()
    }
    if (timer.now() >= deadline) return finish(503)
    if (input.readableEnded) return onEnd()
    if (input.destroyed) return cancel()
    input.once("end", onEnd)
    input.once("error", onError)
    input.once("close", cancel)
    response.once("finish", cancel)
    response.once("error", cancel)
    response.once("close", cancel)
    abort?.addEventListener("abort", cancel, { once: true })
    input.on("data", onData)
    // On early completion the HTTP stream may drain; the route no longer retains its chunks.
    input.resume()
  })

// Whether what the response writes now goes to this very connection. Only reads state.
const hasTurn = (response: ServerResponse, connection: Socket): boolean =>
  response.socket === connection && !response.destroyed && canWrite(connection)

// Waits until what the response writes goes to a connection, and gives that connection, or null if
// it is lost. In an HTTP/1 pipeline a response has no socket, and only queues what it writes, until
// the earlier ones end. Node destroys the responses that wait when their connection closes, but only
// those of its own server, so the connection is listened to as well. An injected request has a
// socket of its own on each side: the two are never compared.
const takeTurn = (
  { socket: connection }: IncomingMessage,
  response: ServerResponse,
  signal: AbortSignal
): Promise<Socket | null> =>
  new Promise((resolve) => {
    const finish = () => {
      response.off("socket", finish)
      response.off("close", finish)
      connection.off("close", finish)
      signal.removeEventListener("abort", finish)
      const { socket } = response
      resolve(socket !== null && hasTurn(response, socket) && !signal.aborted ? socket : null)
    }
    response.once("socket", finish)
    response.once("close", finish)
    connection.once("close", finish)
    signal.addEventListener("abort", finish, { once: true })
    // Only now: listening runs the `newListener` of the host, where any of them can already happen.
    if (response.socket !== null || response.destroyed || connection.destroyed || signal.aborted) {
      finish()
    }
  })

// Lets go of an answer that its connection can no longer take, so that nobody waits for it nor sees
// a status that was never sent. What the host already wrote there goes out first.
const dropIfDead = (reply: FastifyReply, connection: Socket): void => {
  const { raw } = reply
  if (raw.headersSent || canWrite(connection)) return
  claim(reply)
  const drop = () => {
    connection.off("finish", drop)
    connection.off("close", drop)
    raw.destroy()
  }
  connection.once("finish", drop)
  connection.once("close", drop)
  if (connection.destroyed || connection.writableFinished) drop()
}

// A request that was let in, with the way to answer it: its authorization is looked at once more
// before whatever is written.
type Exchange = {
  reply: FastifyReply
  deadline: number
  binding: SessionBinding
  expiresAt: number
  // What ends its wait besides its own response: the arrival alarm and the host.
  cancellation: AbortSignal | undefined
  answer: (
    status: AdmissionStatus,
    extra?: { allow?: string; challenge?: string; jsonBody?: Buffer; turn?: Turn }
  ) => undefined
  // The answer that delivers a session, in its turn. Only true says that the client was sent its ID.
  deliver: (jsonBody: Buffer, session: NewSession) => boolean
}

// Work on sessions that has not ended, late included.
type Places = { taken: number; readonly limit: number }

// How a piece of work ends, for the answer to say.
type Outcome = { status: AdmissionStatus; challenge?: string; jsonBody?: Buffer }

// Spec 007, P6b. So far a POST opens a session, completes its initialization and then serves it with
// no tools, a GET has no stream to offer and a DELETE ends a session. app.ts does not call it.
export const registerMcpTransport = async (
  app: FastifyInstance,
  options: McpTransportOptions
): Promise<void> => {
  checkOptions(options)
  const { origin, authorize, sessions, limits, arrivals, clock = systemClock } = options
  const { timer } = arrivals
  const serverInfo = { ...options.serverInfo }
  const openSession = createSessionOpening({ sessions, timer, clock, limits })
  const resource = `${origin}${PATH}`
  const metadata = `resource_metadata="${origin}/.well-known/oauth-protected-resource${PATH}"`
  const requestDeadlineOf = (request: FastifyRequest): number | null => {
    const startedAt = arrivals.of(request)
    return startedAt === null ? null : startedAt + limits.requestMs
  }
  let pending = 0
  const closures: Places = { taken: 0, limit: limits.maxPendingClosures }
  const continuations: Places = { taken: 0, limit: limits.maxPendingContinuations }

  const resolve = async (
    token: string,
    requestDeadline: number,
    response: ServerResponse,
    parserAbort?: AbortSignal
  ): Promise<Resolution> => {
    // One instant, fixed here: time that passes afterwards can only leave less of it.
    const deadline = Math.min(requestDeadline, timer.now() + limits.resolveMs)
    if (pending >= limits.maxPendingResolutions || response.destroyed || parserAbort?.aborted) {
      return UNAVAILABLE
    }
    if (timer.now() >= deadline) return UNAVAILABLE

    const cancel = new AbortController()
    const cancelled = Promise.withResolvers<Resolution>()
    const stopped = () => cancelled.resolve(UNAVAILABLE)
    // Either event ends the wait: if the reply finished during resolution, the request deadline
    // already took it over. A normal end of the incoming body does not end the wait.
    const gone = () => cancel.abort()
    cancel.signal.addEventListener("abort", stopped, { once: true })
    response.once("close", gone)
    response.once("finish", gone)
    parserAbort?.addEventListener("abort", gone, { once: true })
    let release: (() => void) | undefined
    try {
      release = timer.alarm(deadline, () => cancel.abort())
      // Looked at once more, with the timer armed: only with time left is a place taken and
      // anybody asked. The timer is host code, where the request can be lost and another one can
      // enter: nothing runs between these comparisons and the reservation.
      const now = timer.now()
      if (now >= deadline || response.destroyed || parserAbort?.aborted || cancel.signal.aborted) {
        return UNAVAILABLE
      }
      if (pending >= limits.maxPendingResolutions) return UNAVAILABLE
      pending += 1
      const attempt = (async () => authorize({ token, resource, signal: cancel.signal }))()
      // The place is free when the resolver really ends, however late. This also takes a late failure.
      const free = () => {
        pending -= 1
      }
      void attempt.then(free, free)

      const answered: unknown = await Promise.race([attempt, cancelled.promise])
      // An answer can get here before a timer that is already due.
      if (cancel.signal.aborted || timer.now() >= deadline) {
        cancel.abort()
        return UNAVAILABLE
      }
      const { success, data } = RESOLUTION.safeParse(answered)
      if (!success) return UNAVAILABLE
      if (data.kind !== "authorized") return data
      // The date still belongs to the resolver, so its value is taken before anything else runs.
      const expiresAt = data.expiresAt.getTime()
      const { organizationId, subjectId, clientId, reference, authorizationId } = data
      // Read after the wait: it may have expired while the resolver worked.
      if (!(clock.now().getTime() < expiresAt)) return { kind: "unauthenticated" }
      return {
        kind: "authorized",
        binding: { resource, organizationId, subjectId, clientId, reference, authorizationId },
        expiresAt,
      }
    } catch {
      return UNAVAILABLE
    } finally {
      release?.()
      response.off("close", gone)
      response.off("finish", gone)
      parserAbort?.removeEventListener("abort", gone)
      cancel.signal.removeEventListener("abort", stopped)
    }
  }

  const bearerChallenge = (...parameters: string[]) =>
    `Bearer ${[...parameters, metadata].join(", ")}`
  const challenge = (
    reply: FastifyReply,
    deadline: number,
    status: 401 | 403,
    ...parameters: string[]
  ) =>
    emitAdmission(reply, timer, deadline, status, { challenge: bearerChallenge(...parameters) })

  const cancellationOf = (request: FastifyRequest): AbortSignal | undefined => {
    const deadlineAbort = arrivals.deadlineAbort?.(request)
    const parserAbort = arrivals.parserAbort?.(request)
    return deadlineAbort && parserAbort
      ? AbortSignal.any([deadlineAbort, parserAbort])
      : (deadlineAbort ?? parserAbort)
  }

  // A disconnect can end the input first. Keep Fastify from starting its parser on that input.
  const abandon = (reply: FastifyReply): undefined => {
    // An answer that the host started is for the host to end, also when it starts as it is told of the
    // claim.
    if (isAnswered(reply)) return
    claim(reply)
    if (!reply.raw.destroyed && !reply.raw.headersSent) reply.raw.destroy()
  }

  // The entry of every method. Undefined when the request is already answered or gone.
  const admit = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<Exchange | undefined> => {
    if (isAnswered(reply)) return
    reply.header("cache-control", "no-store")
    const deadline = requestDeadlineOf(request)
    // An additional HTTP/1 listener can share this handler but have its own parser limit.
    // Fall back to the Fastify server for injection, which has no accepting HTTP server.
    const listener = request.raw.socket?.server
    const configuredLimit =
      listener && "maxHeadersCount" in listener
        ? listener.maxHeadersCount
        : app.server.maxHeadersCount
    const maxHeadersCount =
      typeof configuredLimit === "number" ? configuredLimit : NODE_HTTP1_DEFAULT_MAX_HEADERS
    // At a positive cap, a delivered list could have lost an Origin or another Authorization line.
    if (maxHeadersCount > 0 && request.raw.rawHeaders.length >= maxHeadersCount * 2) {
      return emitAdmission(reply, timer, deadline, 431)
    }
    const blocked = entryRefusal(request)
    if (blocked !== undefined) return emitAdmission(reply, timer, deadline, blocked)
    // Without the mark of the host the deadline is unknown. It is never started again here.
    if (deadline === null || timer.now() >= deadline) {
      return emitAdmission(reply, timer, deadline, 503)
    }

    const token = BEARER_CREDENTIAL.exec(singleAuthorization(request))?.[1]
    if (!token) return challenge(reply, deadline, 401)

    const authority = await resolve(token, deadline, reply.raw, arrivals.parserAbort?.(request))
    if (isAnswered(reply)) return
    if (authority.kind === "unauthenticated") {
      return challenge(reply, deadline, 401, INVALID_TOKEN)
    }
    if (authority.kind === "insufficient-scope") {
      const scope = 'scope="portfolio:operation:read"'
      return challenge(reply, deadline, 403, 'error="insufficient_scope"', scope)
    }
    if (authority.kind !== "authorized" || timer.now() >= deadline) {
      return emitAdmission(reply, timer, deadline, 503)
    }
    const { binding, expiresAt } = authority
    const validity = { clock, expiresAt, challenge: bearerChallenge(INVALID_TOKEN) }
    admittedValidity.set(request.raw, validity)
    return {
      reply,
      deadline,
      binding,
      expiresAt,
      cancellation: cancellationOf(request),
      answer: (status, extra) =>
        emitAdmission(reply, timer, deadline, status, { ...extra, validity }),
      deliver: (jsonBody, session) =>
        writeAdmission(reply, timer, deadline, 200, { jsonBody, session, validity }),
    }
  }

  // Takes a place for one piece of work on a session, waits in it for the turn of the response, and
  // answers with how the work ends. What the work finds goes out as soon as it is written, and not
  // after a queue where it could have ended. Never answers before that, except for the end of the
  // wait, which `signal` also tells the work. With null, the work takes its own place and turn.
  const work = async (
    { reply, deadline, expiresAt, cancellation, answer }: Exchange,
    places: Places | null,
    operation: (signal: AbortSignal, loss: () => Outcome | undefined) => Promise<Outcome>
  ): Promise<undefined> => {
    const { raw } = reply
    const gone = () => isAnswered(reply) || raw.destroyed || cancellation?.aborted
    const lost = new AbortController()
    const stopped = Promise.withResolvers<Outcome>()
    const stop = () => {
      stopped.resolve({ status: 503 })
      lost.abort()
    }
    // The look before each step, with the same samples as the one before an answer. Nothing runs
    // after these comparisons.
    const loss = (): Outcome | undefined => {
      const wallNow = clock.now().getTime()
      const monotonicNow = timer.now()
      if (gone() || !(monotonicNow < deadline)) return { status: 503 }
      if (!(wallNow < expiresAt)) return { status: 401, challenge: bearerChallenge(INVALID_TOKEN) }
    }
    const end = ({ status, ...extra }: Outcome, turn?: Turn) =>
      gone() ? abandon(reply) : answer(status, { ...extra, turn })
    // The turn in which the store was asked, for the answer to keep to it.
    const asked: { turn?: Turn } = {}
    const free = () => {
      if (places) places.taken -= 1
    }
    raw.once("close", stop)
    raw.once("finish", stop)
    cancellation?.addEventListener("abort", stop, { once: true })
    try {
      const refused = loss()
      if (refused) return end(refused)
      if (places) {
        if (places.taken >= places.limit) return answer(503)
        places.taken += 1
      }
      // Once asked, the store may do it even if nobody waits any longer: there is no undoing and no
      // second try. The place is free when the work really ends, however late. This also takes a
      // late failure, whose cause stays here.
      const begin = async (): Promise<Outcome> => {
        if (places) {
          const connection = await takeTurn(reply.request.raw, raw, lost.signal)
          // All of it again after the wait. The clocks are host code, where the turn can be lost
          // with no event yet: its state is read last, right before the store is asked.
          const late = loss()
          dropIfDead(reply, raw.socket ?? connection ?? reply.request.raw.socket)
          if (late) return late
          if (!connection || !hasTurn(raw, connection)) return { status: 503 }
          asked.turn = { connection, signal: lost.signal }
        }
        return operation(lost.signal, loss)
      }
      const attempt = begin().then(
        (outcome) => {
          free()
          return outcome
        },
        (): Outcome => {
          free()
          return { status: 503 }
        }
      )
      end(await Promise.race([attempt, stopped.promise]), asked.turn)
      if (asked.turn) dropIfDead(reply, raw.socket ?? asked.turn.connection)
    } finally {
      raw.off("close", stop)
      raw.off("finish", stop)
      cancellation?.removeEventListener("abort", stop)
    }
  }

  // One change of a session in the store: done, or a 404 that does not tell why.
  const change = (
    exchange: Exchange,
    places: Places,
    operation: () => Promise<boolean>,
    done: 200 | 202
  ) =>
    work(exchange, places, async () => {
      const changed: unknown = await operation()
      return { status: changed === true ? done : changed === false ? 404 : 503 }
    })

  // A request in a session. Finding it ready only lets the protocol go on: it is what the store saw
  // then, and no permission for anything that a tool would do.
  const serve = (exchange: Exchange, sessionId: string, message: McpRequest) =>
    work(exchange, continuations, async (signal, loss) => {
      const session = SESSION_VIEW.parse(await sessions.find(sessionId, exchange.binding))
      if (!session) return { status: 404 }
      if (!session.ready) return { status: 400 }
      const call = sdkCallOf(message)
      if (typeof call === "number") return { status: 200, jsonBody: errorBody(call, message.id) }
      const refused = loss()
      if (refused) return refused
      const result = await continueWithSdk(resource, call, signal)
      if (result.kind !== "answered") return { status: 503 }
      return { status: 200, jsonBody: jsonBodyOf(result.reply) }
    })

  // A new session, whatever session the request names. The SDK agrees and the response gets its turn
  // first, so that the answer only waits for the ID and goes out as soon as it is written. One place
  // of the opening covers it all, and its answer is the delivery.
  const initialize = (exchange: Exchange, message: InitializeMessage) =>
    work(exchange, null, async (signal) => {
      const { reply, deadline, binding, expiresAt, deliver } = exchange
      let jsonBody: Buffer | undefined
      let turn: Socket | null | undefined
      await openSession({
        binding,
        authorizationExpiresAt: new Date(expiresAt),
        deadline,
        signal,
        negotiate: async (lost) => {
          const server = createMcpSdkServer(serverInfo)
          const result = await initializeWithSdk(server, resource, message, lost)
          if (result.kind !== "initialized") return false
          jsonBody = jsonBodyOf(result.reply)
          turn = await takeTurn(reply.request.raw, reply.raw, lost)
          return turn !== null
        },
        canDeliver: () => !isAnswered(reply) && !!turn && hasTurn(reply.raw, turn),
        prepareEmission: (id, sessionExpiresAt) => {
          const body = jsonBody
          const connection = turn
          if (!body || !connection || typeof id !== "string" || !SESSION_ID.test(id)) return null
          return () => deliver(body, { id, expiresAt: sessionExpiresAt, connection, signal })
        },
      })
      dropIfDead(reply, reply.raw.socket ?? turn ?? reply.request.raw.socket)
      // Only for what was not answered yet, so never after a delivery. If the authorization is what
      // was lost, the look before this answer turns it into the 401.
      return { status: 503 }
    })

  const receiveMessage = async (request: FastifyRequest, reply: FastifyReply) => {
    const exchange = await admit(request, reply)
    if (!exchange) return
    const { deadline, binding, cancellation, answer } = exchange
    const admission = headerAdmission(request)
    if (typeof admission === "number") return answer(admission)

    const body = await readMcpBody(
      request.raw,
      reply.raw,
      admission.declaredLength,
      timer,
      deadline,
      cancellation
    )
    if (body === undefined) return abandon(reply)
    if (typeof body === "number") return answer(body)
    if (isAnswered(reply) || reply.raw.destroyed) return
    if (timer.now() >= deadline) return answer(503)

    const message = parseMcpMessage(body)
    if (typeof message === "number") return answer(400, { jsonBody: errorBody(message, null) })
    const { id, method, params } = message
    if (method === "initialize" && id !== undefined) {
      const initialization = { ...message, id }
      return isInitializeMessage(initialization)
        ? initialize(exchange, initialization)
        : answer(200, { jsonBody: errorBody(-32602, id) })
    }
    // With an ID, `notifications/initialized` is a request, and no request has this method.
    if (id === undefined && method !== INITIALIZED) return answer(400)
    const sessionId = continuedSession(request)
    if (sessionId === 400) return answer(400)
    if (id !== undefined) return serve(exchange, sessionId, { ...message, id })
    if (!META_ONLY_PARAMS.safeParse(params).success) return answer(400)
    return change(exchange, continuations, () => sessions.markReady(sessionId, binding), 202)
  }

  // No SSE stream is offered, so the session, if any, does not matter.
  const refuseStream = async (request: FastifyRequest, reply: FastifyReply) => {
    const exchange = await admit(request, reply)
    exchange?.answer(405, { allow: OTHER_METHODS })
  }

  const endSession = async (request: FastifyRequest, reply: FastifyReply) => {
    const exchange = await admit(request, reply)
    if (!exchange) return
    const { deadline, binding, cancellation, answer } = exchange
    const framing = framingOf(admissionLines(request.raw), request.raw.httpVersion)
    if (typeof framing === "number") return answer(framing)
    const id = continuedSession(request)
    if (id === 400 || framing.declaredLength) return answer(400)

    // Nothing may come in the body. This also covers a chunked one, refused at its first byte.
    const body = await readMcpBody(
      request.raw,
      reply.raw,
      framing.declaredLength,
      timer,
      deadline,
      cancellation,
      0
    )
    if (body === undefined) return abandon(reply)
    if (typeof body === "number") return answer(body === 413 ? 400 : body)
    return change(exchange, closures, () => sessions.close(id, binding), 200)
  }

  await app.register(async (scope) => {
    // Own admission and body reading here. Fastify's request logger can put the raw URL in late-send
    // warnings; the host records its own safe lifecycle events via a separate logger.
    const route = (receive: (request: FastifyRequest, reply: FastifyReply) => Promise<void>) => {
      const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
        await receive(request, reply)
        if (!reply.sent && reply.raw.headersSent) await hostEnds(reply.raw)
      }
      return {
        config: { [REQUEST_MS]: limits.requestMs },
        logLevel: "silent" as const,
        onRequest: handler,
        errorHandler: (_error: unknown, request: FastifyRequest, reply: FastifyReply) => {
          emitAdmission(reply, timer, requestDeadlineOf(request), 500)
        },
        handler,
      }
    }
    scope.post(PATH, route(receiveMessage))
    scope.get(PATH, { ...route(refuseStream), exposeHeadRoute: false })
    scope.delete(PATH, route(endSession))
  })
}
