import { createHash, randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

import { canonicalJson, ed25519PublicKeyFromPrivate, encryptAge, signJson } from "./crypto.ts"
import { fsDurability, type Durability } from "./durability.ts"
import { verifyStoredErasureBatch, type ErasureDestination } from "./erasure-destination.ts"
import { exportErasureBatch } from "./erasure-export.ts"
import {
  decimalSchema,
  parseBackupManifest,
  parseBaseline,
  sha256Schema,
  type BackupManifest,
} from "./formats.ts"
import { acquireOperationLock } from "./lock.ts"
import { runPgDump, verifyDump } from "./pg-tools.ts"
import {
  isObjectConflictError,
  isObjectNotFoundError,
  isTransientObjectStorageError,
  retryTransient,
  StorageUnavailableError,
  type S3ObjectStorage,
} from "./s3.ts"
import { resolveSigningPublicKey, type SigningPublicKeys } from "./signing-keys.ts"
import { openSnapshot } from "./snapshot.ts"
import { scanResiduals, withTempDirectory } from "./temp.ts"
import { traceStage } from "./trace.ts"
import { toUtcTimestamp, type Clock } from "./clock.ts"

const TEMP_PREFIX = "portfolio-remote-backup-"
const DUMP_FILE = "database.dump.age"
const BASELINE_FILE = "baseline.json.age"
const DAILY_KEY_PATTERN = /^daily\/([0-9]{4}-[0-9]{2}-[0-9]{2})\/backup-manifest\.json$/

export type ExternalBackupAlertCode =
  | "remote-backup-existing-invalid"
  | "remote-backup-copy-invalid"
  | "remote-backup-copy-failed"

export type ExternalBackupAlert = { code: ExternalBackupAlertCode }

export type ExternalBackupOptions = {
  storage: S3ObjectStorage
  connectionString: string
  clock: Clock
  ageRecipient: string
  signingPrivateKey: string
  keyRef: string
  signingPublicKeys?: SigningPublicKeys
  configVersion: number
  configSha256: string
  configSize: string
  erasureDestination: ErasureDestination
  tempRoot: string
  lockDirectory?: string
  pgDumpBinary?: string
  pgRestoreBinary?: string
  durability?: Durability
  connectTimeoutMs?: number
  signal?: AbortSignal
  alert?: (alert: ExternalBackupAlert) => void
}

export type ExternalBackupCopy = {
  kind: "weekly" | "monthly"
  period: string
  manifestKey: string
  manifest: BackupManifest
  status: "created" | "existing"
}

export type ExternalBackupResult = {
  status: "created" | "existing"
  date: string
  manifestKey: string
  manifest: BackupManifest
  weekly: ExternalBackupCopy | null
  monthly: ExternalBackupCopy | null
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex")

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw new Error("external backup aborted")
}

const storageUnavailable = (error: unknown): boolean =>
  error instanceof StorageUnavailableError || isTransientObjectStorageError(error)

const utcDay = (date: Date): string => date.toISOString().slice(0, 10)

const parseUtcDay = (day: string): Date => new Date(`${day}T00:00:00.000Z`)

const backupId = (snapshotAt: Date): string => {
  const compact = snapshotAt
    .toISOString()
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replace(/\.\d{3}Z$/, "Z")
  return `${compact}-${randomBytes(6).toString("hex")}`
}

const isoWeekKey = (day: string): string => {
  const date = parseUtcDay(day)
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const dayNumber = target.getUTCDay() || 7
  target.setUTCDate(target.getUTCDate() + 4 - dayNumber)
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((target.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, "0")}`
}

const monthlyKey = (day: string): string => day.slice(0, 7)

const previousWeekReference = (day: string): string => {
  const date = parseUtcDay(day)
  date.setUTCDate(date.getUTCDate() - 7)
  return utcDay(date)
}

const previousMonthKey = (day: string): string => {
  const date = parseUtcDay(day)
  const first = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1))
  first.setUTCDate(0)
  return utcDay(first).slice(0, 7)
}

const isSunday = (day: string): boolean => parseUtcDay(day).getUTCDay() === 0

const isLastDayOfMonth = (day: string): boolean => {
  const date = parseUtcDay(day)
  const next = new Date(date.getTime())
  next.setUTCDate(next.getUTCDate() + 1)
  return next.getUTCMonth() !== date.getUTCMonth()
}

const dayInIsoWeek = (day: string, week: string): boolean =>
  week.length === 8 && day >= startOfIsoWeek(week) && day <= endOfIsoWeek(week)

const startOfIsoWeek = (week: string): string => {
  const match = /^(\d{4})-W(\d{2})$/.exec(week)
  if (!match) throw new Error("ISO week key is invalid")
  const year = Number(match[1])
  const weekNumber = Number(match[2])
  // 4 January is always in ISO week 1.
  const fourthJanuary = new Date(Date.UTC(year, 0, 4))
  const weekday = fourthJanuary.getUTCDay() || 7
  const monday = new Date(fourthJanuary.getTime())
  monday.setUTCDate(4 - (weekday - 1) + (weekNumber - 1) * 7)
  return utcDay(monday)
}

const endOfIsoWeek = (week: string): string => {
  const date = parseUtcDay(startOfIsoWeek(week))
  date.setUTCDate(date.getUTCDate() + 6)
  return utcDay(date)
}

export const manifestPublicKey = (raw: unknown, signingPublicKeys: SigningPublicKeys): string => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("backup manifest is not an object")
  }
  const record = raw as {
    keyRef?: unknown
    snapshotAt?: unknown
    files?: { dump?: { encryptedAt?: unknown }; baseline?: { encryptedAt?: unknown } }
  }
  if (
    typeof record.keyRef !== "string" ||
    typeof record.snapshotAt !== "string" ||
    typeof record.files?.dump?.encryptedAt !== "string" ||
    typeof record.files?.baseline?.encryptedAt !== "string"
  ) {
    throw new Error("backup manifest is invalid")
  }
  const issuedAt = Math.max(
    Date.parse(record.snapshotAt),
    Date.parse(record.files.dump.encryptedAt),
    Date.parse(record.files.baseline.encryptedAt)
  )
  return resolveSigningPublicKey({
    signingPublicKeys,
    keyRef: record.keyRef,
    issuedAt,
    purpose: "manifest",
  })
}

// Reads and verifies only the signed remote manifest with public Ed25519 keys. It does not read
// the referenced objects and never decrypts anything.
export const readRemoteManifest = async ({
  storage,
  manifestKey,
  signingPublicKeys,
}: {
  storage: S3ObjectStorage
  manifestKey: string
  signingPublicKeys: SigningPublicKeys
}): Promise<BackupManifest> => {
  if (!/^(daily|weekly|monthly)\/[A-Za-z0-9._-]+\/backup-manifest\.json$/.test(manifestKey)) {
    throw new Error("remote backup manifest key is invalid")
  }
  let bytes: Uint8Array
  try {
    bytes = await storage.getObject(manifestKey)
  } catch (error) {
    if (isTransientObjectStorageError(error) || error instanceof StorageUnavailableError) {
      throw error
    }
    throw new Error("remote backup manifest is unreadable", { cause: error })
  }
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new Error("remote backup manifest is unreadable")
  }
  const publicKey = manifestPublicKey(raw, signingPublicKeys)
  const manifest = parseBackupManifest(raw, publicKey)
  if (
    !/^[A-Za-z0-9-]{1,128}$/.test(manifest.id) ||
    manifest.id.includes("..") ||
    manifest.kind !== "external"
  ) {
    throw new Error("remote backup manifest is invalid")
  }
  const [prefix, period] = manifestKey.split("/")
  const snapshotDate = new Date(manifest.snapshotAt)
  if (Number.isNaN(snapshotDate.getTime())) {
    throw new Error("remote backup manifest snapshot instant is invalid")
  }
  const day = utcDay(snapshotDate)
  const expectedPeriod =
    prefix === "daily" ? day : prefix === "weekly" ? isoWeekKey(day) : monthlyKey(day)
  if (period !== expectedPeriod) {
    throw new Error("remote backup manifest does not match its key period")
  }
  return manifest
}

export type RemoteBackupObject = {
  key: string
  role: "dump" | "baseline"
  sha256: string
  size: string
  encryptedAt: string
}

export const remoteBackupObjects = (
  manifestKey: string,
  manifest: BackupManifest
): RemoteBackupObject[] => {
  const baseDir = manifestKey.slice(0, manifestKey.lastIndexOf("/") + 1)
  return (["dump", "baseline"] as const).map((role) => {
    const { name, sha256, size, encryptedAt } = manifest.files[role]
    return { key: `${baseDir}${manifest.id}/${name}`, role, sha256, size, encryptedAt }
  })
}

export const verifyRemoteBackupObject = async ({
  storage,
  object,
}: {
  storage: S3ObjectStorage
  object: RemoteBackupObject
}): Promise<void> => {
  const bytes = await storage.getObject(object.key)
  if (String(bytes.byteLength) !== object.size || sha256(bytes) !== object.sha256) {
    throw new Error("remote backup object does not match the signed manifest")
  }
  if (!Buffer.from(bytes.subarray(0, 19)).toString("utf8").startsWith("age-encryption.org/")) {
    throw new Error("remote backup object is not an age ciphertext")
  }
}

// Metadata of a copy manifest with the creation time of each object. A compensated copy may reuse
// objects uploaded days before its manifest, and an object that expired can no longer tell its age.
export const objectCreatedMetadataName = (role: RemoteBackupObject["role"]): string =>
  `${role}-created-at`

const copyObjectsMetadata = async (
  storage: S3ObjectStorage,
  objects: readonly RemoteBackupObject[]
): Promise<Record<string, string>> => {
  const metadata: Record<string, string> = {}
  if (!storage.objectModifiedAt) return metadata
  // A copy without dates could later hide a loss inside the lock, so it is not published: the next
  // attempt of the day finds the objects already uploaded and only repeats this step.
  for (const { key, role } of objects) {
    const createdAt = await retryTransient(() => storage.objectModifiedAt!(key))
    metadata[objectCreatedMetadataName(role)] = createdAt.toISOString()
  }
  return metadata
}

// Verifies a remote set using only public Ed25519 keys: signature, object hashes/sizes and the age
// envelope header. It never decrypts anything (Spec 004, 8.1/T13).
export const verifyRemoteBackupSet = async ({
  storage,
  manifestKey,
  signingPublicKeys,
}: {
  storage: S3ObjectStorage
  manifestKey: string
  signingPublicKeys: SigningPublicKeys
}): Promise<BackupManifest> => {
  const manifest = await readRemoteManifest({ storage, manifestKey, signingPublicKeys })
  for (const object of remoteBackupObjects(manifestKey, manifest)) {
    await verifyRemoteBackupObject({ storage, object })
  }
  return manifest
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

const uploadBytes = async (
  storage: S3ObjectStorage,
  key: string,
  bytes: Uint8Array,
  expectedSha256?: string
): Promise<"created" | "existing"> => {
  try {
    await storage.putObject(key, bytes, { condition: true })
    return "created"
  } catch (error) {
    if (!isObjectConflictError(error)) throw error
    const existing = await storage.getObject(key)
    if (
      existing.byteLength !== bytes.byteLength ||
      (expectedSha256 !== undefined && sha256(existing) !== expectedSha256) ||
      (expectedSha256 === undefined &&
        Buffer.compare(Buffer.from(existing), Buffer.from(bytes)) !== 0)
    ) {
      throw new Error("existing remote object differs from the intended bytes")
    }
    return "existing"
  }
}

const publishCopy = async ({
  storage,
  kind,
  period,
  sourceManifest,
  sourceManifestBytes,
  sourceBaseDir,
  signingPublicKeys,
  alert,
}: {
  storage: S3ObjectStorage
  kind: "weekly" | "monthly"
  period: string
  sourceManifest: BackupManifest
  sourceManifestBytes: Uint8Array
  sourceBaseDir: string
  signingPublicKeys: SigningPublicKeys
  alert: (event: ExternalBackupAlert) => void
}): Promise<ExternalBackupCopy> => {
  const manifestKey = `${kind}/${period}/backup-manifest.json`
  const baseDir = `${kind}/${period}/`
  try {
    await storage.getObject(manifestKey)
    const existing = await verifyRemoteBackupSet({ storage, manifestKey, signingPublicKeys })
    return { kind, period, manifestKey, manifest: existing, status: "existing" }
  } catch (error) {
    if (!isObjectNotFoundError(error)) {
      if (storageUnavailable(error)) throw error
      alert({ code: "remote-backup-copy-invalid" })
      throw new Error("existing backup copy set is invalid")
    }
  }
  const dumpBytes = await storage.getObject(
    `${sourceBaseDir}${sourceManifest.id}/${sourceManifest.files.dump.name}`
  )
  const baselineBytes = await storage.getObject(
    `${sourceBaseDir}${sourceManifest.id}/${sourceManifest.files.baseline.name}`
  )
  try {
    await uploadBytes(
      storage,
      `${baseDir}${sourceManifest.id}/${sourceManifest.files.dump.name}`,
      dumpBytes,
      sourceManifest.files.dump.sha256
    )
    await uploadBytes(
      storage,
      `${baseDir}${sourceManifest.id}/${sourceManifest.files.baseline.name}`,
      baselineBytes,
      sourceManifest.files.baseline.sha256
    )
    try {
      await storage.putObject(manifestKey, sourceManifestBytes, {
        condition: true,
        metadata: await copyObjectsMetadata(
          storage,
          remoteBackupObjects(manifestKey, sourceManifest)
        ),
      })
    } catch (error) {
      if (!isObjectConflictError(error)) throw error
      const existing = await verifyRemoteBackupSet({ storage, manifestKey, signingPublicKeys })
      return { kind, period, manifestKey, manifest: existing, status: "existing" }
    }
  } catch (error) {
    if (isObjectConflictError(error)) {
      // A concurrent attempt won the fixed manifest key; verify its set instead of publishing another.
      try {
        const existing = await verifyRemoteBackupSet({ storage, manifestKey, signingPublicKeys })
        return { kind, period, manifestKey, manifest: existing, status: "existing" }
      } catch (verifyError) {
        if (storageUnavailable(verifyError)) throw verifyError
        alert({ code: "remote-backup-copy-invalid" })
        throw new Error("existing backup copy set is invalid")
      }
    }
    alert({ code: "remote-backup-copy-failed" })
    throw error
  }
  try {
    const manifest = await verifyRemoteBackupSet({ storage, manifestKey, signingPublicKeys })
    return { kind, period, manifestKey, manifest, status: "created" }
  } catch (verifyError) {
    if (storageUnavailable(verifyError)) throw verifyError
    alert({ code: "remote-backup-copy-invalid" })
    throw new Error("remote backup copy verification failed")
  }
}

const dailyCandidatesForPeriod = async ({
  storage,
  kind,
  period,
  today,
}: {
  storage: S3ObjectStorage
  kind: "weekly" | "monthly"
  period: string
  today: string
}): Promise<Array<{ date: string; manifestKey: string; baseDir: string }>> => {
  const keys = await storage.listKeys("daily/")
  return keys
    .map((key) => DAILY_KEY_PATTERN.exec(key))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ date: match[1]!, key: `daily/${match[1]}/backup-manifest.json` }))
    .filter(({ date }) => date <= today)
    .filter(({ date }) =>
      kind === "weekly" ? dayInIsoWeek(date, period) : monthlyKey(date) === period
    )
    .sort((left, right) => right.date.localeCompare(left.date))
    .map(({ date, key }) => ({
      date,
      manifestKey: key,
      baseDir: `daily/${date}/`,
    }))
}

const publishPendingCopies = async ({
  storage,
  today,
  signingPublicKeys,
  alert,
}: {
  storage: S3ObjectStorage
  today: string
  signingPublicKeys: SigningPublicKeys
  alert: (event: ExternalBackupAlert) => void
}): Promise<{ weekly: ExternalBackupCopy | null; monthly: ExternalBackupCopy | null }> => {
  const currentWeeklyPeriod = isSunday(today)
    ? isoWeekKey(today)
    : isoWeekKey(previousWeekReference(today))
  const weeklyPeriods = isSunday(today)
    ? [isoWeekKey(previousWeekReference(today)), currentWeeklyPeriod]
    : [currentWeeklyPeriod]
  const monthlyPeriod = isLastDayOfMonth(today) ? monthlyKey(today) : previousMonthKey(today)
  const result: { weekly: ExternalBackupCopy | null; monthly: ExternalBackupCopy | null } = {
    weekly: null,
    monthly: null,
  }
  const failures: unknown[] = []
  const tasks: Array<{ kind: "weekly" | "monthly"; period: string; primary: boolean }> = [
    ...weeklyPeriods.map((period) => ({
      kind: "weekly" as const,
      period,
      primary: period === currentWeeklyPeriod,
    })),
    { kind: "monthly", period: monthlyPeriod, primary: true },
  ]
  for (const { kind, period, primary } of tasks) {
    try {
      const manifestKey = `${kind}/${period}/backup-manifest.json`
      let exists = false
      try {
        await storage.getObject(manifestKey)
        exists = true
      } catch (error) {
        if (!isObjectNotFoundError(error)) throw error
      }
      if (exists) {
        try {
          const manifest = await verifyRemoteBackupSet({
            storage,
            manifestKey,
            signingPublicKeys,
          })
          if (primary) {
            result[kind] = { kind, period, manifestKey, manifest, status: "existing" }
          }
        } catch (error) {
          if (storageUnavailable(error)) throw error
          alert({ code: "remote-backup-copy-invalid" })
          throw new Error("existing backup copy set is invalid")
        }
        continue
      }
      const candidates = await dailyCandidatesForPeriod({
        storage,
        kind,
        period,
        today,
      })
      let selected: {
        sourceManifest: BackupManifest
        sourceManifestBytes: Uint8Array
        sourceBaseDir: string
      } | null = null
      for (const candidate of candidates) {
        let sourceManifest: BackupManifest
        let sourceManifestBytes: Uint8Array
        try {
          sourceManifest = await verifyRemoteBackupSet({
            storage,
            manifestKey: candidate.manifestKey,
            signingPublicKeys,
          })
          sourceManifestBytes = await storage.getObject(candidate.manifestKey)
        } catch (error) {
          if (storageUnavailable(error)) throw error
          alert({ code: "remote-backup-copy-invalid" })
          continue
        }
        selected = {
          sourceManifest,
          sourceManifestBytes,
          sourceBaseDir: candidate.baseDir,
        }
        break
      }
      if (!selected) {
        if (candidates.length > 0) {
          throw new Error("latest daily backup for copy is invalid")
        }
        continue
      }
      const copy = await publishCopy({
        storage,
        kind,
        period,
        sourceManifest: selected.sourceManifest,
        sourceManifestBytes: selected.sourceManifestBytes,
        sourceBaseDir: selected.sourceBaseDir,
        signingPublicKeys,
        alert,
      })
      if (primary) result[kind] = copy
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) throw failures[0]
  return result
}
const verifyExistingDaily = async ({
  storage,
  manifestKey,
  signingPublicKeys,
  alert,
}: {
  storage: S3ObjectStorage
  manifestKey: string
  signingPublicKeys: SigningPublicKeys
  alert: (event: ExternalBackupAlert) => void
}): Promise<BackupManifest | null> => {
  try {
    await storage.getObject(manifestKey)
  } catch (error) {
    if (isObjectNotFoundError(error)) return null
    throw error
  }
  try {
    return await verifyRemoteBackupSet({ storage, manifestKey, signingPublicKeys })
  } catch (error) {
    if (storageUnavailable(error)) throw error
    alert({ code: "remote-backup-existing-invalid" })
    throw new Error("existing backup set is invalid")
  }
}

// External daily backup with GFS copies (Spec 004, 8.1/T13/T14). A retry on the same UTC day
// verifies the fixed daily manifest and finishes without creating a second valid set; weekly and
// monthly copies are published under fixed keys and are self-contained in their own prefixes.
export const createExternalBackup = async (
  options: ExternalBackupOptions
): Promise<ExternalBackupResult> => {
  throwIfAborted(options.signal)
  if (
    !options.erasureDestination ||
    typeof options.erasureDestination.write !== "function" ||
    typeof options.erasureDestination.read !== "function"
  ) {
    throw new Error("a durable erasure destination is required")
  }
  if (!Number.isInteger(options.configVersion) || options.configVersion <= 0) {
    throw new Error("config version must be a positive integer")
  }
  sha256Schema.parse(options.configSha256)
  decimalSchema.parse(options.configSize)
  if (!options.tempRoot) throw new Error("temporary directory root is required")
  const alert =
    options.alert ??
    ((event: ExternalBackupAlert) => {
      process.stderr.write(`remote-backup: ${event.code}\n`)
    })
  const signingPublicKey = ed25519PublicKeyFromPrivate(options.signingPrivateKey)
  const durability = options.durability ?? fsDurability
  mkdirSync(options.tempRoot, { recursive: true, mode: 0o700 })
  chmodSync(options.tempRoot, 0o700)
  const lockDirectory =
    options.lockDirectory ??
    (basename(options.tempRoot) === ".tmp" ? dirname(options.tempRoot) : options.tempRoot)
  const lock = await acquireOperationLock(lockDirectory)
  try {
    const now = await options.clock.now()
    let signingPublicKeys: SigningPublicKeys
    if (options.signingPublicKeys === undefined) {
      signingPublicKeys = { [options.keyRef]: signingPublicKey }
    } else {
      if (!Object.hasOwn(options.signingPublicKeys, options.keyRef)) {
        throw new Error("manifest signing key is missing from the public key history")
      }
      signingPublicKeys = options.signingPublicKeys
      let resolvedKey: string
      try {
        resolvedKey = resolveSigningPublicKey({
          signingPublicKeys,
          keyRef: options.keyRef,
          issuedAt: now.getTime(),
          purpose: "manifest",
        })
      } catch {
        throw new Error("manifest signing key is invalid, expired or revoked")
      }
      if (resolvedKey !== signingPublicKey) {
        throw new Error("manifest signing key does not match the configured public key")
      }
    }
    const date = utcDay(now)
    const dayDir = `daily/${date}`
    const manifestKey = `${dayDir}/backup-manifest.json`
    const existing = await verifyExistingDaily({
      storage: options.storage,
      manifestKey,
      signingPublicKeys,
      alert,
    })
    if (existing) {
      throwIfAborted(options.signal)
      const copies = await publishPendingCopies({
        storage: options.storage,
        today: date,
        signingPublicKeys,
        alert,
      })
      return {
        status: "existing",
        date,
        manifestKey,
        manifest: existing,
        weekly: copies.weekly,
        monthly: copies.monthly,
      }
    }

    scanResiduals(options.tempRoot, TEMP_PREFIX)
    const created = await withTempDirectory(
      { root: options.tempRoot, prefix: TEMP_PREFIX },
      async (tempDirectory) => {
        const snapshot = await openSnapshot({
          connectionString: options.connectionString,
          clock: options.clock,
          connectTimeoutMs: options.connectTimeoutMs,
        })
        try {
          const snapshotDate = utcDay(snapshot.snapshotAt)
          const snapshotDayDir = `daily/${snapshotDate}`
          const snapshotManifestKey = `${snapshotDayDir}/backup-manifest.json`
          if (snapshotDate !== date) {
            const lateExisting = await verifyExistingDaily({
              storage: options.storage,
              manifestKey: snapshotManifestKey,
              signingPublicKeys,
              alert,
            })
            if (lateExisting) {
              await snapshot.rollback().catch(() => undefined)
              return {
                status: "existing" as const,
                manifest: lateExisting,
                date: snapshotDate,
                manifestKey: snapshotManifestKey,
              }
            }
          }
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

          const clearDump = readFileSync(clearDumpPath)
          const dumpCiphertext = await encryptAge(new Uint8Array(clearDump), options.ageRecipient)
          throwIfAborted(options.signal)
          const dumpEncryptedAt = toUtcTimestamp(await options.clock.now())
          rmSync(clearDumpPath, { force: true })
          const dumpCiphertextHash = sha256(dumpCiphertext)
          const baseline = parseBaseline({
            version: 1,
            ...baselineDraft,
            dump: {
              sha256: dumpCiphertextHash,
              size: String(dumpCiphertext.byteLength),
            },
          })
          const clearBaselinePath = join(tempDirectory, "baseline.json")
          writePrivateFile(clearBaselinePath, JSON.stringify(baseline), durability)
          const baselineBytes = new TextEncoder().encode(
            JSON.stringify(parseBaseline(JSON.parse(readFileSync(clearBaselinePath, "utf8"))))
          )
          const baselineCiphertext = await encryptAge(baselineBytes, options.ageRecipient)
          throwIfAborted(options.signal)
          const baselineEncryptedAt = toUtcTimestamp(await options.clock.now())
          rmSync(clearBaselinePath, { force: true })

          const id = backupId(snapshot.snapshotAt)
          const signedManifest = signJson(
            {
              version: 1 as const,
              id,
              kind: "external" as const,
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
          throwIfAborted(options.signal)
          const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest))

          await options.storage.putObject(
            `${snapshotDayDir}/${manifest.id}/${DUMP_FILE}`,
            dumpCiphertext,
            { condition: true }
          )
          await options.storage.putObject(
            `${snapshotDayDir}/${manifest.id}/${BASELINE_FILE}`,
            baselineCiphertext,
            { condition: true }
          )
          try {
            await options.storage.putObject(snapshotManifestKey, manifestBytes, {
              condition: true,
            })
          } catch (error) {
            if (!isObjectConflictError(error)) throw error
            const raced = await verifyExistingDaily({
              storage: options.storage,
              manifestKey: snapshotManifestKey,
              signingPublicKeys,
              alert,
            })
            if (!raced) throw error
            return {
              status: "existing" as const,
              manifest: raced,
              date: snapshotDate,
              manifestKey: snapshotManifestKey,
            }
          }
          const remote = await options.storage.getObject(snapshotManifestKey)
          if (Buffer.compare(Buffer.from(remote), Buffer.from(manifestBytes)) !== 0) {
            throw new Error("remote backup manifest differs from the signed manifest")
          }
          const storedManifest = await verifyRemoteBackupSet({
            storage: options.storage,
            manifestKey: snapshotManifestKey,
            signingPublicKeys,
          })
          if (canonicalJson(storedManifest) !== canonicalJson(manifest)) {
            throw new Error("remote backup manifest verification differs")
          }
          return {
            status: "created" as const,
            manifest: storedManifest,
            date: snapshotDate,
            manifestKey: snapshotManifestKey,
          }
        } catch (error) {
          await snapshot.rollback().catch(() => undefined)
          throw error
        }
      }
    )
    throwIfAborted(options.signal)
    const copies = await publishPendingCopies({
      storage: options.storage,
      today: created.date,
      signingPublicKeys,
      alert,
    })
    return {
      status: created.status,
      date: created.date,
      manifestKey: created.manifestKey,
      manifest: created.manifest,
      weekly: copies.weekly,
      monthly: copies.monthly,
    }
  } finally {
    lock.release()
  }
}
