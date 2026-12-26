import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"

import { toUtcTimestamp, type Clock } from "./clock.ts"
import { canonicalJson, ed25519PublicKeyFromPrivate, encryptAge, signJson } from "./crypto.ts"
import { fsDurability, type Durability } from "./durability.ts"
import { exportErasureBatch } from "./erasure-export.ts"
import { verifyStoredErasureBatch, type ErasureDestination } from "./erasure-destination.ts"
import {
  decimalSchema,
  parseBackupManifest,
  parseBaseline,
  sha256Schema,
  type BackupManifest,
  type Baseline,
} from "./formats.ts"
import { verifyLocalBackup } from "./local-retention.ts"
import { acquireOperationLock } from "./lock.ts"
import { runPgDump, verifyDump } from "./pg-tools.ts"
import { openSnapshot } from "./snapshot.ts"
import { withTempDirectory } from "./temp.ts"
import { traceStage } from "./trace.ts"

const DUMP_FILE = "database.dump.age"
const BASELINE_FILE = "baseline.json.age"
const MANIFEST_FILE = "backup-manifest.json"
const TEMP_PREFIX = "portfolio-backup-"

export type CreateLocalBackupOptions = {
  connectionString: string
  directory: string
  kind: "manual" | "pre-migration"
  configVersion: number
  configSha256: string
  configSize: string
  ageRecipient: string
  signingPrivateKey: string
  keyRef: string
  clock: Clock
  tempRoot?: string
  pgDumpBinary?: string
  pgRestoreBinary?: string
  erasureDestination: ErasureDestination
  remoteErasureDestination?: ErasureDestination
  durability?: Durability
  connectTimeoutMs?: number
  signal?: AbortSignal
}

export type LocalBackupResult = {
  backupDirectory: string
  manifest: BackupManifest
}

const ensurePrivateDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
}

const writePrivateFile = (
  path: string,
  data: string | Uint8Array,
  durability: Durability
): void => {
  writeFileSync(path, data, { mode: 0o600, flag: "wx" })
  chmodSync(path, 0o600)
  durability.syncFile(path)
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex")

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw new Error("local backup aborted")
}

const backupId = (snapshotAt: Date): string => {
  const compact = snapshotAt
    .toISOString()
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replace(/\.\d{3}Z$/, "Z")
  return `${compact}-${randomBytes(6).toString("hex")}`
}

