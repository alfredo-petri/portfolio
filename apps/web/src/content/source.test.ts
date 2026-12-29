import { describe, expect, it } from "vitest"

import { emptyContent, experienceItem, projectItem } from "../test/content.ts"
import { readTestContent } from "../test/test-content.ts"
import { parseContent } from "./schema.ts"
import { assertContentSource, contentSource } from "./source.ts"

const NOW = new Date("2026-12-29T12:00:00Z")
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

describe("content that the build read (CA-40)", () => {
  const real = parseContent(
    { ...emptyContent(), experience: [experienceItem()], projects: [projectItem()] },
    NOW
  )
  const empty = parseContent(emptyContent(), NOW)
  const test = readTestContent(NOW)

  it("has to be the requested one, because the request alone does not choose the files", () => {
    for (const content of [real, empty]) {
      expect(() => assertContentSource("site", content)).not.toThrow()
      expect(() => assertContentSource("test", content)).toThrow(
        /WEB_CONTENT=test needs the files of apps\/web\/test\/content/
      )
    }
    expect(() => assertContentSource("test", test)).not.toThrow()
    expect(() => assertContentSource("site", test)).toThrow(/without WEB_CONTENT=test/)
  })

  it("cannot mix both sources, and the error does not say which item it was", () => {
    const [invented] = test.projects
    const [written] = real.projects
    if (!invented || !written) throw new Error("missing project")
    const mixed = { ...test, projects: [written, ...test.projects.slice(1)] }
    expect(() => assertContentSource("test", mixed)).toThrow(/needs the files/)
    const leaked = { ...real, projects: [...real.projects, invented] }
    expect(() => assertContentSource("site", leaked)).toThrow(/without WEB_CONTENT=test/)
    for (const run of [
      () => assertContentSource("test", mixed),
      () => assertContentSource("site", leaked),
    ]) {
      expect(run).not.toThrow(new RegExp(`${written.id}|${invented.id}`))
    }
  })
})
