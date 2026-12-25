import { toUtcTimestamp, type Clock } from "./clock.ts"
import { createS3ErasureDestination } from "./erasure-destination.ts"
import {
  objectCreatedMetadataName,
  readRemoteManifest,
  remoteBackupObjects,
  verifyRemoteBackupObject,
  type RemoteBackupObject,
} from "./external-backup.ts"
import { erasureEnvelopeSchema, parseErasureEnvelope, type BackupManifest } from "./formats.ts"
import {
  isObjectNotFoundError,
  isTransientObjectStorageError,
  StorageUnavailableError,
  type S3ObjectStorage,
} from "./s3.ts"
import { resolveSigningPublicKey, type SigningPublicKeys } from "./signing-keys.ts"

export type RemoteVerificationAlertCode =
  | "backup-set-invalid"
  | "backup-stale"
  | "erasure-batch-invalid"
  | "erasure-batch-missing"
  | "erasure-coverage-delayed"
  | "storage-unavailable"

export type RemoteVerificationAlert = {
  code: RemoteVerificationAlertCode
  subject: string
  actionBy: string
  coverageAt?: string
  snapshotAt?: string
}

export type RemoteVerificationLockDays = {
  daily: number
  weekly: number
  monthly: number
  erasures: number
}

export type VerifyRemoteStateOptions = {
  storage: S3ObjectStorage
  signingPublicKeys: SigningPublicKeys
  clock: Clock
  maxCoverageDelayMs: number
  maxBackupAgeMs: number
  actionDeadlineMs: number
  lockDays?: Partial<RemoteVerificationLockDays>
  concurrency?: number
  manifestConcurrency?: number
  retryAttempts?: number
  retryDelayMs?: number
  onAlert?: (alert: RemoteVerificationAlert) => void
}

export type VerifyRemoteStateResult = {
  manifestsVerified: number
  batchesVerified: number
  alerts: RemoteVerificationAlert[]
  // Manifests with a missing object whose own lock may or may not have ended: the copy records no
  // creation time for it. Not an alert, but never silent; absent when there is no doubt.
  unconfirmedExpirations?: string[]
}

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_LOCK_DAYS: RemoteVerificationLockDays = {
  daily: 7,
  weekly: 28,
  monthly: 92,
  erasures: 100,
}
const DEFAULT_CONCURRENCY = 64
const DEFAULT_MANIFEST_CONCURRENCY = 2
const MAX_CONCURRENCY = 256
const DEFAULT_RETRY_ATTEMPTS = 3
const MAX_RETRY_ATTEMPTS = 10
const DEFAULT_RETRY_DELAY_MS = 100
const LOCK_SAFETY_MARGIN_MS = 60_000
const MANIFEST_KEY = /^(daily|weekly|monthly)\/[A-Za-z0-9._-]+\/backup-manifest\.json$/
const BATCH_PREFIX = "erasures/"
const ENVELOPE_FILE = "envelope.json"
const CIPHERTEXT_FILE = "ciphertext.age"

const coverageFromBatchKey = (key: string): number | null => {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})?Z-/.exec(key)
  if (!match) return null
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    Number(match[7] ?? "0")
  )
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const positiveDuration = (value: number, label: string): number => {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${label} is invalid`)
  return value
}

const positiveNumber = (value: number, label: string): number => {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} is invalid`)
  return value
}

const mapLimit = async <T>(
  items: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<void>
): Promise<void> => {
  if (items.length === 0) return
  const workers = Math.min(concurrency, items.length)
  let next = 0
  const run = async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      await work(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: workers }, () => run()))
}

