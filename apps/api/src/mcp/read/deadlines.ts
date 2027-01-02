// Milliseconds since the transport received the request, on a monotonic timer. Each limit covers the
// wait for a connection, the statements and the commit of one transaction.
export const ADMITTED_BY_MS = 500
export const READ_BY_MS = 1_200
export const FINISHED_BY_MS = 1_400
// The authority is confirmed last, after everything else that the answer waits for. From then on, the
// state does not leave, not even if its release was confirmed in time.
export const CONFIRMED_BY_MS = 1_500
// A missing operation and one of another holder are both answered at this instant, so that nothing
// about their records shows in the time. The edge gives up after 2 s: the rest is left to send.
export const HIDDEN_ANSWER_AT_MS = 1_500
// For the attempt of a transaction that only ended after its answer.
export const LATE_FINISH_BUDGET_MS = 200

export type MonotonicTimer = {
  now: () => number
  // `reached` never resolves before the instant, nor after `cancel`.
  alarm: (at: number) => { reached: Promise<void>; cancel: () => void }
}

export const systemTimer: MonotonicTimer = {
  now: () => performance.now(),
  alarm: (at) => {
    let timeout: NodeJS.Timeout | undefined
    const reached = new Promise<void>((resolve) => {
      const wait = () => {
        const left = at - performance.now()
        if (left <= 0) return resolve()
        timeout = setTimeout(wait, Math.ceil(left))
      }
      wait()
    })
    return { reached, cancel: () => clearTimeout(timeout) }
  },
}
