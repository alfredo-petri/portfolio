import { createHash, createPrivateKey } from "node:crypto"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  createConfigPackage,
  readConfigPayloadFile,
  uploadConfigPackage,
} from "./config-package.ts"
import { generateEd25519KeyPair } from "./crypto.ts"
import { assertNoSigningPrivateKey, MAX_CONFIG_PAYLOAD_BYTES } from "./private-key-guard.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const makePayloadFile = (content: string): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-config-payload-"))
  roots.push(root)
  const path = join(root, "config-payload.json")
  writeFileSync(path, content, { mode: 0o600 })
  return path
}

describe("config payload file ownership and privacy", () => {
  it("reads a private 0600 payload owned by the expected container UID", () => {
    const payload = { version: 1, secrets: { TEST_SECRET: "synthetic" } }
    const path = makePayloadFile(JSON.stringify(payload))
    expect(readConfigPayloadFile(path)).toEqual(payload)
  })

  it("fails with a specific owner error when the file belongs to another UID", () => {
    const path = makePayloadFile(JSON.stringify({ version: 1, secrets: {} }))
    const expectedUid = (process.getuid?.() ?? 0) + 1
    expect(() => readConfigPayloadFile(path, expectedUid)).toThrow(
      new RegExp(`config payload file is not owned by the container user.*${expectedUid}`)
    )
  })

  it("fails with a specific privacy error when the payload mode is too broad", () => {
    const path = makePayloadFile(JSON.stringify({ version: 1, secrets: {} }))
    writeFileSync(path, JSON.stringify({ version: 1, secrets: {} }))
    chmodSync(path, 0o644)
    expect(() => readConfigPayloadFile(path)).toThrow(/private regular file/)
  })
})

describe("config package never carries an Ed25519 signing private key (Spec 004, 8.1)", () => {
  it("refuses a payload with a private key corresponding to a public key in the history before the PUT", async () => {
    const signing = generateEd25519KeyPair()
    const payload = {
      version: 2,
      secrets: { PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey },
      signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
    }
    const ageRecipient = await import("./crypto.ts").then(({ generateAgeIdentity }) =>
      generateAgeIdentity()
    )
    let puts = 0
    const storage = {
      putObject: async () => {
        puts += 1
      },
      getObject: async () => {
        throw new Error("must not read")
      },
      listKeys: async () => [],
    }
    await expect(
      createConfigPackage({ payload, ageRecipient: ageRecipient.recipient })
    ).rejects.toThrow(/signing private key/)
    await expect(
      uploadConfigPackage({ storage, payload, ageRecipient: ageRecipient.recipient })
    ).rejects.toThrow(/signing private key/)
    expect(puts).toBe(0)
    const error = await createConfigPackage({
      payload,
      ageRecipient: ageRecipient.recipient,
    }).catch((caught: Error) => caught)
    expect(String(error)).not.toContain(signing.privateKey)
  })
})