// Periodic verification with public Ed25519 keys only: it checks every backup manifest and its
// objects, verifies erasure envelope signatures/hashes and sizes without decrypting, and reports
// integrity failures, missing coverage or delayed coverage with an explicit action deadline.
export const verifyRemoteState = async (
  options: VerifyRemoteStateOptions
): Promise<VerifyRemoteStateResult> => {
  const maxCoverageDelayMs = positiveDuration(options.maxCoverageDelayMs, "maximum coverage delay")
  const maxBackupAgeMs = positiveDuration(options.maxBackupAgeMs, "maximum backup age")
  const actionDeadlineMs = positiveDuration(options.actionDeadlineMs, "action deadline")
  const lockDays: RemoteVerificationLockDays = { ...DEFAULT_LOCK_DAYS, ...(options.lockDays ?? {}) }
  for (const [kind, days] of Object.entries(lockDays)) {
    positiveNumber(days, `${kind} lock duration`)
  }
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new Error("verification concurrency is invalid")
  }
  const manifestConcurrency = options.manifestConcurrency ?? DEFAULT_MANIFEST_CONCURRENCY
  if (
    !Number.isInteger(manifestConcurrency) ||
    manifestConcurrency < 1 ||
    manifestConcurrency > MAX_CONCURRENCY
  ) {
    throw new Error("verification manifest concurrency is invalid")
  }
  const retryAttempts = options.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS
  if (!Number.isInteger(retryAttempts) || retryAttempts < 1 || retryAttempts > MAX_RETRY_ATTEMPTS) {
    throw new Error("verification retry attempts are invalid")
  }
  const retryDelayMs = positiveDuration(
    options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    "retry delay"
  )
  const now = await options.clock.now()
  if (Number.isNaN(now.getTime())) throw new Error("verification clock instant is invalid")
  const alerts: RemoteVerificationAlert[] = []
  const record = (alert: RemoteVerificationAlert): void => {
    alerts.push(alert)
    options.onAlert?.(alert)
  }
  const actionByFor = (
    creationAtMs: number | null | undefined,
    kind: keyof RemoteVerificationLockDays | null
  ): string => {
    const proposed = now.getTime() + actionDeadlineMs
    if (
      creationAtMs === null ||
      creationAtMs === undefined ||
      !Number.isFinite(creationAtMs) ||
      kind === null
    ) {
      return toUtcTimestamp(new Date(proposed))
    }
    const lockEnd = creationAtMs + lockDays[kind] * DAY_MS
    if (!Number.isFinite(lockEnd) || lockEnd <= now.getTime()) {
      return toUtcTimestamp(new Date(proposed))
    }
    const remaining = lockEnd - now.getTime()
    const margin = Math.min(LOCK_SAFETY_MARGIN_MS, Math.max(1, remaining - 1))
    const latestBeforeLock = lockEnd - margin
    return toUtcTimestamp(new Date(Math.min(proposed, latestBeforeLock)))
  }

  const lockExpired = (
    creationAtMs: number | null | undefined,
    kind: keyof RemoteVerificationLockDays
  ): boolean => {
    if (creationAtMs === null || creationAtMs === undefined || !Number.isFinite(creationAtMs)) {
      return false
    }
    const lockEnd = creationAtMs + lockDays[kind] * DAY_MS
    return Number.isFinite(lockEnd) && now.getTime() >= lockEnd
  }
  const missingAfterList = (error: unknown): boolean => {
    if (isObjectNotFoundError(error)) return true
    if (typeof error === "object" && error !== null && "cause" in error) {
      return isObjectNotFoundError((error as { cause?: unknown }).cause)
    }
    return false
  }

  const retry = async <T>(key: string, operation: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await operation()
      } catch (error) {
        if (!isTransientObjectStorageError(error)) throw error
        if (attempt >= retryAttempts) throw new StorageUnavailableError(key)
        if (retryDelayMs > 0) await sleep(retryDelayMs * attempt)
      }
    }
  }
  const storage: S3ObjectStorage = {
    putObject: (key, data, putOptions) => options.storage.putObject(key, data, putOptions),
    getObject: (key) => retry(key, () => options.storage.getObject(key)),
    listKeys: (prefix) => retry("storage/", () => options.storage.listKeys(prefix)),
    ...(options.storage.objectModifiedAt
      ? {
          objectModifiedAt: (key: string) =>
            retry(key, () => options.storage.objectModifiedAt!(key)),
        }
      : {}),
    ...(options.storage.objectMetadata
      ? { objectMetadata: (key: string) => retry(key, () => options.storage.objectMetadata!(key)) }
      : {}),
  }
  const unconfirmedExpirations: string[] = []
  // Creation times captured by the listing remain known after lifecycle removes the object.
  const listedAt = new Map<string, number>()
  const modifiedAtFor = async (key: string): Promise<number | null> => {
    const listed = listedAt.get(key)
    if (listed !== undefined) return listed
    if (!storage.objectModifiedAt) return null
    try {
      const date = await storage.objectModifiedAt(key)
      const time = date.getTime()
      return Number.isNaN(time) ? null : time
    } catch (error) {
      if (isObjectNotFoundError(error)) return null
      throw error
    }
  }

  let allKeys: string[]
  try {
    if (options.storage.listObjects) {
      const objects = await retry("storage/", () => options.storage.listObjects!(""))
      allKeys = objects.map(({ key }) => key)
      for (const { key, modifiedAt } of objects) {
        if (modifiedAt) listedAt.set(key, modifiedAt.getTime())
      }
    } else {
      allKeys = await storage.listKeys("")
    }
  } catch (error) {
    if (error instanceof StorageUnavailableError) {
      record({
        code: "storage-unavailable",
        subject: error.key,
        actionBy: actionByFor(null, null),
      })
      return { manifestsVerified: 0, batchesVerified: 0, alerts }
    }
    throw error
  }
  const manifestKeys = allKeys.filter((key) => MANIFEST_KEY.test(key))
  let manifestsVerified = 0
  let manifestStorageFailed = false
  let batchStorageFailed = false
  const state: {
    latestDaily: { snapshotAt: string; key: string } | null
    latestBatch: { sequence: bigint; coverageAt: string } | null
  } = { latestDaily: null, latestBatch: null }
  const manifestStorageFailure = (error: StorageUnavailableError): void => {
    manifestStorageFailed = true
    record({
      code: "storage-unavailable",
      subject: error.key,
      actionBy: actionByFor(null, null),
    })
  }
  // The lock of each object starts when that object is created. When the missing object left no
  // creation time, the signed encryption instant is its earliest possible start and the creation
  // of the manifest, always written last, is the latest one.
  const missingObjectState = async (
    manifestKey: string,
    object: RemoteBackupObject,
    manifestCreatedAt: number | null,
    kind: keyof RemoteVerificationLockDays
  ): Promise<{ state: "expired" | "lost" | "unconfirmed"; anchor: number | null }> => {
    let createdAt = await modifiedAtFor(object.key)
    if (createdAt === null && storage.objectMetadata) {
      try {
        const metadata = await storage.objectMetadata(manifestKey)
        const recorded = Date.parse(metadata[objectCreatedMetadataName(object.role)] ?? "")
        if (!Number.isNaN(recorded)) createdAt = recorded
      } catch (error) {
        if (!isObjectNotFoundError(error)) throw error
      }
    }
    if (createdAt !== null) {
      return { state: lockExpired(createdAt, kind) ? "expired" : "lost", anchor: createdAt }
    }
    const earliest = Date.parse(object.encryptedAt)
    if (!lockExpired(earliest, kind)) return { state: "lost", anchor: earliest }
    if (manifestCreatedAt === null) {
      // Without any object metadata, never treat a weekly/monthly copy as expired.
      return { state: kind === "daily" ? "expired" : "lost", anchor: null }
    }
    return {
      state: lockExpired(manifestCreatedAt, kind) ? "expired" : "unconfirmed",
      anchor: manifestCreatedAt,
    }
  }
  await mapLimit(manifestKeys, manifestConcurrency, async (key) => {
    const kind = key.split("/")[0] as keyof RemoteVerificationLockDays
    const invalid = (anchor: number | null): void =>
      record({ code: "backup-set-invalid", subject: key, actionBy: actionByFor(anchor, kind) })
    try {
      let manifest: BackupManifest
      try {
        manifest = await readRemoteManifest({
          storage,
          manifestKey: key,
          signingPublicKeys: options.signingPublicKeys,
        })
      } catch (error) {
        if (error instanceof StorageUnavailableError) throw error
        const createdAt = await modifiedAtFor(key)
        if (!missingAfterList(error) || !lockExpired(createdAt, kind)) invalid(createdAt)
        return
      }
      const snapshotAt = Date.parse(manifest.snapshotAt)
      const createdAt = await modifiedAtFor(key)
      // Every object is checked even after one fails: an expired dump must not hide a lost or
      // tampered baseline.
      const invalidAnchors: Array<number | null> = []
      let complete = true
      let unconfirmed = false
      for (const object of remoteBackupObjects(key, manifest)) {
        try {
          await verifyRemoteBackupObject({ storage, object })
        } catch (error) {
          complete = false
          if (error instanceof StorageUnavailableError) {
            manifestStorageFailure(error)
            continue
          }
          if (!missingAfterList(error)) {
            const objectCreatedAt = (await modifiedAtFor(object.key)) ?? createdAt
            invalidAnchors.push(objectCreatedAt ?? (kind === "daily" ? snapshotAt : null))
            continue
          }
          const missing = await missingObjectState(key, object, createdAt, kind)
          if (missing.state === "lost") invalidAnchors.push(missing.anchor)
          else if (missing.state === "unconfirmed") unconfirmed = true
        }
      }
      if (invalidAnchors.length > 0) {
        const locked = invalidAnchors.filter(
          (anchor) => anchor !== null && !lockExpired(anchor, kind)
        ) as number[]
        invalid(locked.length > 0 ? Math.min(...locked) : null)
      } else if (unconfirmed) {
        unconfirmedExpirations.push(key)
      }
      if (!complete) return
      manifestsVerified += 1
      if (
        kind === "daily" &&
        (state.latestDaily === null || snapshotAt > Date.parse(state.latestDaily.snapshotAt))
      ) {
        state.latestDaily = { snapshotAt: manifest.snapshotAt, key }
      }
    } catch (error) {
      if (error instanceof StorageUnavailableError) manifestStorageFailure(error)
      else invalid(null)
    }
  })
  if (!manifestStorageFailed || state.latestDaily !== null) {
    if (state.latestDaily === null) {
      record({ code: "backup-stale", subject: "daily/", actionBy: actionByFor(null, null) })
    } else if (now.getTime() - Date.parse(state.latestDaily.snapshotAt) > maxBackupAgeMs) {
      record({
        code: "backup-stale",
        subject: state.latestDaily.key,
        actionBy: actionByFor(Date.parse(state.latestDaily.snapshotAt), "daily"),
        snapshotAt: state.latestDaily.snapshotAt,
      })
    }
  }

  const destination = createS3ErasureDestination(storage)
  const groups = new Map<string, Set<string>>()
  for (const objectKey of allKeys) {
    if (!objectKey.startsWith(BATCH_PREFIX)) continue
    const relative = objectKey.slice(BATCH_PREFIX.length)
    const match = /^([A-Za-z0-9._-]+)\/(envelope\.json|ciphertext\.age)$/.exec(relative)
    if (!match || match[1]!.includes("..")) continue
    const batchKey = match[1]!
    const files = groups.get(batchKey) ?? new Set<string>()
    files.add(match[2]!)
    groups.set(batchKey, files)
  }
  const batchKeys = [...groups.keys()].sort()
  let batchesVerified = 0
  await mapLimit(batchKeys, concurrency, async (key) => {
    const files = groups.get(key) ?? new Set<string>()
    if (!files.has(ENVELOPE_FILE) && files.has(CIPHERTEXT_FILE)) {
      // The adapter writes ciphertext first and the signed envelope last. A crash or transient
      // failure between the two leaves an unreferenced ciphertext-only residue that expires by
      // lifecycle; it is not a valid batch and never reports an integrity failure forever.
      return
    }
    if (!files.has(ENVELOPE_FILE) || !files.has(CIPHERTEXT_FILE)) {
      let coverageAt: number | null = null
      if (files.has(ENVELOPE_FILE)) {
        try {
          const raw = JSON.parse(
            new TextDecoder().decode(
              await storage.getObject(`${BATCH_PREFIX}${key}/${ENVELOPE_FILE}`)
            )
          )
          const parsed = erasureEnvelopeSchema.safeParse(raw)
          if (parsed.success) coverageAt = Date.parse(parsed.data.coverageAt)
        } catch (error) {
          if (error instanceof StorageUnavailableError) {
            batchStorageFailed = true
            record({
              code: "storage-unavailable",
              subject: error.key,
              actionBy: actionByFor(null, null),
            })
            return
          }
          coverageAt = missingAfterList(error) ? coverageFromBatchKey(key) : null
        }
      }
      if (coverageAt !== null && lockExpired(coverageAt, "erasures")) {
        // The ciphertext expired by lifecycle after the erasure lock; the leftover envelope is
        // not an integrity failure anymore.
        return
      }
      record({
        code: "erasure-batch-invalid",
        subject: key,
        actionBy: actionByFor(coverageAt, "erasures"),
      })
      return
    }
    let coverageAt: number | null = null
    try {
      const stored = await destination.read(key)
      const parsedRaw = erasureEnvelopeSchema.safeParse(stored.envelope)
      if (parsedRaw.success) coverageAt = Date.parse(parsedRaw.data.coverageAt)
      const rawEnvelope = erasureEnvelopeSchema.parse(stored.envelope)
      const publicKey = resolveSigningPublicKey({
        signingPublicKeys: options.signingPublicKeys,
        keyRef: rawEnvelope.keyRef,
        issuedAt: Date.parse(rawEnvelope.coverageAt),
        purpose: "erasure envelope",
      })
      parseErasureEnvelope(stored.envelope, publicKey, stored.ciphertext)
      batchesVerified += 1
      const sequence = BigInt(rawEnvelope.sequence)
      if (
        state.latestBatch === null ||
        sequence > state.latestBatch.sequence ||
        (sequence === state.latestBatch.sequence &&
          Date.parse(rawEnvelope.coverageAt) > Date.parse(state.latestBatch.coverageAt))
      ) {
        state.latestBatch = { sequence, coverageAt: rawEnvelope.coverageAt }
      }
    } catch (error) {
      if (error instanceof StorageUnavailableError) {
        batchStorageFailed = true
        record({
          code: "storage-unavailable",
          subject: error.key,
          actionBy: actionByFor(null, null),
        })
        return
      }
      if (missingAfterList(error) && coverageAt === null) {
        try {
          const raw = JSON.parse(
            new TextDecoder().decode(
              await storage.getObject(`${BATCH_PREFIX}${key}/${ENVELOPE_FILE}`)
            )
          )
          const parsed = erasureEnvelopeSchema.safeParse(raw)
          if (parsed.success) coverageAt = Date.parse(parsed.data.coverageAt)
        } catch (readError) {
          if (readError instanceof StorageUnavailableError) {
            batchStorageFailed = true
            record({
              code: "storage-unavailable",
              subject: readError.key,
              actionBy: actionByFor(null, null),
            })
            return
          }
        }
      }
      if (coverageAt === null && missingAfterList(error)) {
        coverageAt = coverageFromBatchKey(key)
      }
      if (missingAfterList(error) && coverageAt !== null && lockExpired(coverageAt, "erasures")) {
        // The object disappeared between list and GET after the lock expired: partial lifecycle
        // expiration, not corruption.
        return
      }
      record({
        code: "erasure-batch-invalid",
        subject: key,
        actionBy: actionByFor(coverageAt, "erasures"),
      })
    }
  })
  if (!batchStorageFailed || state.latestBatch !== null) {
    if (state.latestBatch === null) {
      record({
        code: "erasure-batch-missing",
        subject: "erasures/",
        actionBy: actionByFor(null, null),
      })
      record({
        code: "erasure-coverage-delayed",
        subject: "erasures/",
        actionBy: actionByFor(null, null),
      })
    } else if (now.getTime() - Date.parse(state.latestBatch.coverageAt) > maxCoverageDelayMs) {
      record({
        code: "erasure-coverage-delayed",
        subject: "erasures/",
        actionBy: actionByFor(Date.parse(state.latestBatch.coverageAt), "erasures"),
        coverageAt: state.latestBatch.coverageAt,
      })
    }
  }
  return {
    manifestsVerified,
    batchesVerified,
    alerts,
    ...(unconfirmedExpirations.length > 0
      ? { unconfirmedExpirations: unconfirmedExpirations.sort() }
      : {}),
  }
}
