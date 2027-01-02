import { describe, expect, it } from "vitest"

import { DEFAULT_LOCK_DAYS, lockEnded } from "./object-locks.ts"

describe("end of the lock of an object (Spec 004, 8.1)", () => {
  const DAY = 24 * 60 * 60 * 1000
  const CREATED = Date.parse("2026-12-26T12:00:00.000Z")

  it("lasts what the bucket has for each prefix", () => {
    expect(DEFAULT_LOCK_DAYS).toEqual({ daily: 7, weekly: 28, monthly: 92, erasures: 100 })
  })

  it.each([
    [CREATED, CREATED + 100 * DAY - 1, false],
    [CREATED, CREATED + 100 * DAY, true],
    // Nothing is proved without both instants.
    [null, CREATED, false],
    [undefined, CREATED, false],
    [Number.NaN, CREATED, false],
    [CREATED, Number.NaN, false],
  ])("created at %s and seen at %s: %s", (createdAt, now, expected) => {
    expect(lockEnded(createdAt, 100, now)).toBe(expected)
  })
})
