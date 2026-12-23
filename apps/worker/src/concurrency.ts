export type Limiter = <T>(work: () => Promise<T>) => Promise<T>

// Runs at most `max` pieces of work at once, in arrival order.
export const createLimiter = (max: number): Limiter => {
  let running = 0
  const waiting: (() => void)[] = []
  return async (work) => {
    if (running < max) running++
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      return await work()
    } finally {
      // A finished job hands its slot over, so a newcomer cannot take it first.
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
}
