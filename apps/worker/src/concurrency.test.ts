import { describe, expect, it } from "vitest"

import { createLimiter } from "./concurrency.ts"

const deferred = () => Promise.withResolvers<void>()
const settle = () => new Promise((resolve) => setImmediate(resolve))
const { signal } = new AbortController()

describe("createLimiter", () => {
  it("starts waiting work in order, one per released slot", async () => {
    const limit = createLimiter(2)
    const gates = [deferred(), deferred(), deferred(), deferred()]
    const started: number[] = []
    const results = gates.map((gate, index) =>
      limit(signal, async () => {
        started.push(index)
        await gate.promise
        return index
      })
    )
    await settle()
    expect(started).toEqual([0, 1])

    gates[1]!.resolve()
    await results[1]
    await settle()
    expect(started).toEqual([0, 1, 2])

    for (const gate of gates) gate.resolve()
    expect(await Promise.all(results)).toEqual([0, 1, 2, 3])
    expect(started).toEqual([0, 1, 2, 3])
  })

  it("releases the slot when the work fails", async () => {
    const limit = createLimiter(1)
    const failed = limit(signal, async () => {
      throw new Error("job failed")
    })
    const next = limit(signal, async () => "ran")
    await expect(failed).rejects.toThrow("job failed")
    expect(await next).toBe("ran")
    expect(await limit(signal, async () => "ran again")).toBe("ran again")
  })

  it("discards work aborted while it waits and keeps the slot for the next one", async () => {
    const limit = createLimiter(1)
    const gate = deferred()
    const started: string[] = []
    const run = (name: string, workSignal = signal) =>
      limit(workSignal, async () => {
        started.push(name)
        await gate.promise
      })
    const running = run("running")
    const waiting = new AbortController()
    const aborted = run("aborted", waiting.signal)
    const next = run("next")

    waiting.abort(new Error("job expired"))
    await expect(aborted).rejects.toThrow("job expired")

    gate.resolve()
    await Promise.all([running, next])
    expect(started).toEqual(["running", "next"])
    await run("later")
    expect(started).toEqual(["running", "next", "later"])
  })

  it("does not start work that arrives already aborted", async () => {
    const limit = createLimiter(1)
    const started: string[] = []
    const expired = AbortSignal.abort(new Error("already expired"))
    await expect(limit(expired, async () => void started.push("expired"))).rejects.toThrow(
      "already expired"
    )
    expect(started).toEqual([])
    expect(await limit(signal, async () => "ran")).toBe("ran")
  })

  it("never starts aborted work nor loses the slot when the abort races the handover", async () => {
    for (let ticks = 0; ticks < 12; ticks++) {
      const limit = createLimiter(1)
      const gate = deferred()
      const running = limit(signal, () => gate.promise)
      const waiting = new AbortController()
      let startedAfterAbort = false
      const raced = limit(waiting.signal, async () => {
        startedAfterAbort = waiting.signal.aborted
      }).catch(() => undefined)

      gate.resolve()
      for (let tick = 0; tick < ticks; tick++) await Promise.resolve()
      waiting.abort(new Error("job expired"))
      await Promise.all([running, raced])
      expect(startedAfterAbort).toBe(false)
      expect(await limit(signal, async () => "ran")).toBe("ran")
    }
  })
})
