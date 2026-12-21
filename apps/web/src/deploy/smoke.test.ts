import { describe, expect, it } from "vitest"

import { deployedVersion, followHttpChain } from "./smoke"

const BASE = "https://alfredopetri.dev.br"

/** Fake fetch answering from a table of `path -> [status, location?]`. */
const server =
  (routes: Record<string, [number, string?]>) =>
  async (input: URL): Promise<Response> => {
    const [status, location] = routes[`${input.pathname}${input.search}`] ?? [200]
    return new Response(null, { status, headers: location ? { location } : {} })
  }

describe("followHttpChain", () => {
  it("records each hop with its status and same-origin location", async () => {
    const fetcher = server({ "/pt-BR/": [307, "/pt-br"] })
    expect(await followHttpChain(fetcher, BASE, "/pt-BR/")).toEqual([
      { status: 307, location: "/pt-br" },
    ])
  })

  it("normalizes absolute locations on the same origin", async () => {
    const fetcher = server({ "/en": [307, `${BASE}/`] })
    expect(await followHttpChain(fetcher, BASE, "/en")).toEqual([{ status: 307, location: "/" }])
  })

  it("keeps the full URL when a location leaves the origin, so it never matches a declared hop", async () => {
    const fetcher = server({ "/en": [307, "https://portfolio-gules-omega-42.vercel.app/"] })
    expect(await followHttpChain(fetcher, BASE, "/en")).toEqual([
      { status: 307, location: "https://portfolio-gules-omega-42.vercel.app/" },
    ])
  })
})

describe("deployedVersion", () => {
  it("reads the version meta from the served HTML", () => {
    expect(deployedVersion('<meta name="version" content="0.3.0+4f2c9e1">')).toBe("0.3.0+4f2c9e1")
    expect(deployedVersion("<html></html>")).toBeUndefined()
  })
})
