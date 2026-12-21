import { describe, expect, it } from "vitest"

import { buildVercelConfig } from "@/deploy/vercel-config"
import { followVercelChain } from "@/test/vercel-chain"

import { EXPECTED_CHAINS } from "./legacy-redirect-chains"
import { LEGACY_REDIRECT_PERMANENT, REDIRECT_RULES, toVercelRedirects } from "./legacy-redirects"

const chain = (url: string) => followVercelChain(buildVercelConfig(), url)

describe("legacy redirects on Vercel", () => {
  it("keeps legacy redirects temporary (307) in 0.3.0", () => {
    expect(LEGACY_REDIRECT_PERMANENT).toBe(false)
  })

  it("sends /pt-BR/ to /pt-br in one temporary hop", () => {
    expect(chain("/pt-BR/")).toEqual([{ status: 307, location: "/pt-br" }])
  })

  it.each(EXPECTED_CHAINS)("follows the declared chain for %s", (url, expected) => {
    expect(chain(url)).toEqual(expected)
  })

  it("ends every chain within two hops", () => {
    const segments = ["en", "pt-BR", "pt-br", "x"]
    const paths = segments.flatMap((first) =>
      ["", ...segments].map((second) => (second ? `/${first}/${second}` : `/${first}`))
    )

    for (const path of paths.flatMap((path) => [path, `${path}/`])) {
      expect(chain(path).length, path).toBeLessThanOrEqual(2)
    }
  })

  it("never rewrites the destination of a legacy rule with another legacy rule", () => {
    const legacy = REDIRECT_RULES.filter(({ kind }) => kind === "legacy")
    const vercel = { redirects: toVercelRedirects(legacy) }

    for (const url of ["/en", "/en/x/", "/pt-BR", "/pt-BR/", "/pt-BR/x", "/pt-BR/x/"]) {
      const [first] = followVercelChain(vercel, url)
      expect(first, url).toBeDefined()
      expect(followVercelChain(vercel, first?.location ?? ""), url).toEqual([])
    }
  })

  it("marks only the trailing-slash rule as permanent", () => {
    expect(toVercelRedirects(REDIRECT_RULES).filter(({ permanent }) => permanent)).toEqual([
      { source: "/:path+/", destination: "/:path+", permanent: true },
    ])
  })
})
