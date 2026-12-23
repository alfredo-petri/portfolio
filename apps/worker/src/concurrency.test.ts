import { describe, expect, it } from "vitest"

import { createLimiter } from "./concurrency.ts"

const deferred = () => Promise.withResolvers<void>()

describe("createLimiter", () => {
  it("starts waiting work in order, one per released slot", async () => {
    const limit = createLimiter(2)
    const gates = [deferred(), deferred(), deferred(), deferred()]
    const started: number[] = []
    const results = gates.map((gate, index) =>
      limit(async () => {
        started.push(index)
        await gate.promise
        return index
      })
    )
    expect(started).toEqual([0, 1])

    gates[1]!.resolve()
    await results[1]
    await Promise.resolve()
    expect(started).toEqual([0, 1, 2])

    for (const gate of gates) gate.resolve()
    expect(await Promise.all(results)).toEqual([0, 1, 2, 3])
    expect(started).toEqual([0, 1, 2, 3])
  })

  it("releases the slot when the work fails", async () => {
    const limit = createLimiter(1)
    const failed = limit(async () => {
      throw new Error("job failed")
    })
    const next = limit(async () => "ran")
    await expect(failed).rejects.toThrow("job failed")
    expect(await next).toBe("ran")
    expect(await limit(async () => "ran again")).toBe("ran again")
  })
})
