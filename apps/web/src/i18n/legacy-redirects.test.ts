import { describe, expect, it } from "vitest"

import { followVercelChain } from "@/test/vercel-chain"

import { REDIRECT_RULES, toVercelRedirects } from "./legacy-redirects"

const chain = (url: string) =>
  followVercelChain({ redirects: toVercelRedirects(REDIRECT_RULES) }, url)

describe("legacy redirects on Vercel", () => {
  it("sends /pt-BR/ to /pt-br in one temporary hop", () => {
    expect(chain("/pt-BR/")).toEqual([{ status: 307, location: "/pt-br" }])
  })
})
