import { describe, expect, it } from "vitest"

describe("gate proof failure", () => {
  it("fails on purpose", () => {
    expect(1).toBe(2)
  })
})
