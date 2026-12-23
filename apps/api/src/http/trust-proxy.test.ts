import { describe, expect, it } from "vitest"

import { createTrustProxy } from "./trust-proxy.ts"

const socket = { kind: "socket", path: "/run/portfolio/api/a.sock" } as const
const tcp = { kind: "tcp", host: "127.0.0.1", port: 4000 } as const

describe("createTrustProxy on the Unix socket", () => {
  const trust = createTrustProxy(socket, "production")

  it("trusts only the immediate Unix peer, which has no address", () => {
    expect(trust(undefined, 0)).toBe(true)
  })

  it.each([
    [undefined, 1],
    ["127.0.0.1", 0],
    ["::1", 0],
    ["", 0],
    ["203.0.113.7", 0],
    ["203.0.113.7", 1],
  ])("does not trust peer %s at hop %i", (address, hop) => {
    expect(trust(address, hop)).toBe(false)
  })
})

describe("createTrustProxy on TCP", () => {
  const trust = createTrustProxy(tcp, "development")

  it.each(["127.0.0.1", "::1"])("trusts the exact loopback peer %s in development", (address) => {
    expect(trust(address, 0)).toBe(true)
  })

  it.each([
    ["127.0.0.1", 1],
    ["127.0.0.2", 0],
    ["10.0.0.5", 0],
    ["203.0.113.7", 0],
    [undefined, 0],
  ])("does not trust peer %s at hop %i", (address, hop) => {
    expect(trust(address, hop)).toBe(false)
  })

  it.each(["production", "preview", "isolated"] as const)(
    "never trusts a TCP peer in %s",
    (runtimeEnv) => {
      expect(createTrustProxy(tcp, runtimeEnv)("127.0.0.1", 0)).toBe(false)
    }
  )
})
