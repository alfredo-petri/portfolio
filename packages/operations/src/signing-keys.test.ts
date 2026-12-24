import { describe, expect, it } from "vitest"

import {
  readSigningPublicKeys,
  resolveSigningPublicKey,
  type SigningPublicKeys,
} from "./signing-keys.ts"

const publicKey = "MCowBQYDK2VwAyEAsynthetic-public-key"
const issuedAt = Date.parse("2026-12-24T10:30:00.000Z")

const malformedEntries = (): [string, unknown][] => [
  [
    "outer revokedAt with nested periods",
    {
      publicKey,
      revokedAt: "2026-12-24T09:00:00.000Z",
      periods: [{ publicKey, validFrom: "2026-12-24T08:00:00.000Z" }],
    },
  ],
  [
    "outer revoked flag with nested periods",
    {
      publicKey,
      revoked: true,
      periods: [{ publicKey, validFrom: "2026-12-24T08:00:00.000Z" }],
    },
  ],
  [
    "outer validUntil with nested periods",
    {
      publicKey,
      validUntil: "2026-12-24T09:00:00.000Z",
      periods: [{ publicKey, validFrom: "2026-12-24T08:00:00.000Z" }],
    },
  ],
  [
    "list with an active item before a revoked item",
    [
      { publicKey, validFrom: "2026-12-24T08:00:00.000Z" },
      { publicKey, revokedAt: "2026-12-24T09:00:00.000Z" },
    ],
  ],
  ["revocations object", { publicKey, revocations: { from: "2026-12-24T09:00:00.000Z" } }],
  [
    "revocations list with revokedFrom",
    { publicKey, revocations: [{ revokedFrom: "2026-12-24T09:00:00.000Z" }] },
  ],
  ["unknown validTo field", { publicKey, validTo: "2026-12-24T09:00:00.000Z" }],
  ["unknown revoked_at field", { publicKey, revoked_at: "2026-12-24T09:00:00.000Z" }],
  ["unknown revoked flag", { publicKey, revoked: true }],
]

describe("signing key validity and strict format (Spec 004, 8.1, P3r)", () => {
  it.each(malformedEntries())("rejects malformed entry: %s", (_label, entry) => {
    const keys = { "host-ed25519:test-1": entry } as unknown as SigningPublicKeys
    expect(() =>
      resolveSigningPublicKey({
        signingPublicKeys: keys,
        keyRef: "host-ed25519:test-1",
        issuedAt,
        purpose: "manifest",
      })
    ).toThrow(/signing key/)
    expect(
      readSigningPublicKeys({
        PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({ "host-ed25519:test-1": entry }),
      })
    ).toBeNull()
  })

  it("accepts the documented strict interval and enforces expiry and revocation", () => {
    const keys: SigningPublicKeys = {
      "host-ed25519:test-1": {
        publicKey,
        validFrom: "2026-12-24T08:00:00.000Z",
        validUntil: "2026-12-24T09:30:00.000Z",
        revokedAt: "2026-12-24T09:00:00.000Z",
      },
    }
    expect(
      readSigningPublicKeys({
        PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify(keys),
      })
    ).toEqual(keys)
    expect(
      resolveSigningPublicKey({
        signingPublicKeys: keys,
        keyRef: "host-ed25519:test-1",
        issuedAt: Date.parse("2026-12-24T08:30:00.000Z"),
        purpose: "manifest",
      })
    ).toBe(publicKey)
    expect(() =>
      resolveSigningPublicKey({
        signingPublicKeys: keys,
        keyRef: "host-ed25519:test-1",
        issuedAt: Date.parse("2026-12-24T09:10:00.000Z"),
        purpose: "manifest",
      })
    ).toThrow(/revoked/)
    expect(() =>
      resolveSigningPublicKey({
        signingPublicKeys: keys,
        keyRef: "host-ed25519:test-1",
        issuedAt,
        purpose: "manifest",
      })
    ).toThrow(/expired|validity period/)
    expect(
      resolveSigningPublicKey({
        signingPublicKeys: { "host-ed25519:legacy": publicKey },
        keyRef: "host-ed25519:legacy",
        issuedAt,
        purpose: "manifest",
      })
    ).toBe(publicKey)
  })
})
