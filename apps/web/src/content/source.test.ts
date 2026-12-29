import { describe, expect, it } from "vitest"

import { contentSource } from "./source.ts"

const NODE = { WEB_ADAPTER: "node" }

describe("request for the test content (CA-40)", () => {
  it("is only made by WEB_CONTENT=test in the Node build", () => {
    expect(contentSource({})).toBe("site")
    expect(contentSource(NODE)).toBe("site")
    expect(contentSource({ ...NODE, WEB_CONTENT: "test" })).toBe("test")
    for (const value of ["", "site", "true", "TEST", "test "]) {
      expect(() => contentSource({ ...NODE, WEB_CONTENT: value }), value).toThrow(
        'Invalid WEB_CONTENT: only "test" selects other content'
      )
    }
    expect(() => contentSource({ WEB_CONTENT: "test" })).toThrow(/needs WEB_ADAPTER=node/)
  })

  it("is refused on Vercel, even with the Node adapter, whose real build ignores the platform", () => {
    for (const platform of [
      { VERCEL: "1" },
      { VERCEL_ENV: "production" },
      { VERCEL_ENV: "preview" },
      { VERCEL_ENV: "" },
    ]) {
      const name = JSON.stringify(platform)
      expect(contentSource(platform), name).toBe("site")
      expect(contentSource({ ...NODE, ...platform }), name).toBe("site")
      for (const adapter of [{}, NODE]) {
        expect(() => contentSource({ ...adapter, ...platform, WEB_CONTENT: "test" }), name).toThrow(
          /never built on Vercel/
        )
      }
    }
  })
})