describe("config package rejects every private key encoding across the payload", () => {
  const fakeStorage = () => {
    let puts = 0
    const objects = new Map<string, Uint8Array>()
    return {
      puts: () => puts,
      storage: {
        putObject: async (key: string, data: Uint8Array) => {
          puts += 1
          objects.set(key, data)
        },
        getObject: async (key: string) => {
          const value = objects.get(key)
          if (!value) throw new Error("not found")
          return value
        },
        listKeys: async () => [...objects.keys()].sort(),
      },
    }
  }
  const fixture = () => {
    const signing = generateEd25519KeyPair()
    const der = Buffer.from(signing.privateKey, "base64")
    const seed = der.subarray(der.length - 32)
    const pem = createPrivateKey({ key: der, format: "der", type: "pkcs8" })
      .export({ format: "pem", type: "pkcs8" })
      .toString()
    const jwk = createPrivateKey({ key: der, format: "der", type: "pkcs8" }).export({
      format: "jwk",
    })
    const rawSeed = String.fromCharCode(...seed)
    const base = {
      version: 3,
      signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
    }
    const cases: Array<[string, unknown]> = [
      ["PEM in secrets", { ...base, secrets: { PORTFOLIO_SIGNING_PRIVATE_KEY: pem } }],
      [
        "PEM in signingPublicKeys string",
        { ...base, secrets: {}, signingPublicKeys: { "host-ed25519:test-1": pem } },
      ],
      [
        "PEM in signingPublicKeys object",
        { ...base, secrets: {}, signingPublicKeys: { "host-ed25519:test-1": { publicKey: pem } } },
      ],
      ["PKCS8 DER base64", { ...base, secrets: { KEY: signing.privateKey } }],
      ["PKCS8 DER base64url", { ...base, secrets: { KEY: der.toString("base64url") } }],
      ["PKCS8 DER hex", { ...base, secrets: { KEY: der.toString("hex") } }],
      ["JWK", { ...base, secrets: { KEY: JSON.stringify(jwk) } }],
      ["raw seed", { ...base, secrets: { KEY: rawSeed } }],
      ["seed base64", { ...base, secrets: { KEY: seed.toString("base64") } }],
    ]
    return { signing, cases }
  }

  it.each([
    "PEM in secrets",
    "PEM in signingPublicKeys string",
    "PEM in signingPublicKeys object",
    "PKCS8 DER base64",
    "PKCS8 DER base64url",
    "PKCS8 DER hex",
    "JWK",
    "raw seed",
    "seed base64",
  ])("refuses before PUT without echoing the value: %s", async (label) => {
    const { cases } = fixture()
    const payload = cases.find(([name]) => name === label)![1] as {
      version: number
      secrets: Record<string, string>
      signingPublicKeys: Record<string, unknown>
    }
    const age = await import("./crypto.ts").then(({ generateAgeIdentity }) => generateAgeIdentity())
    const fake = fakeStorage()
    const secretValue =
      payload.secrets.KEY ??
      payload.secrets.PORTFOLIO_SIGNING_PRIVATE_KEY ??
      String(Object.values(payload.signingPublicKeys)[0])
    const error = await uploadConfigPackage({
      storage: fake.storage,
      payload,
      ageRecipient: age.recipient,
    }).catch((caught: Error) => caught)
    expect(String(error)).toMatch(/signing private key/)
    expect(String(error)).not.toContain(secretValue)
    expect(fake.puts()).toBe(0)
  })

  it("accepts public keys and ordinary secrets", async () => {
    const signing = generateEd25519KeyPair()
    const age = await import("./crypto.ts").then(({ generateAgeIdentity }) => generateAgeIdentity())
    const payload = {
      version: 4,
      secrets: {
        BETTER_AUTH_SECRET: "synthetic-secret-value-0000000000000000",
        SHORT: "short",
        THIRTY_TWO: "12345678901234567890123456789012",
      },
      signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
    }
    const fake = fakeStorage()
    const result = await uploadConfigPackage({
      storage: fake.storage,
      payload,
      ageRecipient: age.recipient,
    }).catch((error: Error) => error)
    expect(result).toMatchObject({ version: 4, status: "created" })
    expect(fake.puts()).toBe(1)
  })
})

describe("config payload inspection of large ordinary secrets", () => {
  // The cost of the inspection depends on the bytes, not only on their size. These two streams fit
  // the payload limit and are ordinary random content; on the way they opened many decodings and
  // reached the old depth and window limits.
  const stream = (seed: string, size: number): Buffer =>
    Buffer.concat(
      Array.from({ length: Math.ceil(size / 32) }, (_value, index) =>
        createHash("sha256").update(`${seed}:${index}`).digest()
      )
    ).subarray(0, size)
  it.each(["59", "56", "110", "137", "188"])(
    "accepts a 36 kB base64 secret of stream %s",
    { timeout: 120_000 },
    (seed) => {
      const value = stream(seed, 36_000).toString("base64")
      const payload = { version: 5, secrets: { VALUE: value }, signingPublicKeys: {} }
      expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(
        MAX_CONFIG_PAYLOAD_BYTES
      )
      expect(() => assertNoSigningPrivateKey(payload)).not.toThrow()
    }
  )
})
