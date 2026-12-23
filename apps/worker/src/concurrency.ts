export type Limiter = <T>(signal: AbortSignal, work: () => Promise<T>) => Promise<T>

// Runs at most `max` pieces of work at once, in arrival order. Work whose signal is aborted before
// it starts is discarded: it rejects with the reason of the abort and takes no slot.
export const createLimiter = (max: number): Limiter => {
  let running = 0
  const waiting = new Set<() => void>()

  const acquire = async (signal: AbortSignal): Promise<void> => {
    if (running < max) {
      running++
      return
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const leave = () => {
      waiting.delete(resolve)
      reject(signal.reason)
    }
    waiting.add(resolve)
    signal.addEventListener("abort", leave, { once: true })
    try {
      await promise
    } finally {
      signal.removeEventListener("abort", leave)
    }
  }

  // A finished job hands its slot over, so a newcomer cannot take it first.
  const release = (): void => {
    const [next] = waiting
    if (!next) {
      running--
      return
    }
    waiting.delete(next)
    next()
  }

  return async (signal, work) => {
    signal.throwIfAborted()
    await acquire(signal)
    try {
      // The abort may arrive between the handover and this point.
      signal.throwIfAborted()
      return await work()
    } finally {
      release()
    }
  }
}
