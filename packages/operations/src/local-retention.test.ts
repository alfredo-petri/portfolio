import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { ManualClock } from "./clock.ts"
import { generateEd25519KeyPair, signJson } from "./crypto.ts"
import { createLocalErasureDestination } from "./erasure-destination.ts"
import { parseBackupManifest, type ErasureEnvelope } from "./formats.ts"
import {
  DEFAULT_LOCAL_RETENTION_DAYS,
  markDeployValidated,
  markObservationClosed,
  pruneLocalBackups,
  retentionFailed,
  verifyLocalBackup,
} from "./local-retention.ts"

const roots: string[] = []
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-ops-retention-"))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")

const writePrivate = (path: string, data: string | Uint8Array) => {
  writeFileSync(path, data, { mode: 0o600 })
  chmodSync(path, 0o600)
}

const makeBackup = (
  base: string,
  {
    id,
    kind,
    snapshotAt,
    privateKey,
    keyRef = "host-ed25519:test-1",
  }: {
    id: string
    kind: "manual" | "pre-migration"
    snapshotAt: string
    privateKey: string
    keyRef?: string
  }
): string => {
  const directory = join(base, id)
  mkdirSync(directory, { mode: 0o700 })
  chmodSync(directory, 0o700)
  const dump = Buffer.from("age-encryption.org/v1\nsynthetic-dump")
  const baseline = Buffer.from("age-encryption.org/v1\nsynthetic-baseline")
  writePrivate(join(directory, "database.dump.age"), dump)
  writePrivate(join(directory, "baseline.json.age"), baseline)
  const manifest = signJson(
    {
      version: 1 as const,
      id,
      kind,
      snapshotAt,
      erasureSequence: "0",
      configVersion: 1,
      configSha256: "a".repeat(64),
      configSize: "1",
      keyRef,
      files: {
        dump: {
          name: "database.dump.age",
          sha256: sha(dump),
          size: String(dump.byteLength),
          encryptedAt: snapshotAt,
        },
        baseline: {
          name: "baseline.json.age",
          sha256: sha(baseline),
          size: String(baseline.byteLength),
          encryptedAt: snapshotAt,
        },
      },
    },
    privateKey
  )
  writePrivate(join(directory, "backup-manifest.json"), JSON.stringify(manifest))
  return directory
}

