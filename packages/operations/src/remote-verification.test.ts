import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import { generateEd25519KeyPair, signJson } from "./crypto.ts"
import type { ErasureEnvelope } from "./formats.ts"
import { verifyRemoteState } from "./remote-verification.ts"
import { ObjectStorageError, type S3ObjectStorage } from "./s3.ts"

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const fakeStorage = (
  entries: Map<string, Uint8Array>,
  options: { delayMs?: number; onGet?: () => void } = {}
): S3ObjectStorage & { maxActive: number; gets: number } => {
  let active = 0
  let maxActive = 0
  let gets = 0
  return {
    get maxActive() {
      return maxActive
    },
    get gets() {
      return gets
    },
    putObject: async (key, bytes) => {
      entries.set(key, bytes)
    },
    getObject: async (key) => {
      gets += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      options.onGet?.()
      try {
        if (options.delayMs) await sleep(options.delayMs)
        const value = entries.get(key)
        if (!value) throw new ObjectStorageError(404)
        return value
      } finally {
        active -= 1
      }
    },
    listKeys: async (prefix) => [...entries.keys()].filter((key) => key.startsWith(prefix)).sort(),
  }
}

const validErasureEnvelope = (pair: ReturnType<typeof generateEd25519KeyPair>) => {
  const ciphertext = new TextEncoder().encode("synthetic ciphertext")
  const envelope = signJson(
    {
      version: 1 as const,
      sequence: "1",
      coverageAt: "2026-12-24T04:45:00.000Z",
      ciphertextSha256: sha256(ciphertext),
      ciphertextSize: String(ciphertext.byteLength),
      keyRef: "host-ed25519:test-1",
    },
    pair.privateKey
  ) as ErasureEnvelope
  return { envelope, ciphertext }
}

