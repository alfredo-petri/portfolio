// What the transport needs from its host (Spec 007, sections 3 and 4). Nothing here comes from the
// client, and only the resolver sees the credential.
import type { FastifyReply, FastifyRequest } from "fastify"

export type AuthorizationResult =
  | {
      kind: "authorized"
      // Opaque reference for revalidating the authorization. Rotation can change this reference
      // without changing the internal ID.
      reference: string
      // Stable, nonempty internal ID supplied by the trusted resolver, separate from the reference.
      authorizationId: string
      organizationId: string
      subjectId: string
      clientId: string
      expiresAt: Date
    }
  | { kind: "unauthenticated" | "insufficient-scope" | "unavailable" }

// `signal` is aborted when the answer is no longer wanted: the deadline passed or the client left.
// The call still has to settle, because its place stays taken until it does.
export type AuthorizationResolver = (input: {
  token: string
  resource: string
  signal: AbortSignal
}) => Promise<AuthorizationResult>

// When each request arrived, on the monotonic timer that the transport also uses. The host runs
// `mark` as its first `onRequest` hook, before any other: what runs ahead of it is not counted.
export type Arrivals = {
  timer: Timer
  // Only the first mark of a request counts.
  mark: (request: FastifyRequest, reply: FastifyReply, done: () => void) => void
  // Null when the request was not marked: its deadline is unknown, so it is refused.
  of: (request: FastifyRequest) => number | null
  // The original arrival alarm, independent of when a queued reply reaches the socket.
  deadlineAbort?: (request: FastifyRequest) => AbortSignal | undefined
  // Opt-in HTTP/1 host cancellation, including replies queued behind another response.
  parserAbort?: (request: FastifyRequest) => AbortSignal | undefined
}

// Injected by the host: there is no production default yet. All are positive integers.
export type McpLimits = {
  // Everything that answers one request, counted from its arrival on the monotonic timer.
  requestMs: number
  // The resolver, never beyond what is left of the request.
  resolveMs: number
  // Calls to the resolver that have not settled, late ones included, in this instance.
  maxPendingResolutions: number
  // Sessions being closed by a DELETE, each from before it waits for the turn of its response until
  // the store settles, late ones included, in this instance. Neither the resolver nor the
  // compensation of an opening takes these places.
  maxPendingClosures: number
  // POSTs that continue a session, in this instance: each from before it waits for the turn of its
  // response until the store and the exchange with the SDK end, late included. These places are
  // apart from all the others.
  maxPendingContinuations: number
  // Each `initialize` in this instance, in one place from before the SDK to the real end of it all:
  // the SDK closed, the store answered and the session that was not delivered closed again.
  maxPendingOpenings: number
  // The longest life of a session, never beyond its authorization and never renewed.
  sessionTtlMs: number
}

export type Timer = {
  // Monotonic milliseconds.
  now: () => number
  // Runs `expire` asynchronously, once and no earlier than `at` on this same clock.
  // The returned function cancels the alarm.
  alarm: (at: number, expire: () => void) => () => void
}

// The authority fields come from the validated resolver result for the current request.
export type SessionBinding = {
  resource: string
  organizationId: string
  subjectId: string
  clientId: string
  reference: string
  authorizationId: string
}

export type SessionStore = {
  // Opens an unready session until the supplied instant (exclusive), taking snapshots of
  // the binding and expiry. Null if full or if the expiry is invalid or already reached.
  open: (binding: SessionBinding, expiresAt: Date) => Promise<string | null>
  // Null when it is unknown, expired, gone or any binding field differs (including either
  // the reference or the authorization ID). The ready view is detached from stored state.
  find: (id: string, binding: SessionBinding) => Promise<{ ready: boolean } | null>
  // Checks and changes in one step, whatever `find` said before. False if the session is by then
  // unknown, expired, gone or bound to anything else. Does not renew the expiry.
  markReady: (id: string, binding: SessionBinding) => Promise<boolean>
  // Checks the same conditions and removes the session atomically, even before it is ready.
  // False if no matching live session was closed.
  close: (id: string, binding: SessionBinding) => Promise<boolean>
}
