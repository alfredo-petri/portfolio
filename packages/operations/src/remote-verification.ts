import { toUtcTimestamp, type Clock } from "./clock.ts"
import { createS3ErasureDestination } from "./erasure-destination.ts"
import { readRemoteManifest, verifyRemoteBackupSet } from "./external-backup.ts"
import { erasureEnvelopeSchema, parseErasureEnvelope } from "./formats.ts"
import type { S3ObjectStorage } from "./s3.ts"
import { resolveSigningPublicKey, type SigningPublicKeys } from "./signing-keys.ts"

export type RemoteVerificationAlertCode =
  | "backup-set-invalid"
  | "backup-stale"
  | "erasure-batch-invalid"
  | "erasure-batch-missing"
  | "erasure-coverage-delayed"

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
  onAlert?: (alert: RemoteVerificationAlert) => void
}

export type VerifyRemoteStateResult = {
  manifestsVerified: number
  batchesVerified: number
  alerts: RemoteVerificationAlert[]
}

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_LOCK_DAYS: RemoteVerificationLockDays = {
  daily: 7,
  weekly: 28,
  monthly: 92,
  erasures: 100,
}
const DEFAULT_CONCURRENCY = 64
const MAX_CONCURRENCY = 256
const LOCK_SAFETY_MARGIN_MS = 60_000
const MANIFEST_KEY = /^(daily|weekly|monthly)\/[A-Za-z0-9._-]+\/backup-manifest\.json$/
const BATCH_PREFIX = "erasures/"
const ENVELOPE_FILE = "envelope.json"
const CIPHERTEXT_FILE = "ciphertext.age"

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

  const allKeys = await options.storage.listKeys("")
  const manifestKeys = allKeys.filter((key) => MANIFEST_KEY.test(key))
  let manifestsVerified = 0
  const state: {
    latestDaily: { snapshotAt: string; key: string } | null
    latestBatch: { sequence: bigint; coverageAt: string } | null
  } = { latestDaily: null, latestBatch: null }
  await mapLimit(manifestKeys, concurrency, async (key) => {
    try {
      const manifest = await verifyRemoteBackupSet({
        storage: options.storage,
        manifestKey: key,
        signingPublicKeys: options.signingPublicKeys,
      })
      manifestsVerified += 1
      if (
        key.startsWith("daily/") &&
        (state.latestDaily === null ||
          Date.parse(manifest.snapshotAt) > Date.parse(state.latestDaily.snapshotAt))
      ) {
        state.latestDaily = { snapshotAt: manifest.snapshotAt, key }
      }
    } catch {
      let snapshotAt: number | null = null
      try {
        const manifest = await readRemoteManifest({
          storage: options.storage,
          manifestKey: key,
          signingPublicKeys: options.signingPublicKeys,
        })
        snapshotAt = Date.parse(manifest.snapshotAt)
      } catch {
        snapshotAt = null
      }
      const kind = key.split("/")[0] as keyof RemoteVerificationLockDays
      record({
        code: "backup-set-invalid",
        subject: key,
        actionBy: actionByFor(snapshotAt, kind),
      })
    }
  })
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

  const destination = createS3ErasureDestination(options.storage)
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
    if (!files.has(ENVELOPE_FILE) || !files.has(CIPHERTEXT_FILE)) {
      let coverageAt: number | null = null
      if (files.has(ENVELOPE_FILE)) {
        try {
          const raw = JSON.parse(
            new TextDecoder().decode(
              await options.storage.getObject(`${BATCH_PREFIX}${key}/${ENVELOPE_FILE}`)
            )
          )
          const parsed = erasureEnvelopeSchema.safeParse(raw)
          if (parsed.success) coverageAt = Date.parse(parsed.data.coverageAt)
        } catch {
          coverageAt = null
        }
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
    } catch {
      record({
        code: "erasure-batch-invalid",
        subject: key,
        actionBy: actionByFor(coverageAt, "erasures"),
      })
    }
  })
  if (state.latestBatch === null) {
    record({
      code: "erasure-batch-missing",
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
  return { manifestsVerified, batchesVerified, alerts }
}