describe("remote verification scalability, incomplete batches and lock deadlines", () => {
  it("reports incomplete erasure batch pairs as invalid instead of ignoring them", async () => {
    const pair = generateEd25519KeyPair()
    const { envelope, ciphertext } = validErasureEnvelope(pair)
    const entries = new Map<string, Uint8Array>()
    entries.set(
      "erasures/complete-set/envelope.json",
      new TextEncoder().encode(JSON.stringify(envelope))
    )
    entries.set("erasures/complete-set/ciphertext.age", ciphertext)
    entries.set(
      "erasures/envelope-only/envelope.json",
      new TextEncoder().encode(JSON.stringify(envelope))
    )
    entries.set("erasures/ciphertext-only/ciphertext.age", ciphertext)
    const result = await verifyRemoteState({
      storage: fakeStorage(entries),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      clock: { now: async () => new Date("2026-12-24T04:45:00.000Z") },
      maxCoverageDelayMs: 60 * 60 * 1000,
      maxBackupAgeMs: 10 * 24 * 60 * 60 * 1000,
      actionDeadlineMs: 60 * 60 * 1000,
    })
    expect(result.batchesVerified).toBe(1)
    expect(result.alerts).toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid", subject: "envelope-only" })
    )
    expect(result.alerts).toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid", subject: "ciphertext-only" })
    )
  })

  it("sets action_by earlier than the R2 lock end when an affected object is near its lock expiry", async () => {
    const pair = generateEd25519KeyPair()
    const entries = new Map<string, Uint8Array>()
    const snapshotAt = "2026-12-17T04:45:00.000Z"
    const originalDump = new TextEncoder().encode("age-encryption.org/v1\noriginal dump")
    const originalBaseline = new TextEncoder().encode("age-encryption.org/v1\noriginal baseline")
    const manifest = signJson(
      {
        version: 1 as const,
        id: "20261217T044500Z-abcdef",
        kind: "external" as const,
        snapshotAt,
        erasureSequence: "1",
        configVersion: 1,
        configSha256: "a".repeat(64),
        configSize: "1",
        keyRef: "host-ed25519:test-1",
        files: {
          dump: {
            name: "database.dump.age",
            sha256: sha256(originalDump),
            size: String(originalDump.byteLength),
            encryptedAt: snapshotAt,
          },
          baseline: {
            name: "baseline.json.age",
            sha256: sha256(originalBaseline),
            size: String(originalBaseline.byteLength),
            encryptedAt: snapshotAt,
          },
        },
      },
      pair.privateKey
    )
    const manifestKey = "daily/2026-12-17/backup-manifest.json"
    entries.set(manifestKey, new TextEncoder().encode(JSON.stringify(manifest)))
    entries.set(
      "daily/2026-12-17/20261217T044500Z-abcdef/database.dump.age",
      new TextEncoder().encode("tampered")
    )
    entries.set("daily/2026-12-17/20261217T044500Z-abcdef/baseline.json.age", originalBaseline)

    const coverageAt = "2026-09-15T04:45:00.000Z"
    const ciphertext = new TextEncoder().encode("synthetic ciphertext")
    const envelope = signJson(
      {
        version: 1 as const,
        sequence: "1",
        coverageAt,
        ciphertextSha256: sha256(ciphertext),
        ciphertextSize: String(ciphertext.byteLength),
        keyRef: "host-ed25519:test-1",
      },
      pair.privateKey
    ) as ErasureEnvelope
    const batchKey = "20260915T044500Z-abcdef01"
    entries.set(
      `erasures/${batchKey}/envelope.json`,
      new TextEncoder().encode(JSON.stringify(envelope))
    )
    entries.set(`erasures/${batchKey}/ciphertext.age`, new TextEncoder().encode("tampered"))

    const result = await verifyRemoteState({
      storage: fakeStorage(entries),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      clock: { now: async () => new Date("2026-12-24T04:15:00.000Z") },
      maxCoverageDelayMs: 101 * 24 * 60 * 60 * 1000,
      maxBackupAgeMs: 8 * 24 * 60 * 60 * 1000,
      actionDeadlineMs: 60 * 60 * 1000,
    })
    const lockEnd = "2026-12-24T04:45:00.000Z"
    const invalidSet = result.alerts.find(
      (alert) => alert.code === "backup-set-invalid" && alert.subject === manifestKey
    )
    expect(invalidSet).toBeDefined()
    expect(Date.parse(invalidSet!.actionBy)).toBeLessThan(Date.parse(lockEnd))
    const invalidBatch = result.alerts.find(
      (alert) => alert.code === "erasure-batch-invalid" && alert.subject === batchKey
    )
    expect(invalidBatch).toBeDefined()
    expect(Date.parse(invalidBatch!.actionBy)).toBeLessThan(Date.parse(lockEnd))
  })

  it(
    "verifies 9,700 batches with 100 ms simulated GET latency within the deadline and finds one tampered batch",
    { timeout: 90_000 },
    async () => {
      const pair = generateEd25519KeyPair()
      const { envelope, ciphertext } = validErasureEnvelope(pair)
      const envelopeBytes = new TextEncoder().encode(JSON.stringify(envelope))
      const entries = new Map<string, Uint8Array>()
      const total = 9_700
      for (let index = 0; index < total; index += 1) {
        const key = `b${String(index).padStart(5, "0")}`
        entries.set(`erasures/${key}/envelope.json`, envelopeBytes)
        entries.set(`erasures/${key}/ciphertext.age`, ciphertext)
      }
      entries.set("erasures/b05000/ciphertext.age", new TextEncoder().encode("tampered"))
      const storage = fakeStorage(entries, { delayMs: 100 })
      const started = Date.now()
      const result = await verifyRemoteState({
        storage,
        signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
        clock: { now: async () => new Date("2026-12-24T04:45:00.000Z") },
        maxCoverageDelayMs: 60 * 60 * 1000,
        maxBackupAgeMs: 10 * 24 * 60 * 60 * 1000,
        actionDeadlineMs: 60 * 60 * 1000,
      })
      const elapsed = Date.now() - started
      expect(elapsed).toBeLessThan(50_000)
      expect(storage.maxActive).toBeGreaterThan(1)
      expect(storage.maxActive).toBeLessThanOrEqual(64)
      expect(result.batchesVerified).toBe(total - 1)
      expect(result.alerts).toContainEqual(
        expect.objectContaining({ code: "erasure-batch-invalid", subject: "b05000" })
      )
    }
  )
})
