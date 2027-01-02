import type { Clock } from "@portfolio/shared-kernel"

import type { SessionBinding, SessionStore, Timer } from "./ports.ts"

// `validity-lost` is about the authority or the session itself; `unavailable` covers the request
// deadline, the lack of a place, the store and an emission that did not take the ID.
type OpeningResult = "opened" | "unavailable" | "validity-lost" | "cancelled"

type OpeningRequest = {
  binding: SessionBinding
  // Null when unknown: nothing is opened without a validity.
  authorizationExpiresAt: Date | null
  // The original monotonic deadline of the request, null when unknown. Never counted again here.
  deadline: number | null
  // Aborted by the host when the client leaves.
  signal: AbortSignal
  // What has to be settled before the store is asked, in the same place as the opening. Its signal
  // is aborted once the request is lost, and the place stays taken until this really ends. Only
  // true goes on to the store.
  negotiate?: (signal: AbortSignal) => Promise<boolean>
  // Whether the answer can still be delivered. Asked after the last clock and right before the store,
  // for what no event has told yet: it only reads state, and never runs code of the host.
  canDeliver?: () => boolean
  // Prepares the answer and returns its actual write, both synchronous. Null refuses the ID. Only
  // true from the write confirms that this ID was emitted; false when something else replaced it.
  // The write is the last to look at the expiry of the session.
  prepareEmission: (id: string, expiresAt: number) => (() => boolean) | null
}

type OpeningOptions = {
  sessions: Pick<SessionStore, "open" | "close">
  timer: Timer
  clock: Clock
  limits: {
    // Openings that have not settled in this instance: each from before its negotiation to the end
    // of its compensation, late ones included.
    maxPendingOpenings: number
    // The longest life of a session, never beyond its authorization and never renewed.
    sessionTtlMs: number
  }
}

const isPositiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0

export const createSessionOpening = ({ sessions, timer, clock, limits }: OpeningOptions) => {
  const { maxPendingOpenings, sessionTtlMs } = limits
  if (!isPositiveInteger(maxPendingOpenings) || !isPositiveInteger(sessionTtlMs)) {
    throw new TypeError("MCP session opening: limits must be positive integers")
  }
  let pending = 0

  return async (request: OpeningRequest): Promise<OpeningResult> => {
    const { deadline, signal, negotiate, canDeliver, prepareEmission } = request
    const { resource, organizationId, subjectId, clientId, reference, authorizationId } =
      request.binding
    const binding = { resource, organizationId, subjectId, clientId, reference, authorizationId }
    const expiresAt = Math.min(
      request.authorizationExpiresAt?.getTime() ?? Number.NaN,
      clock.now().getTime() + sessionTtlMs
    )

    let result: OpeningResult | undefined
    // One sample of each clock, and both are host code: reading one can take time or lose the
    // request. The monotonic one is read last, and everything is decided after it with no other
    // call. The validity is the one sampled just before, since the two are not read at once.
    // Written so that an unknown instant (NaN) is a loss too.
    const loss = (): OpeningResult | undefined => {
      const wallNow = clock.now().getTime()
      const monotonicNow = timer.now()
      if (result !== undefined) return result
      if (signal.aborted) return "cancelled"
      if (deadline === null || !(monotonicNow < deadline)) return "unavailable"
      if (!(wallNow < expiresAt)) return "validity-lost"
    }

    const refused = loss()
    if (refused !== undefined) return refused
    if (deadline === null || pending >= maxPendingOpenings) return "unavailable"

    const answered = Promise.withResolvers<OpeningResult>()
    const ended = new AbortController()
    let cancelAlarm: (() => void) | undefined
    const cancelled = () => finish("cancelled")
    // Any number of calls releases once.
    const release = () => {
      signal.removeEventListener("abort", cancelled)
      const cancel = cancelAlarm
      cancelAlarm = undefined
      cancel?.()
    }
    const finish = (outcome: OpeningResult) => {
      result ??= outcome
      answered.resolve(result)
      release()
      ended.abort()
    }
    cancelAlarm = timer.alarm(deadline, () => finish("unavailable"))
    signal.addEventListener("abort", cancelled, { once: true })
    // Looked at once more, with the alarm armed: only with time left is a place taken and the
    // store asked. The timer and the clocks are host code, and another request can enter there:
    // nothing runs between this comparison and the reservation.
    const lostArming = loss()
    if (lostArming !== undefined || pending >= maxPendingOpenings) {
      finish(lostArming ?? "unavailable")
      return answered.promise
    }
    pending += 1

    const handOver = (id: string): OpeningResult => {
      const lost = loss()
      if (lost !== undefined) return lost
      const write = prepareEmission(id, expiresAt)
      if (write === null) return "unavailable"
      // From here the write decides: a disconnection that it causes cannot disown an emitted ID.
      release()
      // Preparing and releasing take time and can run host code: nothing runs after this check.
      const lostMeanwhile = loss()
      if (lostMeanwhile !== undefined) return lostMeanwhile
      return write() ? "opened" : "unavailable"
    }

    // It outlives the request when `negotiate`, `open` or `close` are late, and never rejects.
    const attempt = async () => {
      let id: string | null = null
      let outcome: OpeningResult = "unavailable"
      try {
        let refusal: OpeningResult | undefined
        if (negotiate) {
          const agreed = await negotiate(ended.signal)
          refusal = loss() ?? (agreed ? undefined : "unavailable")
        }
        if (canDeliver?.() === false) refusal ??= "unavailable"
        if (refusal !== undefined) outcome = refusal
        else {
          id = await sessions.open({ ...binding }, new Date(expiresAt))
          // The store also refuses a validity that ended while it worked: that is no lack of room.
          outcome = id === null ? (loss() ?? "unavailable") : handOver(id)
        }
      } catch {
        // The cause stays here: it can carry data of the negotiation, the store or the emission.
      }
      finish(outcome)
      if (id !== null && outcome !== "opened") {
        try {
          await sessions.close(id, { ...binding })
        } catch {
          // Not repeated: the session still ends at its own expiry.
        }
      }
      // The place is free only now, however late.
      pending -= 1
    }

    void attempt()
    return answered.promise
  }
}
