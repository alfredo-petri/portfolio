import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { ManualClock } from "./clock.ts"
import { generateEd25519KeyPair, signJson } from "./crypto.ts"
import { parseBackupManifest } from "./formats.ts"
import {
  DEFAULT_LOCAL_RETENTION_DAYS,
  markDeployValidated,
  markObservationClosed,
  pruneLocalBackups,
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
  }: { id: string; kind: "manual" | "pre-migration"; snapshotAt: string; privateKey: string }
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
      keyRef: "host-ed25519:test-1",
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
      await verifyLocalBackup({ directory: fresh, signingPublicKey: pair.publicKey })
    ).toMatchObject({
      id: "fresh",
    })

    const result = await pruneLocalBackups({
      directory: base,
      clock: new ManualClock(now),
      signingPublicKey: pair.publicKey,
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
      signingPublicKey: pair.publicKey,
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
        signingPublicKey: pair.publicKey,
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
      verifyLocalBackup({ directory: expired, signingPublicKey: pair.publicKey })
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
      signingPublicKey: pair.publicKey,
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
})
