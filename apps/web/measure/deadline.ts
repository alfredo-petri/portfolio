/** One limit for everything that a measurement waits for, however many waits there are. */
export interface Deadline {
  readonly expired: () => boolean
  /** What is left, for a wait that has a limit of its own. Never 0, which would mean none. */
  readonly left: () => number
  /** The value, or nothing if it does not come in time. A failure in time is still a failure. */
  readonly within: <T>(value: Promise<T>) => Promise<T | undefined>
  /** Ends every wait that is still open, so that none outlives the measurement. */
  readonly stop: () => void
}

export const deadlineIn = (milliseconds: number): Deadline => {
  const end = Date.now() + milliseconds
  const open = new Set<() => void>()
  let over = false
  const stop = () => {
    over = true
    clearTimeout(timer)
    for (const release of [...open]) release()
  }
  const timer = setTimeout(stop, milliseconds)
  return {
    expired: () => over,
    left: () => Math.max(1, end - Date.now()),
    within: <T>(value: Promise<T>) =>
      new Promise<T | undefined>((resolve, reject) => {
        const release = () => {
          open.delete(release)
          resolve(undefined)
        }
        // The one that comes later goes nowhere, and its failure is not an unhandled one.
        value.then(
          (result) => {
            open.delete(release)
            resolve(result)
          },
          (error: unknown) => {
            open.delete(release)
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        )
        // What is already here counts, even when the limit has passed.
        if (over) setTimeout(release)
        else open.add(release)
      }),
    stop,
  }
}
