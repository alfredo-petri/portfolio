import type { Deadline } from "./deadline.ts"

/** How long nothing may happen before a page is taken for one that has nothing else to do. */
export const STABLE_MS = 500
/** What is left between a try that failed and the next one. */
const RETRY_MS = 50

/** Counts what happens in a page, for the waits that need to know that nothing did. */
export const activityOf = () => {
  let turn = 0
  let wake = () => {}
  return {
    turn: (): number => turn,
    changed: (): void => {
      turn += 1
      wake()
    },
    /** Ends once nothing happened for all that time, or says no at the limit. */
    quiet: async (deadline: Deadline, milliseconds = STABLE_MS): Promise<boolean> => {
      while (!deadline.expired()) {
        const before = turn
        let timer: NodeJS.Timeout | undefined
        await deadline.within(
          new Promise<void>((resolve) => {
            wake = resolve
            timer = setTimeout(resolve, milliseconds)
          })
        )
        clearTimeout(timer)
        if (turn === before) return !deadline.expired()
      }
      return false
    },
  }
}
export type Activity = ReturnType<typeof activityOf>

/**
 * Whether the page was ready before the limit: its document loaded, its islands started, nothing that it
 * asked for was still on its way, and then nothing happened for a while and for one more frame. Any of
 * them that fails or does not come starts again, and at the limit the answer is no: a wait that ended by
 * itself never says that the page was ready.
 */
export const untilReady = async ({
  deadline,
  activity,
  loaded,
  started,
  settled,
  nextFrame,
}: {
  readonly deadline: Deadline
  readonly activity: Activity
  readonly loaded: () => Promise<unknown>
  readonly started: () => Promise<boolean>
  /** Whether nothing is on its way, once it is so or at the limit. */
  readonly settled: () => Promise<boolean>
  readonly nextFrame: () => Promise<boolean>
}): Promise<boolean> => {
  const round = async (): Promise<boolean> => {
    // It gives nothing back, and fails when it does not come in time.
    if ((await deadline.within(loaded().then(() => true))) !== true) return false
    if ((await deadline.within(started())) !== true) return false
    if (!(await settled()) || !(await activity.quiet(deadline))) return false
    const turn = activity.turn()
    // The page only answers when it has done what it had to do.
    if ((await deadline.within(nextFrame())) !== true) return false
    if ((await deadline.within(started())) !== true) return false
    return (await settled()) && activity.turn() === turn
  }
  while (!deadline.expired()) {
    // One that fails may only say that the page is on its way to another document.
    if (await round().catch(() => false)) return true
    await activity.quiet(deadline, RETRY_MS)
  }
  return false
}
