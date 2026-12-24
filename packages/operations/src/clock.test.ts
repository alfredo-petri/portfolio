import { describe, expect, it } from "vitest"

import { ManualClock, PostgresClock, toUtcTimestamp } from "./clock.ts"

describe("operation clock", () => {
  it("reads the PostgreSQL clock with clock_timestamp and formats UTC", async () => {
    const calls: string[] = []
    const instant = new Date("2026-12-23T12:34:56.789Z")
    const clock = new PostgresClock({
      query: async (text: string) => {
        calls.push(text)
        return { rows: [{ now: instant }] }
      },
    })
    expect(calls).toEqual([])
    const now = await clock.now()
    expect(calls).toEqual(["select clock_timestamp() as now"])
    expect(now.toISOString()).toBe("2026-12-23T12:34:56.789Z")
    expect(toUtcTimestamp(now)).toBe("2026-12-23T12:34:56.789Z")

    const stringClock = new PostgresClock({
      query: async () => ({ rows: [{ now: "2026-12-23T12:34:56+00:00" }] }) as never,
    })
    expect(toUtcTimestamp(await stringClock.now())).toBe("2026-12-23T12:34:56.000Z")
  })

  it("fails closed when the database clock returns no valid instant", async () => {
    const clock = new PostgresClock({ query: async () => ({ rows: [] }) })
    await expect(clock.now()).rejects.toThrow(/clock/)
  })

  it("advances an injected manual clock without reading the system time", async () => {
    const clock = new ManualClock("2026-12-23T00:00:00.000Z")
    expect(toUtcTimestamp(await clock.now())).toBe("2026-12-23T00:00:00.000Z")
    clock.advance(7 * 24 * 60 * 60 * 1000)
    expect(toUtcTimestamp(await clock.now())).toBe("2026-12-30T00:00:00.000Z")
  })
})
