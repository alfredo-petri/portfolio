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
import { basename, dirname, join } from "node:path"

import { z } from "zod"

import type { Clock } from "./clock.ts"
import {
  backupManifestSchema,
  erasureEnvelopeSchema,
  parseBackupManifest,
  parseErasureEnvelope,
  type BackupManifest,
} from "./formats.ts"
import { acquireOperationLock } from "./lock.ts"
import { resolveSigningPublicKey, type SigningPublicKeys } from "./signing-keys.ts"

export type { SigningPublicKeys } from "./signing-keys.ts"

export const DEFAULT_LOCAL_RETENTION_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000
const PRE_MIGRATION_STATE_FILE = "pre-migration-state.json"
const STATE_TEMP_FILE = /^pre-migration-state\.json\.[0-9a-f]+\.tmp$/
const MANIFEST_FILE = "backup-manifest.json"

export const preMigrationStateSchema = z.strictObject({
  deployValidated: z.boolean(),
  observationClosed: z.boolean(),
})
export type PreMigrationState = z.infer<typeof preMigrationStateSchema>

export type RetentionAlertCode =
  | "local-backup-invalid"
  | "local-backup-prune-failed"
  | "local-backup-residue-removed"
  | "local-erasure-batch-invalid"
  | "local-erasure-batch-prune-failed"
  | "local-erasure-residue-removed"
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

const keyForManifest = (raw: unknown, signingPublicKeys: SigningPublicKeys): string => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("backup manifest is not an object")
  }
  const parsed = backupManifestSchema.parse(raw)
  const issuedAt = Math.max(
    Date.parse(parsed.snapshotAt),
    Date.parse(parsed.files.dump.encryptedAt),
    Date.parse(parsed.files.baseline.encryptedAt)
  )
  return resolveSigningPublicKey({
    signingPublicKeys,
    keyRef: parsed.keyRef,
    issuedAt,
    purpose: "manifest",
  })
}

const cleanupStateTemps = (directory: string): void => {
  for (const entry of readdirSync(directory)) {
    if (STATE_TEMP_FILE.test(entry)) rmSync(join(directory, entry), { force: true })
  }
}

