import { toUtcTimestamp, type Clock } from "./clock.ts"
import { createS3ErasureDestination } from "./erasure-destination.ts"
import { verifyRemoteBackupSet } from "./external-backup.ts"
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

export type VerifyRemoteStateOptions = {
  storage: S3ObjectStorage
  signingPublicKeys: SigningPublicKeys
  clock: Clock
  maxCoverageDelayMs: number
  maxBackupAgeMs: number
  actionDeadlineMs: number
}

export type VerifyRemoteStateResult = {
  manifestsVerified: number
  batchesVerified: number
  alerts: RemoteVerificationAlert[]
}

const MANIFEST_KEY = /^(daily|weekly|monthly)\/[A-Za-z0-9._-]+\/backup-manifest\.json$/

const positiveDuration = (value: number, label: string): number => {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${label} is invalid`)
  return value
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
  const now = await options.clock.now()
  if (Number.isNaN(now.getTime())) throw new Error("verification clock instant is invalid")
  const actionBy = toUtcTimestamp(new Date(now.getTime() + actionDeadlineMs))
  const alerts: RemoteVerificationAlert[] = []
  const allKeys = await options.storage.listKeys("")
  const manifestKeys = allKeys.filter((key) => MANIFEST_KEY.test(key))
  let manifestsVerified = 0
  let latestDaily: { snapshotAt: string; key: string } | null = null
  for (const key of manifestKeys) {
    try {
      const manifest = await verifyRemoteBackupSet({
        storage: options.storage,
        manifestKey: key,
        signingPublicKeys: options.signingPublicKeys,
      })
      manifestsVerified += 1
      if (key.startsWith("daily/")) {
        if (
          latestDaily === null ||
          Date.parse(manifest.snapshotAt) > Date.parse(latestDaily.snapshotAt)
        ) {
          latestDaily = { snapshotAt: manifest.snapshotAt, key }
        }
      }
    } catch {
      alerts.push({ code: "backup-set-invalid", subject: key, actionBy })
    }
  }
  if (latestDaily === null) {
    alerts.push({ code: "backup-stale", subject: "daily/", actionBy })
  } else if (now.getTime() - Date.parse(latestDaily.snapshotAt) > maxBackupAgeMs) {
    alerts.push({
      code: "backup-stale",
      subject: latestDaily.key,
      actionBy,
      snapshotAt: latestDaily.snapshotAt,
    })
  }

  const destination = createS3ErasureDestination(options.storage)
  const batchKeys = await destination.list!()
  let batchesVerified = 0
  let latestBatch: { sequence: bigint; coverageAt: string } | null = null
  for (const key of batchKeys) {
    try {
      const stored = await destination.read(key)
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
        latestBatch === null ||
        sequence > latestBatch.sequence ||
        (sequence === latestBatch.sequence &&
          Date.parse(rawEnvelope.coverageAt) > Date.parse(latestBatch.coverageAt))
      ) {
        latestBatch = { sequence, coverageAt: rawEnvelope.coverageAt }
      }
    } catch {
      alerts.push({ code: "erasure-batch-invalid", subject: key, actionBy })
    }
  }
  if (latestBatch === null) {
    alerts.push({ code: "erasure-batch-missing", subject: "erasures/", actionBy })
  } else if (now.getTime() - Date.parse(latestBatch.coverageAt) > maxCoverageDelayMs) {
    alerts.push({
      code: "erasure-coverage-delayed",
      subject: "erasures/",
      actionBy,
      coverageAt: latestBatch.coverageAt,
    })
  }
  return { manifestsVerified, batchesVerified, alerts }
}
