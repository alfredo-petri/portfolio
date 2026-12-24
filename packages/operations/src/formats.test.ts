import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import { generateEd25519KeyPair, signJson } from "./crypto.ts"
import {
  backupManifestSchema,
  baselineSchema,
  erasureEnvelopeSchema,
  erasureEntrySchema,
  parseBackupManifest,
  parseBaseline,
  parseErasureEnvelope,
  parseErasureEntries,
  verifyErasureEnvelope,
} from "./formats.ts"

const sha = "a".repeat(64)
const uuid = "0190d5a0-0000-7000-8000-00000000b301"
const other = "0190d5a0-0000-7000-8000-00000000b302"

const manifestBody = {
  version: 1 as const,
  id: "20261223T120000Z-abcdef123456",
  kind: "manual" as const,
  snapshotAt: "2026-12-23T12:00:00.000Z",
  erasureSequence: "42",
  configVersion: 4,
  configSha256: sha,
  configSize: "512",
  keyRef: "host-ed25519:test-1",
  files: {
    dump: {
      name: "database.dump.age",
      sha256: sha,
      size: "1024",
      encryptedAt: "2026-12-23T12:00:01.000Z",
    },
    baseline: {
      name: "baseline.json.age",
      sha256: "b".repeat(64),
      size: "256",
      encryptedAt: "2026-12-23T12:00:02.000Z",
    },
  },
}

const baselineBody = {
  version: 1 as const,
  snapshotAt: "2026-12-23T12:00:00.000Z",
  erasureSequence: "42",
  migrationsHash: "c".repeat(32),
  counts: { "app.organization": "2", "pgboss.job": "1", "pgboss.queue": "6" },
  dump: { sha256: sha, size: "1024" },
}

const entry = {
  organizationId: uuid,
  operationId: other,
  messageId: "0190d5a0-0000-7000-8000-00000000b303",
  occurredAt: "2026-12-23T11:00:00.000Z",
  state: "pending" as const,
  stateVersion: 1 as const,
  reason: null,
  sequence: "42",
}

describe("backup manifest and baseline formats", () => {
  it("accepts a signed manifest and rejects tampering or a wrong key", () => {
    const pair = generateEd25519KeyPair()
    const signed = signJson(manifestBody, pair.privateKey)
    const parsed = parseBackupManifest(signed, pair.publicKey)
    expect(parsed).toMatchObject({ ...manifestBody, signature: signed.signature })
    expect(backupManifestSchema.safeParse(signed).success).toBe(true)
    expect(() => parseBackupManifest({ ...signed, erasureSequence: "43" }, pair.publicKey)).toThrow(
      /signature/
    )
    expect(() => parseBackupManifest(signed, generateEd25519KeyPair().publicKey)).toThrow(
      /signature/
    )
    expect(() =>
      parseBackupManifest({ ...signed, snapshotAt: "2026-12-23T12:00:00+00:00" }, pair.publicKey)
    ).toThrow()
  })

  it("validates baseline counts and refuses the UNLOGGED rate-limit table", () => {
    expect(parseBaseline(baselineBody)).toEqual(baselineBody)
    expect(baselineSchema.safeParse({ ...baselineBody, erasureSequence: "0" }).success).toBe(true)
    expect(() =>
      parseBaseline({ ...baselineBody, counts: { "app.contact_rate_limit": "3" } })
    ).toThrow()
    expect(() => parseBaseline({ ...baselineBody, migrationsHash: "short" })).toThrow()
    expect(() => parseBaseline({ ...baselineBody, dump: { sha256: "bad", size: "1" } })).toThrow()
  })
})

describe("erasure batch formats", () => {
  it("enforces the registry state/version/reason invariant", () => {
    expect(parseErasureEntries([entry])).toEqual([entry])
    expect(
      erasureEntrySchema.safeParse({ ...entry, state: "done", stateVersion: 2, reason: null })
        .success
    ).toBe(true)
    expect(
      erasureEntrySchema.safeParse({ ...entry, state: "denied", stateVersion: 2, reason: "failed" })
        .success
    ).toBe(true)
    expect(
      erasureEntrySchema.safeParse({ ...entry, state: "pending", stateVersion: 2 }).success
    ).toBe(false)
    expect(
      erasureEntrySchema.safeParse({ ...entry, state: "done", reason: "denied" }).success
    ).toBe(false)
    expect(erasureEntrySchema.safeParse({ ...entry, reason: "failed" }).success).toBe(false)
    expect(erasureEntrySchema.safeParse({ ...entry, sequence: "0" }).success).toBe(true)
  })

  it("verifies a signed clear envelope and its ciphertext hash without decrypting", async () => {
    const pair = generateEd25519KeyPair()
    const ciphertext = new TextEncoder().encode("synthetic ciphertext")
    const digest = createHash("sha256").update(ciphertext).digest("hex")
    const envelope = signJson(
      {
        version: 1 as const,
        sequence: "42",
        coverageAt: "2026-12-23T12:05:00.000Z",
        ciphertextSha256: digest,
        ciphertextSize: String(ciphertext.byteLength),
        keyRef: "host-ed25519:test-1",
      },
      pair.privateKey
    )
    expect(verifyErasureEnvelope(envelope, pair.publicKey, ciphertext)).toBe(true)
    expect(parseErasureEnvelope(envelope, pair.publicKey, ciphertext)).toEqual(envelope)
    expect(erasureEnvelopeSchema.safeParse(envelope).success).toBe(true)
    expect(verifyErasureEnvelope(envelope, generateEd25519KeyPair().publicKey, ciphertext)).toBe(
      false
    )
    expect(verifyErasureEnvelope({ ...envelope, sequence: "43" }, pair.publicKey, ciphertext)).toBe(
      false
    )
    expect(
      verifyErasureEnvelope(envelope, pair.publicKey, new TextEncoder().encode("tampered"))
    ).toBe(false)
    expect(() =>
      parseErasureEnvelope({ ...envelope, coverageAt: "2026-12-23T12:05:00+00:00" }, pair.publicKey)
    ).toThrow()
  })
})
