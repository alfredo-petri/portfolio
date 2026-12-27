import { describe, expect, it } from "vitest"

describe("gate proof skip", () => {
  it("runs", () => {
    expect(1).toBe(1)
  })

  it.skip("is skipped on purpose", () => {})
})
