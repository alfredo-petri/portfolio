import { describe, expect, it } from "vitest"

import { isUuid, uuidv7 } from "./ids.ts"

describe("isUuid", () => {
  it.each([
    ["v4", "3f1c1e1a-7b2d-4c3e-9f10-1a2b3c4d5e6f"],
    ["v7", uuidv7()],
  ])("accepts a %s UUID", (_version, value) => {
    expect(isUuid(value)).toBe(true)
  })

  it.each([
    ["v1", "6ba7b810-9dad-11d1-80b4-00c04fd430c8"],
    ["v5", "886313e1-3b8a-5372-9b90-0c9aee199e5d"],
    ["nil", "00000000-0000-0000-0000-000000000000"],
    ["a wrong variant", "3f1c1e1a-7b2d-4c3e-cf10-1a2b3c4d5e6f"],
    ["not a UUID", "key-1"],
  ])("rejects %s", (_label, value) => {
    expect(isUuid(value)).toBe(false)
  })
})

describe("uuidv7", () => {
  it("encodes the timestamp in the first 48 bits and sorts by time", () => {
    const earlier = uuidv7(1_700_000_000_000)
    const later = uuidv7(1_700_000_000_001)

    expect(earlier.slice(0, 13).replace("-", "")).toBe(
      (1_700_000_000_000).toString(16).padStart(12, "0")
    )
    expect(earlier < later).toBe(true)
    expect(earlier[14]).toBe("7")
  })
})
