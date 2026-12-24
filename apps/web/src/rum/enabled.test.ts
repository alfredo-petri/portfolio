import { describe, expect, it } from "vitest"

import { isRumEnabled } from "./enabled.ts"

describe("isRumEnabled", () => {
  it("defaults to off so the Vercel static build is unchanged", () => {
    expect(isRumEnabled({})).toBe(false)
    expect(isRumEnabled({ VERCEL_ENV: "production" })).toBe(false)
  })

  it("enables RUM only with the explicit build flag", () => {
    expect(isRumEnabled({ WEB_RUM: "true" })).toBe(true)
    for (const value of ["false", "1", "on", "node"]) {
      expect(() => isRumEnabled({ WEB_RUM: value })).toThrow(/Invalid WEB_RUM/)
    }
  })
})
