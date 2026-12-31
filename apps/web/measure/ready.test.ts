import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { deadlineIn } from "./deadline.ts"
import { activityOf, untilReady } from "./ready.ts"

const NEVER = new Promise<never>(() => {})
beforeEach(() => void vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe("while in which nothing happens", () => {
  it("starts again with each change, and is not one at the limit", async () => {
    const activity = activityOf()
    const deadline = deadlineIn(2_000)
    let quiet: boolean | undefined
    void activity.quiet(deadline).then((value) => (quiet = value))
    for (let turn = 0; turn < 3; turn++) {
      await vi.advanceTimersByTimeAsync(400)
      activity.changed()
    }
    await vi.advanceTimersByTimeAsync(499)
    expect(quiet).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(quiet).toBe(true)
    // There is not enough left for another one.
    void activity.quiet(deadline).then((value) => (quiet = value))
    await vi.advanceTimersByTimeAsync(300)
    expect(quiet).toBe(false)
    expect(await activity.quiet(deadline)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("a page that is ready", () => {
  const LIMIT = 5_000
  type Steps = Parameters<typeof untilReady>[0]
  const yes = () => Promise.resolve(true)
  /** What it says and when, with each step given by a test. */
  const run = async (change: (steps: Steps) => Partial<Steps> = () => ({})) => {
    const steps: Steps = {
      ...{ deadline: deadlineIn(LIMIT), activity: activityOf() },
      ...{ loaded: () => Promise.resolve(), started: yes, settled: yes, nextFrame: yes },
    }
    const began = Date.now()
    const waiting = untilReady({ ...steps, ...change(steps) }).then((ready) => ({
      ready,
      after: Date.now() - began,
    }))
    await vi.advanceTimersByTimeAsync(LIMIT)
    const result = await waiting
    steps.deadline.stop()
    expect(vi.getTimerCount()).toBe(0)
    return result
  }

  it("is one that did all of it and then nothing else for a while", async () => {
    expect(await run()).toEqual({ ready: true, after: 500 })
  })

  it("never is one because a step failed, said no or did not come", async () => {
    for (const step of ["loaded", "started", "settled", "nextFrame"] as const) {
      const failing = vi.fn(() => Promise.reject(new Error("closed")))
      expect(await run(() => ({ [step]: failing })), step).toEqual({ ready: false, after: LIMIT })
      // It asks again, and not without a pause.
      expect(failing.mock.calls.length, step).toBeGreaterThan(1)
      expect(failing.mock.calls.length, step).toBeLessThanOrEqual(LIMIT / 50 + 1)
      const no = vi.fn(() => Promise.resolve(false))
      if (step === "loaded") continue
      expect(await run(() => ({ [step]: no })), step).toEqual({ ready: false, after: LIMIT })
      expect(no.mock.calls.length, step).toBeLessThanOrEqual(LIMIT / 50 + 1)
    }
    for (const step of ["loaded", "started", "nextFrame"] as const) {
      expect(await run(() => ({ [step]: () => NEVER })), step).toEqual({
        ready: false,
        after: LIMIT,
      })
    }
    // As the real ones do, they say no only at the limit.
    for (const step of ["started", "settled"] as const) {
      const late = ({ deadline }: Steps) => ({
        [step]: () => deadline.within(NEVER).then(() => false),
      })
      expect(await run(late), step).toEqual({ ready: false, after: LIMIT })
    }
  })

  it("starts again when something happens, up to its last moment", async () => {
    // Something at the end of the while, during the frame and while the islands are looked at again.
    const at = vi.fn()
    for (const step of ["nextFrame", "started", "settled"] as const) {
      let calls = 0
      const result = await run(({ activity }) => ({
        [step]: () => {
          calls += 1
          // The first look at the islands and at the network comes before the while.
          if (calls === (step === "nextFrame" ? 1 : 2)) {
            at(step)
            activity.changed()
          }
          return yes()
        },
      }))
      expect(result, step).toEqual({ ready: true, after: 1_050 })
    }
    expect(at).toHaveBeenCalledTimes(3)
    // A page that never stops is not ready.
    const restless = ({ activity }: Steps) => {
      const timer = setInterval(activity.changed, 400)
      setTimeout(() => clearInterval(timer), LIMIT)
      return {}
    }
    expect(await run(restless)).toEqual({ ready: false, after: LIMIT })
  })

  it("is one again after an error that passed", async () => {
    let calls = 0
    const result = await run(() => ({
      nextFrame: () => ((calls += 1) === 1 ? Promise.reject(new Error("another document")) : yes()),
    }))
    expect(result).toEqual({ ready: true, after: 1_050 })
  })
})