// Builds one local backup set (Spec 004, 8.1): snapshot and baseline from PostgreSQL, mandatory
// erasure export in a new transaction, then encrypted dump/baseline and a signed clear manifest.
// Nothing becomes visible in `directory` until every step and the local verification passed.
export const createLocalBackup = async (
  options: CreateLocalBackupOptions
): Promise<LocalBackupResult> => {
  throwIfAborted(options.signal)
  if (
    !options.erasureDestination ||
    typeof options.erasureDestination.write !== "function" ||
    typeof options.erasureDestination.read !== "function"
  ) {
    throw new Error("a durable erasure destination is required")
  }
  if (
    options.remoteErasureDestination !== undefined &&
    (typeof options.remoteErasureDestination.write !== "function" ||
      typeof options.remoteErasureDestination.read !== "function")
  ) {
    throw new Error("a durable erasure destination is required")
  }
  if (!Number.isInteger(options.configVersion) || options.configVersion <= 0) {
    throw new Error("config version must be a positive integer")
  }
  sha256Schema.parse(options.configSha256)
  decimalSchema.parse(options.configSize)
  ensurePrivateDirectory(options.directory)
  const durability = options.durability ?? fsDurability
  durability.syncDirectory(dirname(options.directory))
  const tempRoot = options.tempRoot ?? join(options.directory, ".tmp")
  const signingPublicKey = ed25519PublicKeyFromPrivate(options.signingPrivateKey)
  const lock = await acquireOperationLock(options.directory)

  try {
    return await withTempDirectory(
      { root: tempRoot, prefix: TEMP_PREFIX },
      async (tempDirectory) => {
        const snapshot = await openSnapshot({
          connectionString: options.connectionString,
          clock: options.clock,
          connectTimeoutMs: options.connectTimeoutMs,
        })
        try {
          // Mandatory export in a fresh transaction immediately after the snapshot was fixed. It must
          // reach a durable destination and be read back and verified before the manifest exists.
          const erasureBatch = await exportErasureBatch({
            connectionString: options.connectionString,
            clock: options.clock,
            ageRecipient: options.ageRecipient,
            signingPrivateKey: options.signingPrivateKey,
            keyRef: options.keyRef,
            snapshotAt: snapshot.snapshotAt,
            connectTimeoutMs: options.connectTimeoutMs,
          })
          throwIfAborted(options.signal)
          const stored = await options.erasureDestination.write(erasureBatch)
          const persistedEnvelope = await verifyStoredErasureBatch({
            destination: options.erasureDestination,
            key: stored.key,
            signingPublicKey,
          })
          if (canonicalJson(persistedEnvelope) !== canonicalJson(erasureBatch.envelope)) {
            throw new Error("persisted erasure batch differs from the exported one")
          }
          throwIfAborted(options.signal)
          if (options.remoteErasureDestination) {
            const remoteStored = await options.remoteErasureDestination.write(erasureBatch)
            const remoteEnvelope = await verifyStoredErasureBatch({
              destination: options.remoteErasureDestination,
              key: remoteStored.key,
              signingPublicKey,
            })
            if (canonicalJson(remoteEnvelope) !== canonicalJson(erasureBatch.envelope)) {
              throw new Error("persisted erasure batch differs from the exported one")
            }
            throwIfAborted(options.signal)
          }

          // (1) Clear dump verified, baseline draft produced.
          const clearDumpPath = join(tempDirectory, "database.dump")
          await traceStage("pg_dump", () =>
            runPgDump({
              connectionString: options.connectionString,
              snapshotId: snapshot.snapshotId,
              outputPath: clearDumpPath,
              binary: options.pgDumpBinary,
              signal: options.signal,
            })
          )
          throwIfAborted(options.signal)
          await traceStage("pg_restore --list", () =>
            verifyDump({
              path: clearDumpPath,
              binary: options.pgRestoreBinary,
              signal: options.signal,
            })
          )
          throwIfAborted(options.signal)
          const baselineDraft = {
            snapshotAt: toUtcTimestamp(snapshot.snapshotAt),
            erasureSequence: snapshot.erasureSequence,
            migrationsHash: snapshot.migrationsHash,
            counts: snapshot.counts,
          }
          await snapshot.commit()

          // (2) Encrypt the clear dump with age (X25519 + ChaCha20-Poly1305), hash the ciphertext and
          // delete the clear copy.
          const clearDump = readFileSync(clearDumpPath)
          const dumpCiphertext = await encryptAge(new Uint8Array(clearDump), options.ageRecipient)
          throwIfAborted(options.signal)
          const dumpEncryptedAt = toUtcTimestamp(await options.clock.now())
          writePrivateFile(join(tempDirectory, DUMP_FILE), dumpCiphertext, durability)
          rmSync(clearDumpPath, { force: true })
          const dumpCiphertextHash = sha256(dumpCiphertext)

          // (3) Consolidate the complete clear baseline with the ciphertext dump hash and verify it.
          const baseline: Baseline = parseBaseline({
            version: 1,
            ...baselineDraft,
            dump: {
              sha256: dumpCiphertextHash,
              size: String(dumpCiphertext.byteLength),
            },
          })
          const clearBaselinePath = join(tempDirectory, "baseline.json")
          writePrivateFile(clearBaselinePath, JSON.stringify(baseline), durability)
          const verifiedBaseline = parseBaseline(
            JSON.parse(readFileSync(clearBaselinePath, "utf8"))
          )

          // (4) Encrypt the baseline with the same scheme, hash it and delete the clear copy.
          const baselineCiphertext = await encryptAge(
            new TextEncoder().encode(JSON.stringify(verifiedBaseline)),
            options.ageRecipient
          )
          throwIfAborted(options.signal)
          const baselineEncryptedAt = toUtcTimestamp(await options.clock.now())
          writePrivateFile(join(tempDirectory, BASELINE_FILE), baselineCiphertext, durability)
          rmSync(clearBaselinePath, { force: true })

          // (5) Clear manifest signed with the host Ed25519 key.
          const id = backupId(snapshot.snapshotAt)
          const signedManifest = signJson(
            {
              version: 1 as const,
              id,
              kind: options.kind,
              snapshotAt: toUtcTimestamp(snapshot.snapshotAt),
              erasureSequence: snapshot.erasureSequence,
              configVersion: options.configVersion,
              configSha256: options.configSha256,
              configSize: options.configSize,
              keyRef: options.keyRef,
              files: {
                dump: {
                  name: DUMP_FILE,
                  sha256: dumpCiphertextHash,
                  size: String(dumpCiphertext.byteLength),
                  encryptedAt: dumpEncryptedAt,
                },
                baseline: {
                  name: BASELINE_FILE,
                  sha256: sha256(baselineCiphertext),
                  size: String(baselineCiphertext.byteLength),
                  encryptedAt: baselineEncryptedAt,
                },
              },
            },
            options.signingPrivateKey
          )
          const manifest = parseBackupManifest(signedManifest, signingPublicKey)
          writePrivateFile(join(tempDirectory, MANIFEST_FILE), JSON.stringify(manifest), durability)

          // (6) Verify local hashes and signature before exposing the set.
          throwIfAborted(options.signal)
          const verified = await verifyLocalBackup({
            directory: tempDirectory,
            signingPublicKeys: { [options.keyRef]: signingPublicKey },
          })

          // (7) Expose the complete set atomically under its own directory after flushing files and
          // the staging directory, then flush the parent directory entry.
          throwIfAborted(options.signal)
          durability.syncDirectory(tempDirectory)
          const finalDirectory = join(options.directory, manifest.id)
          if (existsSync(finalDirectory)) throw new Error("backup directory already exists")
          renameSync(tempDirectory, finalDirectory)
          try {
            durability.syncDirectory(options.directory)
          } catch (error) {
            rmSync(finalDirectory, { recursive: true, force: true })
            throw error
          }
          return { backupDirectory: finalDirectory, manifest: verified }
        } catch (error) {
          await snapshot.rollback().catch(() => undefined)
          throw error
        }
      }
    )
  } finally {
    lock.release()
  }
}