describe("local backup retention (Spec 004, 8.1)", () => {
  it("defaults to 7 days and removes only expired manual backups using the injected clock", async () => {
    const root = makeRoot()
    const base = join(root, "backups")
    mkdirSync(base, { mode: 0o755 })
    const pair = generateEd25519KeyPair()
    const now = "2026-12-23T12:00:00.000Z"
    const expired = makeBackup(base, {
      id: "expired",
      kind: "manual",
      snapshotAt: "2026-12-16T11:59:59.000Z",
      privateKey: pair.privateKey,
    })
    const fresh = makeBackup(base, {
      id: "fresh",
      kind: "manual",
      snapshotAt: "2026-12-16T12:00:01.000Z",
      privateKey: pair.privateKey,
    })
    const alerts: unknown[] = []
    expect(DEFAULT_LOCAL_RETENTION_DAYS).toBe(7)
    expect(
      await verifyLocalBackup({
        directory: fresh,
        signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      })
    ).toMatchObject({
      id: "fresh",
    })

    const result = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock(now),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      alert: (event) => alerts.push(event),
    })
    expect(result.removed).toEqual(["expired"])
    expect(result.kept).toEqual(["fresh"])
    expect(alerts).toEqual([])
    expect(existsSync(expired)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(statSync(base).mode & 0o777).toBe(0o700)

    const custom = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock(now),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      retentionDays: 1,
      alert: (event) => alerts.push(event),
    })
    expect(custom.removed).toEqual(["fresh"])
  })

  it("protects a pre-migration backup until deploy validation and observation close", async () => {
    const root = makeRoot()
    const base = join(root, "backups")
    mkdirSync(base, { mode: 0o700 })
    const pair = generateEd25519KeyPair()
    const expired = makeBackup(base, {
      id: "pre-migration-expired",
      kind: "pre-migration",
      snapshotAt: "2026-12-15T00:00:00.000Z",
      privateKey: pair.privateKey,
    })
    const fresh = makeBackup(base, {
      id: "pre-migration-fresh",
      kind: "pre-migration",
      snapshotAt: "2026-12-23T11:00:00.000Z",
      privateKey: pair.privateKey,
    })
    const alerts: Array<{ code: string; backupId?: string }> = []
    const run = () =>
      pruneLocalBackups({
        directory: base,
        clock: new ManualClock("2026-12-23T12:00:00.000Z"),
        signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
        alert: (event) => alerts.push(event),
      })

    const first = await run()
    expect(first.removed).toEqual([])
    expect(first.kept).toEqual(["pre-migration-expired", "pre-migration-fresh"])
    expect(alerts).toEqual([
      expect.objectContaining({
        code: "pre-migration-backup-protected",
        backupId: "pre-migration-expired",
      }),
    ])

    markDeployValidated(expired)
    const second = await run()
    expect(second.removed).toEqual([])
    expect(statSync(expired).mode & 0o777).toBe(0o700)

    markObservationClosed(expired)
    expect(JSON.parse(readFileSync(join(expired, "pre-migration-state.json"), "utf8"))).toEqual({
      deployValidated: true,
      observationClosed: true,
    })
    await expect(
      verifyLocalBackup({
        directory: expired,
        signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      })
    ).resolves.toMatchObject({ kind: "pre-migration" })

    const third = await run()
    expect(third.removed).toEqual(["pre-migration-expired"])
    expect(existsSync(expired)).toBe(false)
    expect(existsSync(fresh)).toBe(true)

    // Once both conditions are met, even an unexpired pre-migration backup may leave.
    markDeployValidated(fresh)
    markObservationClosed(fresh)
    const fourth = await run()
    expect(fourth.removed).toEqual(["pre-migration-fresh"])
  })

  it("keeps tampered or invalid backups and alerts without following symlinks", async () => {
    const root = makeRoot()
    const base = join(root, "backups")
    mkdirSync(base, { mode: 0o700 })
    const pair = generateEd25519KeyPair()
    const tampered = makeBackup(base, {
      id: "tampered",
      kind: "manual",
      snapshotAt: "2026-12-01T00:00:00.000Z",
      privateKey: pair.privateKey,
    })
    writeFileSync(join(tampered, "database.dump.age"), "age-encryption.org/v1\ntampered")
    const alerts: Array<{ code: string; backupId?: string }> = []
    const result = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock("2026-12-23T12:00:00.000Z"),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      alert: (event) => alerts.push(event),
    })
    expect(result.removed).toEqual([])
    expect(result.kept).toEqual(["tampered"])
    expect(alerts).toEqual([
      expect.objectContaining({ code: "local-backup-invalid", backupId: "tampered" }),
    ])
    expect(existsSync(tampered)).toBe(true)
    expect(() =>
      parseBackupManifest(
        JSON.parse(readFileSync(join(tampered, "backup-manifest.json"), "utf8")),
        pair.publicKey
      )
    ).not.toThrow()
  })
  it("keeps an expired pre-migration backup when only observation is closed", async () => {
    const root = makeRoot()
    const base = join(root, "backups")
    mkdirSync(base, { mode: 0o700 })
    const pair = generateEd25519KeyPair()
    const directory = makeBackup(base, {
      id: "only-observation-closed",
      kind: "pre-migration",
      snapshotAt: "2026-12-15T00:00:00.000Z",
      privateKey: pair.privateKey,
    })
    markObservationClosed(directory)
    const alerts: Array<{ code: string; backupId?: string }> = []
    const first = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock("2026-12-23T12:00:00.000Z"),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      alert: (event) => alerts.push(event),
    })
    expect(first.removed).toEqual([])
    expect(first.kept).toEqual(["only-observation-closed"])
    expect(alerts).toEqual([
      expect.objectContaining({
        code: "pre-migration-backup-protected",
        backupId: "only-observation-closed",
      }),
    ])
    markDeployValidated(directory)
    const second = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock("2026-12-23T12:00:00.000Z"),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
    })
    expect(second.removed).toEqual(["only-observation-closed"])
  })

  it("expires backups signed with a historical keyRef when the key ring includes it", async () => {
    const root = makeRoot()
    const base = join(root, "backups")
    mkdirSync(base, { mode: 0o700 })
    const oldPair = generateEd25519KeyPair()
    const newPair = generateEd25519KeyPair()
    const old = makeBackup(base, {
      id: "old-key",
      kind: "manual",
      snapshotAt: "2026-12-01T00:00:00.000Z",
      privateKey: oldPair.privateKey,
      keyRef: "host-ed25519:old-1",
    })
    const current = makeBackup(base, {
      id: "new-key",
      kind: "manual",
      snapshotAt: "2026-12-23T11:00:00.000Z",
      privateKey: newPair.privateKey,
      keyRef: "host-ed25519:new-1",
    })
    const withoutOld = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock("2026-12-23T12:00:00.000Z"),
      signingPublicKeys: { "host-ed25519:new-1": newPair.publicKey },
    })
    expect(withoutOld.removed).toEqual([])
    expect(withoutOld.kept).toEqual(["new-key", "old-key"])
    expect(withoutOld.alerts).toContainEqual(
      expect.objectContaining({ code: "local-backup-invalid", backupId: "old-key" })
    )
    const withHistory = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock("2026-12-23T12:00:00.000Z"),
      signingPublicKeys: {
        "host-ed25519:old-1": oldPair.publicKey,
        "host-ed25519:new-1": newPair.publicKey,
      },
    })
    expect(withHistory.removed).toEqual(["old-key"])
    expect(withHistory.kept).toEqual(["new-key"])
    expect(existsSync(old)).toBe(false)
    expect(existsSync(current)).toBe(true)
  })

  it("reports prune failure alerts as failures and removes stale .tmp residues", async () => {
    const root = makeRoot()
    const base = join(root, "backups")
    mkdirSync(base, { mode: 0o700 })
    const pair = generateEd25519KeyPair()
    const expired = makeBackup(base, {
      id: "cannot-remove",
      kind: "manual",
      snapshotAt: "2026-12-01T00:00:00.000Z",
      privateKey: pair.privateKey,
    })
    mkdirSync(join(base, ".tmp"), { mode: 0o700 })
    const tmpDir = join(base, ".tmp", "portfolio-backup-stale")
    mkdirSync(tmpDir, { mode: 0o700 })
    writeFileSync(join(tmpDir, "database.dump"), "PGDMP PLAINTEXT", { mode: 0o600 })
    const failed = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock("2026-12-23T12:00:00.000Z"),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      removeBackup: () => {
        throw new Error("simulated removal failure")
      },
    })
    expect(failed.removed).toEqual([])
    expect(failed.kept).toEqual(["cannot-remove"])
    expect(failed.residues).toBe(1)
    expect(failed.alerts).toContainEqual(
      expect.objectContaining({ code: "local-backup-prune-failed", backupId: "cannot-remove" })
    )
    expect(failed.alerts).toContainEqual(
      expect.objectContaining({ code: "local-backup-residue-removed" })
    )
    expect(retentionFailed(failed.alerts)).toBe(true)
    expect(existsSync(tmpDir)).toBe(false)
    expect(existsSync(expired)).toBe(true)
    const protectedOnly = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock("2026-12-23T12:00:00.000Z"),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
    }).catch(() => ({ alerts: [] }))
    expect(retentionFailed(protectedOnly.alerts)).toBe(false)
  })
  it("survives an interrupted state replace or removal leaving stale temp files", async () => {
    const root = makeRoot()
    const base = join(root, "backups")
    mkdirSync(base, { mode: 0o700 })
    const pair = generateEd25519KeyPair()
    const directory = makeBackup(base, {
      id: "interrupted-state",
      kind: "pre-migration",
      snapshotAt: "2026-12-01T00:00:00.000Z",
      privateKey: pair.privateKey,
    })
    writeFileSync(
      join(directory, "pre-migration-state.json.deadbeef1234.tmp"),
      '{"deployValidated":true,"observationClosed":false}',
      { mode: 0o600 }
    )
    await expect(
      verifyLocalBackup({
        directory,
        signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      })
    ).resolves.toMatchObject({ id: "interrupted-state" })
    expect(markDeployValidated(directory)).toEqual({
      deployValidated: true,
      observationClosed: false,
    })
    expect(existsSync(join(directory, "pre-migration-state.json.deadbeef1234.tmp"))).toBe(false)

    // Simulate an interrupted atomic removal: only a .tmp/removing-* residue remains.
    const interruptedRemoval = makeBackup(base, {
      id: "removing-gone",
      kind: "manual",
      snapshotAt: "2026-12-01T00:00:00.000Z",
      privateKey: pair.privateKey,
    })
    const trashRoot = join(base, ".tmp")
    mkdirSync(trashRoot, { recursive: true, mode: 0o700 })
    const trash = join(trashRoot, "removing-removing-gone-deadbeef")
    mkdirSync(trash, { mode: 0o700 })
    writeFileSync(join(trash, "partial"), "PGDMP", { mode: 0o600 })
    rmSync(interruptedRemoval, { recursive: true, force: true })
    const pruned = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock("2026-12-23T12:00:00.000Z"),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
    })
    expect(pruned.residues).toBe(1)
    expect(pruned.alerts.every((alert) => alert.code !== "local-backup-invalid")).toBe(true)
    expect(existsSync(trash)).toBe(false)
    expect(existsSync(directory)).toBe(true)
  })
  it("keeps a partially removed backup in .tmp and deletes the remainder next cycle", async () => {
    const root = makeRoot()
    const base = join(root, "backups")
    mkdirSync(base, { mode: 0o700 })
    const pair = generateEd25519KeyPair()
    const directory = makeBackup(base, {
      id: "atomic-removal",
      kind: "manual",
      snapshotAt: "2026-12-01T00:00:00.000Z",
      privateKey: pair.privateKey,
    })
    const trashed: string[] = []
    const failed = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock("2026-12-23T12:00:00.000Z"),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      removeTrash: (trash) => {
        trashed.push(trash)
        // Remove one file, then fail as an interrupted removal would.
        rmSync(join(trash, "database.dump.age"))
        throw new Error("interrupted removal")
      },
    })
    expect(trashed[0]).toContain(join(base, ".tmp", "removing-atomic-removal-"))
    expect(failed.removed).toEqual(["atomic-removal"])
    expect(failed.kept).toEqual([])
    expect(failed.alerts).toContainEqual(
      expect.objectContaining({ code: "local-backup-prune-failed", backupId: "atomic-removal" })
    )
    expect(existsSync(directory)).toBe(false)
    expect(existsSync(join(trashed[0]!, "baseline.json.age"))).toBe(true)
    expect(retentionFailed(failed.alerts)).toBe(true)

    const cleaned = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock("2026-12-23T12:00:00.000Z"),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
    })
    expect(cleaned.residues).toBe(1)
    expect(cleaned.alerts).toContainEqual(
      expect.objectContaining({ code: "local-backup-residue-removed" })
    )
    expect(existsSync(trashed[0]!)).toBe(false)
    expect(existsSync(join(base, ".tmp")) ? readdirSync(join(base, ".tmp")) : []).toEqual([])
  })

  it("removes expired local erasure batches and keeps invalid or fresh ones", async () => {
    const root = makeRoot()
    const backups = join(root, "backups")
    const erasures = join(root, "erasures")
    mkdirSync(backups, { mode: 0o700 })
    const pair = generateEd25519KeyPair()
    const makeBatch = (coverageAt: string) => {
      const ciphertext = new TextEncoder().encode(`synthetic ciphertext ${coverageAt}`)
      const envelope = signJson(
        {
          version: 1 as const,
          sequence: "1",
          coverageAt,
          ciphertextSha256: sha(ciphertext),
          ciphertextSize: String(ciphertext.byteLength),
          keyRef: "host-ed25519:test-1",
        },
        pair.privateKey
      ) as ErasureEnvelope
      return { envelope, ciphertext }
    }
    const destination = createLocalErasureDestination(erasures)
    const expiredKey = (await destination.write(makeBatch("2026-12-10T00:00:00.000Z"))).key
    const freshKey = (await destination.write(makeBatch("2026-12-23T00:00:00.000Z"))).key
    const invalidKey = (await destination.write(makeBatch("2026-12-09T00:00:00.000Z"))).key
    writeFileSync(join(erasures, invalidKey, "ciphertext.age"), "tampered", { mode: 0o600 })
    const alerts: Array<{ code: string; backupId?: string }> = []
    const result = await pruneLocalBackups({
      directory: backups,
      erasureDirectory: erasures,
      clock: new ManualClock("2026-12-23T12:00:00.000Z"),
      signingPublicKeys: { "host-ed25519:test-1": pair.publicKey },
      alert: (event) => alerts.push(event),
    })
    expect(result.erasureBatchesRemoved).toEqual([expiredKey])
    expect(result.erasureBatchesKept).toEqual([freshKey, invalidKey].sort())
    expect(alerts).toContainEqual(
      expect.objectContaining({ code: "local-erasure-batch-invalid", backupId: invalidKey })
    )
    expect(existsSync(join(erasures, expiredKey))).toBe(false)
    expect(existsSync(join(erasures, freshKey))).toBe(true)
    expect(existsSync(join(erasures, invalidKey))).toBe(true)
    expect(await destination.list!()).toEqual([freshKey, invalidKey].sort())
  })
})
