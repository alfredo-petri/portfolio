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
  options: {
    delayMs?: number
    onGet?: () => void
    modifiedAt?: Record<string, string>
  } = {}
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
    ...(options.modifiedAt
      ? {
          objectModifiedAt: async (key: string) => {
            const raw = options.modifiedAt?.[key]
            if (!raw) throw new ObjectStorageError(404)
            return new Date(raw)
          },
        }
      : {}),
  }
}

const addValidBackupSet = (
  entries: Map<string, Uint8Array>,
  pair: ReturnType<typeof generateEd25519KeyPair>,
  manifestKey: string,
  snapshotAt: string,
  id = "20261224T030000Z-abcdef"
): void => {
  const dump = new TextEncoder().encode("age-encryption.org/v1\nsynthetic dump")
  const baseline = new TextEncoder().encode("age-encryption.org/v1\nsynthetic baseline")
  const manifest = signJson(
    {
      version: 1 as const,
      id,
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
          sha256: sha256(dump),
          size: String(dump.byteLength),
          encryptedAt: snapshotAt,
        },
        baseline: {
          name: "baseline.json.age",
          sha256: sha256(baseline),
          size: String(baseline.byteLength),
          encryptedAt: snapshotAt,
        },
      },
    },
    pair.privateKey
  )
  const baseDir = manifestKey.slice(0, manifestKey.lastIndexOf("/") + 1)
  entries.set(manifestKey, new TextEncoder().encode(JSON.stringify(manifest)))
  entries.set(`${baseDir}${id}/database.dump.age`, dump)
  entries.set(`${baseDir}${id}/baseline.json.age`, baseline)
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
  it("does not alert a ciphertext-only partial when a later valid batch exists; envelope-only stays invalid", async () => {
    const pair = generateEd25519KeyPair()
    const { envelope, ciphertext } = validErasureEnvelope(pair)
    const entries = new Map<string, Uint8Array>()
    addValidBackupSet(
      entries,
      pair,
      "daily/2026-12-24/backup-manifest.json",
      "2026-12-24T03:00:00.000Z"
    )
    entries.set(
      "erasures/complete-set/envelope.json",
      new TextEncoder().encode(JSON.stringify(envelope))
    )
    entries.set("erasures/complete-set/ciphertext.age", ciphertext)
    entries.set(
      "erasures/envelope-only/envelope.json",
      new TextEncoder().encode(JSON.stringify(envelope))
    )
    entries.set("erasures/20261223T030000000Z-oldpartial/ciphertext.age", ciphertext)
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
    expect(result.alerts.some((alert) => alert.subject.includes("oldpartial"))).toBe(false)
    expect(result.alerts).not.toContainEqual(
      expect.objectContaining({ subject: "ciphertext-only" })
    )
  })

  it("still reports missing valid erasure coverage when only ciphertext residue exists", async () => {
    const pair = generateEd25519KeyPair()
    const { ciphertext } = validErasureEnvelope(pair)
    const entries = new Map<string, Uint8Array>()
    addValidBackupSet(
      entries,
      pair,
      "daily/2026-12-24/backup-manifest.json",
      "2026-12-24T03:00:00.000Z"
    )
    entries.set("erasures/20261223T030000000Z-onlypartial/ciphertext.age", ciphertext)
    const result = await verifyRemoteState({
      storage: fakeStorage(entries),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      clock: { now: async () => new Date("2026-12-24T04:45:00.000Z") },
      maxCoverageDelayMs: 60 * 60 * 1000,
      maxBackupAgeMs: 10 * 24 * 60 * 60 * 1000,
      actionDeadlineMs: 60 * 60 * 1000,
    })
    expect(result.alerts).not.toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid" })
    )
    expect(result.alerts).toContainEqual(
      expect.objectContaining({ code: "erasure-coverage-delayed", subject: "erasures/" })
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

  it("validates manifest snapshotAt against daily, weekly and monthly key periods", async () => {
    const pair = generateEd25519KeyPair()
    const entries = new Map<string, Uint8Array>()
    addValidBackupSet(
      entries,
      pair,
      "daily/2026-12-24/backup-manifest.json",
      "2026-12-24T00:00:00.000Z"
    )
    addValidBackupSet(
      entries,
      pair,
      "weekly/2026-W52/backup-manifest.json",
      "2026-12-27T23:59:59.000Z"
    )
    addValidBackupSet(
      entries,
      pair,
      "monthly/2026-12/backup-manifest.json",
      "2026-12-31T23:59:59.000Z"
    )
    const clock = { now: async () => new Date("2027-01-01T00:05:00.000Z") }
    const valid = await verifyRemoteState({
      storage: fakeStorage(entries),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      clock,
      maxCoverageDelayMs: 10 * 24 * 60 * 60 * 1000,
      maxBackupAgeMs: 10 * 24 * 60 * 60 * 1000,
      actionDeadlineMs: 60 * 60 * 1000,
    })
    expect(valid.alerts.some((alert) => alert.code === "backup-set-invalid")).toBe(false)

    const wrong = new Map<string, Uint8Array>()
    addValidBackupSet(
      wrong,
      pair,
      "daily/2026-12-24/backup-manifest.json",
      "2026-12-23T23:59:59.000Z"
    )
    addValidBackupSet(
      wrong,
      pair,
      "weekly/2026-W52/backup-manifest.json",
      "2026-12-20T03:00:00.000Z"
    )
    addValidBackupSet(
      wrong,
      pair,
      "monthly/2027-01/backup-manifest.json",
      "2026-12-31T03:00:00.000Z"
    )
    const invalid = await verifyRemoteState({
      storage: fakeStorage(wrong),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      clock,
      maxCoverageDelayMs: 10 * 24 * 60 * 60 * 1000,
      maxBackupAgeMs: 10 * 24 * 60 * 60 * 1000,
      actionDeadlineMs: 60 * 60 * 1000,
    })
    expect(invalid.alerts).toContainEqual(
      expect.objectContaining({
        code: "backup-set-invalid",
        subject: "daily/2026-12-24/backup-manifest.json",
      })
    )
    expect(invalid.alerts).toContainEqual(
      expect.objectContaining({
        code: "backup-set-invalid",
        subject: "weekly/2026-W52/backup-manifest.json",
      })
    )
    expect(invalid.alerts).toContainEqual(
      expect.objectContaining({
        code: "backup-set-invalid",
        subject: "monthly/2027-01/backup-manifest.json",
      })
    )
  })

  it("bounds concurrent GFS manifest/dump verification separately from batch parallelism", async () => {
    const pair = generateEd25519KeyPair()
    const entries = new Map<string, Uint8Array>()
    for (let day = 19; day <= 24; day += 1) {
      addValidBackupSet(
        entries,
        pair,
        `daily/2026-12-${day}/backup-manifest.json`,
        `2026-12-${day}T03:00:00.000Z`
      )
    }
    let activeManifestObjects = 0
    let maxManifestObjects = 0
    let totalGets = 0
    const storage: S3ObjectStorage = {
      putObject: async () => undefined,
      getObject: async (key) => {
        totalGets += 1
        const isManifestObject =
          key.includes("/database.dump.age") || key.includes("/baseline.json.age")
        if (isManifestObject) {
          activeManifestObjects += 1
          maxManifestObjects = Math.max(maxManifestObjects, activeManifestObjects)
        }
        try {
          await sleep(30)
          const value = entries.get(key)
          if (!value) throw new ObjectStorageError(404)
          return value
        } finally {
          if (isManifestObject) activeManifestObjects -= 1
        }
      },
      listKeys: async (prefix) =>
        [...entries.keys()].filter((key) => key.startsWith(prefix)).sort(),
    }
    const result = await verifyRemoteState({
      storage,
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      clock: { now: async () => new Date("2026-12-24T04:45:00.000Z") },
      maxCoverageDelayMs: 60 * 60 * 1000,
      maxBackupAgeMs: 10 * 24 * 60 * 60 * 1000,
      actionDeadlineMs: 60 * 60 * 1000,
    })
    expect(result.manifestsVerified).toBe(6)
    expect(totalGets).toBeGreaterThanOrEqual(12)
    expect(maxManifestObjects).toBeGreaterThan(0)
    expect(maxManifestObjects).toBeLessThanOrEqual(2)
  })

  it("retries isolated 503 GET failures without emitting invalid alerts", async () => {
    const pair = generateEd25519KeyPair()
    const { envelope, ciphertext } = validErasureEnvelope(pair)
    const entries = new Map<string, Uint8Array>()
    const manifestKey = "daily/2026-12-24/backup-manifest.json"
    addValidBackupSet(entries, pair, manifestKey, "2026-12-24T03:00:00.000Z")
    const batchKey = "20261224T044500Z-complete"
    entries.set(
      `erasures/${batchKey}/envelope.json`,
      new TextEncoder().encode(JSON.stringify(envelope))
    )
    entries.set(`erasures/${batchKey}/ciphertext.age`, ciphertext)
    const base = fakeStorage(entries)
    const manifest = JSON.parse(new TextDecoder().decode(entries.get(manifestKey)!)) as {
      id: string
    }
    const failingKeys = new Set([
      manifestKey,
      `daily/2026-12-24/${manifest.id}/database.dump.age`,
      `erasures/${batchKey}/envelope.json`,
      `erasures/${batchKey}/ciphertext.age`,
    ])
    const attempts = new Map<string, number>()
    let listFailures = 1
    let listAttempts = 0
    const storage: S3ObjectStorage = {
      putObject: (key, bytes, options) => base.putObject(key, bytes, options),
      getObject: async (key) => {
        attempts.set(key, (attempts.get(key) ?? 0) + 1)
        if (failingKeys.has(key)) {
          failingKeys.delete(key)
          if (key.endsWith("/ciphertext.age")) {
            throw Object.assign(new Error("socket reset"), { code: "ECONNRESET" })
          }
          throw new ObjectStorageError(503, "SlowDown")
        }
        return base.getObject(key)
      },
      listKeys: async (prefix) => {
        listAttempts += 1
        if (listFailures > 0) {
          listFailures -= 1
          throw new ObjectStorageError(503, "SlowDown")
        }
        return base.listKeys(prefix)
      },
    }
    const result = await verifyRemoteState({
      storage,
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      clock: { now: async () => new Date("2026-12-24T04:45:00.000Z") },
      maxCoverageDelayMs: 60 * 60 * 1000,
      maxBackupAgeMs: 10 * 24 * 60 * 60 * 1000,
      actionDeadlineMs: 60 * 60 * 1000,
      retryDelayMs: 1,
    })
    expect(result).toMatchObject({ manifestsVerified: 1, batchesVerified: 1, alerts: [] })
    expect(listAttempts).toBe(2)
    for (const key of failingKeys) expect(key).toBeTruthy()
  })

  it("reports persistent 503 GET failures as storage-unavailable instead of invalid data", async () => {
    const pair = generateEd25519KeyPair()
    const { envelope, ciphertext } = validErasureEnvelope(pair)
    const entries = new Map<string, Uint8Array>()
    const manifestKey = "daily/2026-12-24/backup-manifest.json"
    addValidBackupSet(entries, pair, manifestKey, "2026-12-24T03:00:00.000Z")
    const batchKey = "20261224T044500Z-complete"
    entries.set(
      `erasures/${batchKey}/envelope.json`,
      new TextEncoder().encode(JSON.stringify(envelope))
    )
    entries.set(`erasures/${batchKey}/ciphertext.age`, ciphertext)
    const base = fakeStorage(entries)
    const manifest = JSON.parse(new TextDecoder().decode(entries.get(manifestKey)!)) as {
      id: string
    }
    const dumpKey = `daily/2026-12-24/${manifest.id}/database.dump.age`
    const ciphertextKey = `erasures/${batchKey}/ciphertext.age`
    const storage: S3ObjectStorage = {
      putObject: (key, bytes, options) => base.putObject(key, bytes, options),
      getObject: async (key) => {
        if (key === dumpKey || key === ciphertextKey) {
          throw new ObjectStorageError(503, "SlowDown")
        }
        return base.getObject(key)
      },
      listKeys: (prefix) => base.listKeys(prefix),
    }
    const result = await verifyRemoteState({
      storage,
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      clock: { now: async () => new Date("2026-12-24T04:45:00.000Z") },
      maxCoverageDelayMs: 60 * 60 * 1000,
      maxBackupAgeMs: 10 * 24 * 60 * 60 * 1000,
      actionDeadlineMs: 60 * 60 * 1000,
      retryDelayMs: 1,
      retryAttempts: 2,
    })
    expect(result.alerts.every((alert) => alert.code === "storage-unavailable")).toBe(true)
    expect(result.alerts).toContainEqual(
      expect.objectContaining({ code: "storage-unavailable", subject: dumpKey })
    )
    expect(result.alerts).toContainEqual(
      expect.objectContaining({ code: "storage-unavailable", subject: ciphertextKey })
    )
    expect(result.alerts).not.toContainEqual(
      expect.objectContaining({ code: "backup-set-invalid" })
    )
    expect(result.alerts).not.toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid" })
    )
  })

  it("reports persistent manifest GET failures as storage-unavailable instead of backup-set-invalid", async () => {
    const pair = generateEd25519KeyPair()
    const entries = new Map<string, Uint8Array>()
    const manifestKey = "daily/2026-12-24/backup-manifest.json"
    addValidBackupSet(entries, pair, manifestKey, "2026-12-24T03:00:00.000Z")
    const base = fakeStorage(entries)
    let manifestAttempts = 0
    const storage: S3ObjectStorage = {
      putObject: (key, bytes, options) => base.putObject(key, bytes, options),
      getObject: async (key) => {
        if (key === manifestKey) {
          manifestAttempts += 1
          throw new ObjectStorageError(503, "SlowDown")
        }
        return base.getObject(key)
      },
      listKeys: (prefix) => base.listKeys(prefix),
    }
    const result = await verifyRemoteState({
      storage,
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      clock: { now: async () => new Date("2026-12-24T04:45:00.000Z") },
      maxCoverageDelayMs: 60 * 60 * 1000,
      maxBackupAgeMs: 10 * 24 * 60 * 60 * 1000,
      actionDeadlineMs: 60 * 60 * 1000,
      retryDelayMs: 1,
      retryAttempts: 2,
    })
    expect(manifestAttempts).toBe(2)
    expect(result.alerts).toContainEqual(
      expect.objectContaining({ code: "storage-unavailable", subject: manifestKey })
    )
    expect(result.alerts).not.toContainEqual(
      expect.objectContaining({ code: "backup-set-invalid", subject: manifestKey })
    )
  })
})
describe("partial lifecycle expiration after locks (Spec 004, 8.1/T14)", () => {
  const missingKeyStorage = (
    entries: Map<string, Uint8Array>,
    missing: (key: string) => boolean,
    modifiedAt?: Record<string, string>
  ): S3ObjectStorage => {
    const base = fakeStorage(entries)
    return {
      putObject: (key, bytes, options) => base.putObject(key, bytes, options),
      getObject: async (key) => {
        if (missing(key)) throw new ObjectStorageError(404)
        return base.getObject(key)
      },
      listKeys: (prefix) => base.listKeys(prefix),
      ...(modifiedAt
        ? {
            objectModifiedAt: async (key: string) => {
              const raw = modifiedAt[key]
              if (!raw) throw new ObjectStorageError(404)
              return new Date(raw)
            },
          }
        : {}),
    }
  }
  const DAILY_META = {
    "daily/2026-12-24/backup-manifest.json": "2026-12-24T03:00:00.000Z",
    "daily/2026-12-24/20261224T030000Z-abcdef/database.dump.age": "2026-12-24T03:00:00.000Z",
    "daily/2026-12-24/20261224T030000Z-abcdef/baseline.json.age": "2026-12-24T03:00:00.000Z",
  }

  it("does not alert an incomplete backup set after its lock expired, but alerts inside the lock", async () => {
    const pair = generateEd25519KeyPair()
    const manifestKey = "daily/2026-12-24/backup-manifest.json"
    const dumpKey = "daily/2026-12-24/20261224T030000Z-abcdef/database.dump.age"
    const baselineKey = "daily/2026-12-24/20261224T030000Z-abcdef/baseline.json.age"
    const setupEntries = (removeDump: boolean, removeBaseline: boolean) => {
      const entries = new Map<string, Uint8Array>()
      addValidBackupSet(entries, pair, manifestKey, "2026-12-24T03:00:00.000Z")
      if (removeDump) entries.delete(dumpKey)
      if (removeBaseline) entries.delete(baselineKey)
      return entries
    }
    const verify = (entries: Map<string, Uint8Array>, now: string, missing?: string) =>
      verifyRemoteState({
        storage: missing
          ? missingKeyStorage(entries, (key) => key === missing, DAILY_META)
          : fakeStorage(entries, { modifiedAt: DAILY_META }),
        signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
        clock: { now: async () => new Date(now) },
        maxCoverageDelayMs: 365 * 24 * 60 * 60 * 1000,
        maxBackupAgeMs: 365 * 24 * 60 * 60 * 1000,
        actionDeadlineMs: 60 * 60 * 1000,
      })

    const afterLock = await verify(setupEntries(true, false), "2026-12-31T04:00:00.000Z")
    expect(afterLock.alerts).not.toContainEqual(
      expect.objectContaining({ code: "backup-set-invalid", subject: manifestKey })
    )
    const insideLock = await verify(setupEntries(true, false), "2026-12-30T03:00:00.000Z")
    expect(insideLock.alerts).toContainEqual(
      expect.objectContaining({ code: "backup-set-invalid", subject: manifestKey })
    )
    const baselineAfterLock = await verify(setupEntries(false, true), "2026-12-31T04:00:00.000Z")
    expect(baselineAfterLock.alerts).not.toContainEqual(
      expect.objectContaining({ code: "backup-set-invalid", subject: manifestKey })
    )
    const disappearingDumpAfterLock = await verify(
      setupEntries(false, false),
      "2026-12-31T04:00:00.000Z",
      dumpKey
    )
    expect(disappearingDumpAfterLock.alerts).not.toContainEqual(
      expect.objectContaining({ code: "backup-set-invalid", subject: manifestKey })
    )
    const disappearingDumpInsideLock = await verify(
      setupEntries(false, false),
      "2026-12-30T03:00:00.000Z",
      dumpKey
    )
    expect(disappearingDumpInsideLock.alerts).toContainEqual(
      expect.objectContaining({ code: "backup-set-invalid", subject: manifestKey })
    )
    const disappearingManifestAfterLock = await verify(
      setupEntries(false, false),
      "2027-01-02T00:00:00.000Z",
      manifestKey
    )
    expect(disappearingManifestAfterLock.alerts).not.toContainEqual(
      expect.objectContaining({ code: "backup-set-invalid", subject: manifestKey })
    )
    const disappearingManifestInsideLock = await verify(
      setupEntries(false, false),
      "2026-12-26T00:00:00.000Z",
      manifestKey
    )
    expect(disappearingManifestInsideLock.alerts).toContainEqual(
      expect.objectContaining({ code: "backup-set-invalid", subject: manifestKey })
    )
  })

  it("does not alert an incomplete erasure pair after its lock expired, but alerts inside the lock", async () => {
    const pair = generateEd25519KeyPair()
    const { envelope, ciphertext } = validErasureEnvelope(pair)
    const manifestKey = "daily/2026-12-24/backup-manifest.json"
    const batchKey = "20261224T044500Z-complete"
    const envelopeKey = `erasures/${batchKey}/envelope.json`
    const ciphertextKey = `erasures/${batchKey}/ciphertext.age`
    const cover = "2026-12-24T04:45:00.000Z"
    const entriesFor = () => {
      const entries = new Map<string, Uint8Array>()
      addValidBackupSet(entries, pair, manifestKey, "2026-12-24T03:00:00.000Z")
      entries.set(envelopeKey, new TextEncoder().encode(JSON.stringify(envelope)))
      entries.set(ciphertextKey, ciphertext)
      return entries
    }
    const verify = (entries: Map<string, Uint8Array>, now: string, missing?: string) =>
      verifyRemoteState({
        storage: missing
          ? missingKeyStorage(entries, (key) => key === missing)
          : fakeStorage(entries),
        signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
        clock: { now: async () => new Date(now) },
        maxCoverageDelayMs: 365 * 24 * 60 * 60 * 1000,
        maxBackupAgeMs: 365 * 24 * 60 * 60 * 1000,
        actionDeadlineMs: 60 * 60 * 1000,
      })
    const lockEnd = Date.parse(cover) + 100 * 24 * 60 * 60 * 1000
    const after = new Date(lockEnd + 60 * 60 * 1000).toISOString()
    const before = new Date(lockEnd - 60 * 60 * 1000).toISOString()

    const envelopeOnly = entriesFor()
    envelopeOnly.delete(ciphertextKey)
    const envelopeOnlyAfter = await verify(envelopeOnly, after, undefined)
    expect(envelopeOnlyAfter.alerts).not.toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid", subject: batchKey })
    )
    const envelopeOnlyBefore = await verify(envelopeOnly, before)
    expect(envelopeOnlyBefore.alerts).toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid", subject: batchKey })
    )
    const disappearingCiphertextAfter = await verify(entriesFor(), after, ciphertextKey)
    expect(disappearingCiphertextAfter.alerts).not.toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid", subject: batchKey })
    )
    const disappearingCiphertextBefore = await verify(entriesFor(), before, ciphertextKey)
    expect(disappearingCiphertextBefore.alerts).toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid", subject: batchKey })
    )
  })

  it("measures weekly and monthly copy lock expiry from the copy object creation date", async () => {
    const pair = generateEd25519KeyPair()
    const verify = (
      entries: Map<string, Uint8Array>,
      missing: string | undefined,
      now: string,
      meta: Record<string, string>
    ) =>
      verifyRemoteState({
        storage: missing
          ? missingKeyStorage(entries, (key) => key === missing, meta)
          : fakeStorage(entries, { modifiedAt: meta }),
        signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
        clock: { now: async () => new Date(now) },
        maxCoverageDelayMs: 365 * 24 * 60 * 60 * 1000,
        maxBackupAgeMs: 365 * 24 * 60 * 60 * 1000,
        actionDeadlineMs: 60 * 60 * 1000,
      })
    const weeklyKey = "weekly/2026-W51/backup-manifest.json"
    const weeklyDump = "weekly/2026-W51/20261220T030000Z-abcdef/database.dump.age"
    const weeklyEntries = new Map<string, Uint8Array>()
    addValidBackupSet(
      weeklyEntries,
      pair,
      weeklyKey,
      "2026-12-20T03:00:00.000Z",
      "20261220T030000Z-abcdef"
    )
    const weeklyMeta = {
      [weeklyKey]: "2026-12-27T03:00:00.000Z",
      [weeklyDump]: "2026-12-27T03:00:00.000Z",
    }
    const weeklyLockEnd = "2027-01-24T03:00:00.000Z"
    const weeklyBefore = await verify(
      new Map(weeklyEntries),
      weeklyDump,
      "2027-01-18T04:00:00.000Z",
      weeklyMeta
    )
    const weeklyAlert = weeklyBefore.alerts.find(
      (alert) => alert.code === "backup-set-invalid" && alert.subject === weeklyKey
    )
    expect(weeklyAlert).toBeDefined()
    expect(Date.parse(weeklyAlert!.actionBy)).toBeLessThan(Date.parse(weeklyLockEnd))
    const weeklyAfter = await verify(
      new Map(weeklyEntries),
      weeklyDump,
      "2027-01-25T04:00:00.000Z",
      weeklyMeta
    )
    expect(weeklyAfter.alerts).not.toContainEqual(
      expect.objectContaining({ code: "backup-set-invalid", subject: weeklyKey })
    )
    const tamperedEntries = new Map(weeklyEntries)
    tamperedEntries.set(weeklyDump, new TextEncoder().encode("tampered"))
    const weeklyTampered = await verify(
      tamperedEntries,
      undefined,
      "2027-01-18T04:00:00.000Z",
      weeklyMeta
    )
    const tamperAlert = weeklyTampered.alerts.find(
      (alert) => alert.code === "backup-set-invalid" && alert.subject === weeklyKey
    )
    expect(tamperAlert).toBeDefined()
    expect(Date.parse(tamperAlert!.actionBy)).toBeLessThan(Date.parse(weeklyLockEnd))

    const monthlyKey = "monthly/2026-12/backup-manifest.json"
    const monthlyDump = "monthly/2026-12/20261220T030000Z-abcdef/database.dump.age"
    const monthlyEntries = new Map<string, Uint8Array>()
    addValidBackupSet(
      monthlyEntries,
      pair,
      monthlyKey,
      "2026-12-20T03:00:00.000Z",
      "20261220T030000Z-abcdef"
    )
    const monthlyMeta = {
      [monthlyKey]: "2027-01-15T03:00:00.000Z",
      [monthlyDump]: "2027-01-15T03:00:00.000Z",
    }
    const monthlyLockEnd = Date.parse("2027-01-15T03:00:00.000Z") + 92 * 24 * 60 * 60 * 1000
    const monthlyBefore = await verify(
      new Map(monthlyEntries),
      monthlyDump,
      new Date(monthlyLockEnd - 60 * 60 * 1000).toISOString(),
      monthlyMeta
    )
    const monthlyAlert = monthlyBefore.alerts.find(
      (alert) => alert.code === "backup-set-invalid" && alert.subject === monthlyKey
    )
    expect(monthlyAlert).toBeDefined()
    expect(Date.parse(monthlyAlert!.actionBy)).toBeLessThan(monthlyLockEnd)
    const monthlyAfter = await verify(
      new Map(monthlyEntries),
      monthlyDump,
      new Date(monthlyLockEnd + 60 * 60 * 1000).toISOString(),
      monthlyMeta
    )
    expect(monthlyAfter.alerts).not.toContainEqual(
      expect.objectContaining({ code: "backup-set-invalid", subject: monthlyKey })
    )
  })

  it("does not alert an envelope-only or envelope+ciphertext disappearance after the lock, but alerts inside it", async () => {
    const pair = generateEd25519KeyPair()
    const { envelope, ciphertext } = validErasureEnvelope(pair)
    const manifestKey = "daily/2026-12-24/backup-manifest.json"
    const batchKey = "20261224T044500Z-envelope"
    const envelopeKey = `erasures/${batchKey}/envelope.json`
    const ciphertextKey = `erasures/${batchKey}/ciphertext.age`
    const cover = "2026-12-24T04:45:00.000Z"
    const baseEntries = () => {
      const entries = new Map<string, Uint8Array>()
      addValidBackupSet(entries, pair, manifestKey, "2026-12-24T03:00:00.000Z")
      entries.set(envelopeKey, new TextEncoder().encode(JSON.stringify(envelope)))
      entries.set(ciphertextKey, ciphertext)
      return entries
    }
    const verify = (
      entries: Map<string, Uint8Array>,
      missing: (key: string) => boolean,
      now: string
    ) =>
      verifyRemoteState({
        storage: missingKeyStorage(entries, missing, DAILY_META),
        signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
        clock: { now: async () => new Date(now) },
        maxCoverageDelayMs: 365 * 24 * 60 * 60 * 1000,
        maxBackupAgeMs: 365 * 24 * 60 * 60 * 1000,
        actionDeadlineMs: 60 * 60 * 1000,
      })
    const lockEnd = Date.parse(cover) + 100 * 24 * 60 * 60 * 1000
    const after = new Date(lockEnd + 60 * 60 * 1000).toISOString()
    const before = new Date(lockEnd - 60 * 60 * 1000).toISOString()

    const envelopeOnly = baseEntries()
    envelopeOnly.delete(ciphertextKey)
    const envelopeDisappearedAfter = await verify(envelopeOnly, (key) => key === envelopeKey, after)
    expect(envelopeDisappearedAfter.alerts).not.toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid", subject: batchKey })
    )
    const envelopeDisappearedBefore = await verify(
      envelopeOnly,
      (key) => key === envelopeKey,
      before
    )
    expect(envelopeDisappearedBefore.alerts).toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid", subject: batchKey })
    )
    const bothDisappearedAfter = await verify(
      baseEntries(),
      (key) => key === envelopeKey || key === ciphertextKey,
      after
    )
    expect(bothDisappearedAfter.alerts).not.toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid", subject: batchKey })
    )
    const bothDisappearedBefore = await verify(
      baseEntries(),
      (key) => key === envelopeKey || key === ciphertextKey,
      before
    )
    expect(bothDisappearedBefore.alerts).toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid", subject: batchKey })
    )
  })
})
