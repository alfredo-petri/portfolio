import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, join } from "node:path"

import { z } from "zod"

import type { Clock } from "./clock.ts"
import { parseBackupManifest, type BackupManifest } from "./formats.ts"

export const DEFAULT_LOCAL_RETENTION_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000
const PRE_MIGRATION_STATE_FILE = "pre-migration-state.json"
const MANIFEST_FILE = "backup-manifest.json"

export const preMigrationStateSchema = z.strictObject({
  deployValidated: z.boolean(),
  observationClosed: z.boolean(),
})
export type PreMigrationState = z.infer<typeof preMigrationStateSchema>

export type RetentionAlertCode =
  | "local-backup-invalid"
  | "local-backup-prune-failed"
  | "pre-migration-backup-protected"

export type RetentionAlert = {
  code: RetentionAlertCode
  backupId: string
}

const ensurePrivateDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
}

const readPrivateFile = (path: string): Buffer => {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("backup file is not a regular file")
  if ((stat.mode & 0o077) !== 0) throw new Error("backup file permissions are too broad")
  return readFileSync(path)
}

const readState = (directory: string): PreMigrationState => {
  const path = join(directory, PRE_MIGRATION_STATE_FILE)
  if (!existsSync(path)) return { deployValidated: false, observationClosed: false }
  return preMigrationStateSchema.parse(JSON.parse(readPrivateFile(path).toString("utf8")))
}

const writePrivateFile = (path: string, data: string | Uint8Array): void => {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`
  writeFileSync(temp, data, { mode: 0o600, flag: "wx" })
  chmodSync(temp, 0o600)
  renameSync(temp, path)
}

// Verifies the local set from the signed clear manifest: signature, file hashes/sizes and the
// absence of clear copies or extra files. It needs only the Ed25519 public key.
export const verifyLocalBackup = async ({
  directory,
  signingPublicKey,
}: {
  directory: string
  signingPublicKey: string
}): Promise<BackupManifest> => {
  const directoryStat = lstatSync(directory)
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error("local backup is not a directory")
  }
  if ((directoryStat.mode & 0o077) !== 0) throw new Error("local backup directory is not private")
  const manifestPath = join(directory, MANIFEST_FILE)
  const manifestStat = lstatSync(manifestPath)
  if (!manifestStat.isFile() || (manifestStat.mode & 0o077) !== 0) {
    throw new Error("backup manifest is not a private regular file")
  }
  const raw = JSON.parse(readFileSync(manifestPath, "utf8"))
  const manifest = parseBackupManifest(raw, signingPublicKey)
  const required = [MANIFEST_FILE, manifest.files.dump.name, manifest.files.baseline.name]
  const allowed = new Set([
    ...required,
    ...(manifest.kind === "pre-migration" ? [PRE_MIGRATION_STATE_FILE] : []),
  ])
  const entries = readdirSync(directory).sort()
  if (
    entries.some((entry) => !allowed.has(entry)) ||
    required.some((entry) => !entries.includes(entry))
  ) {
    throw new Error("local backup directory has unexpected files")
  }
  for (const file of [manifest.files.dump, manifest.files.baseline]) {
    const bytes = readPrivateFile(join(directory, file.name))
    if (bytes.byteLength.toString() !== file.size) throw new Error("backup file size mismatch")
    let digest: string
    try {
      digest = createHash("sha256").update(bytes).digest("hex")
    } catch {
      throw new Error("backup file hash unavailable")
    }
    if (digest !== file.sha256) throw new Error("backup file hash mismatch")
    if (!bytes.toString("utf8", 0, 19).startsWith("age-encryption.org/")) {
      throw new Error("backup file is not an age ciphertext")
    }
  }
  if (manifest.kind === "pre-migration") readState(directory)
  return manifest
}

const requirePreMigrationDirectory = (directory: string): void => {
  const raw = JSON.parse(readFileSync(join(directory, MANIFEST_FILE), "utf8")) as {
    kind?: unknown
  }
  if (raw.kind !== "pre-migration") throw new Error("only a pre-migration backup has this state")
}

export const markDeployValidated = (directory: string): PreMigrationState => {
  requirePreMigrationDirectory(directory)
  const state = { ...readState(directory), deployValidated: true }
  writePrivateFile(join(directory, PRE_MIGRATION_STATE_FILE), JSON.stringify(state))
  return state
}

export const markObservationClosed = (directory: string): PreMigrationState => {
  requirePreMigrationDirectory(directory)
  const state = { ...readState(directory), observationClosed: true }
  writePrivateFile(join(directory, PRE_MIGRATION_STATE_FILE), JSON.stringify(state))
  return state
}

export type PruneLocalBackupsOptions = {
  directory: string
  clock: Clock
  signingPublicKey: string
  retentionDays?: number
  alert?: (alert: RetentionAlert) => void
}

export type PruneLocalBackupsResult = {
  removed: string[]
  kept: string[]
}

const defaultAlert = (alert: RetentionAlert): void => {
  process.stderr.write(`local-backup-retention: ${alert.code} ${alert.backupId}\n`)
}

export const pruneLocalBackups = async (
  options: PruneLocalBackupsOptions
): Promise<PruneLocalBackupsResult> => {
  const retentionDays = options.retentionDays ?? DEFAULT_LOCAL_RETENTION_DAYS
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    throw new Error("local backup retention days must be positive")
  }
  const alert = options.alert ?? defaultAlert
  const now = await options.clock.now()
  const retentionMs = retentionDays * DAY_MS
  ensurePrivateDirectory(options.directory)
  const removed: string[] = []
  const kept: string[] = []

  const entries = readdirSync(options.directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      alert({ code: "local-backup-invalid", backupId: entry.name })
      kept.push(entry.name)
      continue
    }
    const directory = join(options.directory, entry.name)
    let manifest: BackupManifest
    try {
      manifest = await verifyLocalBackup({
        directory,
        signingPublicKey: options.signingPublicKey,
      })
      if (manifest.id !== basename(directory)) {
        throw new Error("backup directory does not match manifest id")
      }
    } catch {
      alert({ code: "local-backup-invalid", backupId: entry.name })
      kept.push(entry.name)
      continue
    }
    const snapshotAt = Date.parse(manifest.snapshotAt)
    const expired = now.getTime() - snapshotAt >= retentionMs
    let remove = expired
    if (manifest.kind === "pre-migration") {
      const state = readState(directory)
      if (state.deployValidated && state.observationClosed) {
        // Both conditions are met, so the pre-migration backup may leave even before the deadline.
        remove = true
      } else {
        remove = false
        if (expired) alert({ code: "pre-migration-backup-protected", backupId: entry.name })
      }
    }
    if (!remove) {
      kept.push(entry.name)
      continue
    }
    try {
      rmSync(directory, { recursive: true, force: true })
      removed.push(entry.name)
    } catch {
      alert({ code: "local-backup-prune-failed", backupId: entry.name })
      kept.push(entry.name)
    }
  }
  return { removed, kept }
}