// The state is replaced atomically through a temporary file in the parent .tmp directory, so an
// interruption before the rename never leaves a hidden file inside the backup set.
const writeStateFile = (directory: string, data: string): void => {
  const tempRoot = join(dirname(directory), ".tmp")
  mkdirSync(tempRoot, { recursive: true, mode: 0o700 })
  chmodSync(tempRoot, 0o700)
  const temp = join(tempRoot, `state-${randomBytes(8).toString("hex")}.tmp`)
  writeFileSync(temp, data, { mode: 0o600, flag: "wx" })
  chmodSync(temp, 0o600)
  try {
    renameSync(temp, join(directory, PRE_MIGRATION_STATE_FILE))
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

// Verifies the local set from the signed clear manifest: signature, file hashes/sizes and the
// absence of clear copies or extra files. It needs only the Ed25519 public key.
export const verifyLocalBackup = async ({
  directory,
  signingPublicKeys,
}: {
  directory: string
  signingPublicKeys: SigningPublicKeys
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
  const manifest = parseBackupManifest(raw, keyForManifest(raw, signingPublicKeys))
  const required = [MANIFEST_FILE, manifest.files.dump.name, manifest.files.baseline.name]
  const allowed = new Set([
    ...required,
    ...(manifest.kind === "pre-migration" ? [PRE_MIGRATION_STATE_FILE] : []),
  ])
  const entries = readdirSync(directory).sort()
  const ignorableStateTemps =
    manifest.kind === "pre-migration" ? (entry: string) => STATE_TEMP_FILE.test(entry) : () => false
  if (
    entries.some((entry) => !allowed.has(entry) && !ignorableStateTemps(entry)) ||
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
  cleanupStateTemps(directory)
  const state = { ...readState(directory), deployValidated: true }
  writeStateFile(directory, JSON.stringify(state))
  return state
}

export const markObservationClosed = (directory: string): PreMigrationState => {
  requirePreMigrationDirectory(directory)
  cleanupStateTemps(directory)
  const state = { ...readState(directory), observationClosed: true }
  writeStateFile(directory, JSON.stringify(state))
  return state
}

export type PruneLocalBackupsOptions = {
  directory: string
  erasureDirectory?: string
  clock: Clock
  signingPublicKeys: SigningPublicKeys
  retentionDays?: number
  alert?: (alert: RetentionAlert) => void
  removeBackup?: (directory: string) => void
  removeTrash?: (trash: string) => void
}

export type PruneLocalBackupsResult = {
  removed: string[]
  kept: string[]
  residues: number
  erasureBatchesRemoved: string[]
  erasureBatchesKept: string[]
  alerts: RetentionAlert[]
}

const defaultAlert = (alert: RetentionAlert): void => {
  process.stderr.write(`local-backup-retention: ${alert.code} ${alert.backupId}\n`)
}

export const retentionFailed = (alerts: readonly RetentionAlert[]): boolean =>
  alerts.some(
    (alert) =>
      alert.code === "local-backup-prune-failed" ||
      alert.code === "local-backup-invalid" ||
      alert.code === "local-erasure-batch-prune-failed" ||
      alert.code === "local-erasure-batch-invalid"
  )

const BATCH_KEY_PATTERN = /^[A-Za-z0-9._-]{1,160}$/
const BATCH_FILES = ["ciphertext.age", "envelope.json"]

const verifyLocalErasureBatch = async ({
  directory,
  key,
  signingPublicKeys,
}: {
  directory: string
  key: string
  signingPublicKeys: SigningPublicKeys
}): Promise<{ coverageAt: string }> => {
  if (!BATCH_KEY_PATTERN.test(key) || key.includes("..")) {
    throw new Error("local erasure batch key is invalid")
  }
  const batchDirectory = join(directory, key)
  const directoryStat = lstatSync(batchDirectory)
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error("local erasure batch is not a directory")
  }
  if ((directoryStat.mode & 0o077) !== 0) {
    throw new Error("local erasure batch directory is not private")
  }
  if (readdirSync(batchDirectory).sort().join(",") !== BATCH_FILES.join(",")) {
    throw new Error("local erasure batch has unexpected files")
  }
  const rawEnvelope = JSON.parse(
    readPrivateFile(join(batchDirectory, "envelope.json")).toString("utf8")
  )
  const parsedEnvelope = erasureEnvelopeSchema.parse(rawEnvelope)
  const publicKey = resolveSigningPublicKey({
    signingPublicKeys,
    keyRef: parsedEnvelope.keyRef,
    issuedAt: Date.parse(parsedEnvelope.coverageAt),
    purpose: "erasure envelope",
  })
  const ciphertext = new Uint8Array(readPrivateFile(join(batchDirectory, "ciphertext.age")))
  parseErasureEnvelope(rawEnvelope, publicKey, ciphertext)
  return { coverageAt: parsedEnvelope.coverageAt }
}

const pruneLocalErasureBatches = async ({
  directory,
  clock,
  signingPublicKeys,
  retentionMs,
  alert,
}: {
  directory: string
  clock: Clock
  signingPublicKeys: SigningPublicKeys
  retentionMs: number
  alert: (event: RetentionAlert) => void
}): Promise<{ removed: string[]; kept: string[] }> => {
  const removed: string[] = []
  const kept: string[] = []
  ensurePrivateDirectory(directory)
  const tempRoot = join(directory, ".tmp")
  if (existsSync(tempRoot)) {
    const tempStat = lstatSync(tempRoot)
    if (!tempStat.isDirectory() || tempStat.isSymbolicLink()) {
      alert({ code: "local-erasure-batch-invalid", backupId: ".tmp" })
    } else {
      for (const entry of readdirSync(tempRoot)) {
        try {
          rmSync(join(tempRoot, entry), { recursive: true, force: true })
          alert({ code: "local-erasure-residue-removed", backupId: entry })
        } catch {
          alert({ code: "local-erasure-batch-prune-failed", backupId: entry })
        }
      }
    }
  }
  const now = await clock.now()
  const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      alert({ code: "local-erasure-batch-invalid", backupId: entry.name })
      kept.push(entry.name)
      continue
    }
    const batchDirectory = join(directory, entry.name)
    let coverageAt: string
    try {
      coverageAt = (
        await verifyLocalErasureBatch({
          directory,
          key: entry.name,
          signingPublicKeys,
        })
      ).coverageAt
    } catch {
      alert({ code: "local-erasure-batch-invalid", backupId: entry.name })
      kept.push(entry.name)
      continue
    }
    const expired = now.getTime() - Date.parse(coverageAt) >= retentionMs
    if (!expired) {
      kept.push(entry.name)
      continue
    }
    try {
      ensurePrivateDirectory(tempRoot)
      const trash = join(tempRoot, `removing-${entry.name}-${randomBytes(6).toString("hex")}`)
      renameSync(batchDirectory, trash)
      try {
        rmSync(trash, { recursive: true, force: true })
        removed.push(entry.name)
      } catch {
        alert({ code: "local-erasure-batch-prune-failed", backupId: entry.name })
        removed.push(entry.name)
      }
    } catch {
      alert({ code: "local-erasure-batch-prune-failed", backupId: entry.name })
      kept.push(entry.name)
    }
  }
  return { removed, kept }
}

export const pruneLocalBackups = async (
  options: PruneLocalBackupsOptions
): Promise<PruneLocalBackupsResult> => {
  const retentionDays = options.retentionDays ?? DEFAULT_LOCAL_RETENTION_DAYS
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    throw new Error("local backup retention days must be positive")
  }
  const collectedAlerts: RetentionAlert[] = []
  const report = options.alert ?? defaultAlert
  const alert = (event: RetentionAlert): void => {
    collectedAlerts.push(event)
    report(event)
  }
  const now = await options.clock.now()
  const retentionMs = retentionDays * DAY_MS
  ensurePrivateDirectory(options.directory)
  const lock = await acquireOperationLock(options.directory)
  const removed: string[] = []
  const kept: string[] = []
  let residues = 0
  let erasureRemoved: string[] = []
  let erasureKept: string[] = []
  try {
    const tempRoot = join(options.directory, ".tmp")
    if (existsSync(tempRoot)) {
      const tempStat = lstatSync(tempRoot)
      if (!tempStat.isDirectory() || tempStat.isSymbolicLink()) {
        alert({ code: "local-backup-invalid", backupId: ".tmp" })
      } else {
        for (const entry of readdirSync(tempRoot)) {
          try {
            rmSync(join(tempRoot, entry), { recursive: true, force: true })
            residues += 1
            alert({ code: "local-backup-residue-removed", backupId: entry })
          } catch {
            alert({ code: "local-backup-prune-failed", backupId: entry })
          }
        }
      }
    }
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
          signingPublicKeys: options.signingPublicKeys,
        })
        if (manifest.id !== basename(directory)) {
          throw new Error("backup directory does not match manifest id")
        }
      } catch {
        alert({ code: "local-backup-invalid", backupId: entry.name })
        kept.push(entry.name)
        continue
      }
      if (manifest.kind === "pre-migration") cleanupStateTemps(directory)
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
        if (options.removeBackup) {
          options.removeBackup(directory)
          removed.push(entry.name)
        } else {
          const trashRoot = join(options.directory, ".tmp")
          ensurePrivateDirectory(trashRoot)
          const trash = join(
            trashRoot,
            `removing-${basename(directory)}-${randomBytes(6).toString("hex")}`
          )
          renameSync(directory, trash)
          try {
            if (options.removeTrash) options.removeTrash(trash)
            else rmSync(trash, { recursive: true, force: true })
            removed.push(entry.name)
          } catch {
            // Never put a partial set back into the final directory: the remainder stays in
            // .tmp and the next retention cycle removes it as a residue.
            alert({ code: "local-backup-prune-failed", backupId: entry.name })
            removed.push(entry.name)
          }
        }
      } catch {
        alert({ code: "local-backup-prune-failed", backupId: entry.name })
        kept.push(entry.name)
      }
    }
    if (options.erasureDirectory) {
      const erasure = await pruneLocalErasureBatches({
        directory: options.erasureDirectory,
        clock: options.clock,
        signingPublicKeys: options.signingPublicKeys,
        retentionMs,
        alert,
      })
      erasureRemoved = erasure.removed
      erasureKept = erasure.kept
    }
  } finally {
    lock.release()
  }
  return {
    removed,
    kept,
    residues,
    erasureBatchesRemoved: erasureRemoved,
    erasureBatchesKept: erasureKept,
    alerts: collectedAlerts,
  }
}
