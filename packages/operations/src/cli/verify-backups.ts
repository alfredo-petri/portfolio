import pg from "pg"

import { PostgresClock } from "../clock.ts"
import { verifyRemoteState, type RemoteVerificationAlert } from "../remote-verification.ts"
import { s3StorageFromEnv } from "../s3.ts"
import { readSigningPublicKeys } from "../signing-keys.ts"

const REQUIRED_ENV = [
  "DATABASE_URL",
  "PORTFOLIO_R2_ENDPOINT",
  "PORTFOLIO_R2_BUCKET",
  "PORTFOLIO_R2_ACCESS_KEY_ID",
  "PORTFOLIO_R2_SECRET_ACCESS_KEY",
] as const

const USAGE = `verify-backups: ${REQUIRED_ENV.join(", ")} and PORTFOLIO_SIGNING_PUBLIC_KEYS (or PORTFOLIO_SIGNING_KEY_REF/PORTFOLIO_SIGNING_PUBLIC_KEY) are required.\n`

const DEFAULT_MAX_COVERAGE_DELAY_SECONDS = 3_600
const DEFAULT_MAX_BACKUP_AGE_SECONDS = 90_000
const DEFAULT_ACTION_DEADLINE_SECONDS = 3_600
const DEFAULT_VERIFY_CONCURRENCY = 64
const DEFAULT_VERIFY_MANIFEST_CONCURRENCY = 2

const formatAlert = (alert: RemoteVerificationAlert): string => {
  const detail =
    alert.coverageAt !== undefined
      ? ` coverage_at=${alert.coverageAt}`
      : alert.snapshotAt !== undefined
        ? ` snapshot_at=${alert.snapshotAt}`
        : ""
  return `remote-verification: ${alert.code} ${alert.subject} action_by=${alert.actionBy}${detail}\n`
}

const SAFE_FAILURE_PREFIXES = [
  "object storage ",
  "S3 configuration is incomplete",
  "S3 endpoint is invalid",
  "S3 bucket is invalid",
  "S3 credentials are missing",
  "S3 region is invalid",
  "S3 checksum mode is invalid",
  "erasure envelope ",
  "backup manifest ",
  "remote backup ",
  "verification ",
  "maximum coverage delay is invalid",
  "maximum backup age is invalid",
  "action deadline is invalid",
  "erasure batch payload is not valid JSON",
  "signing key ",
] as const

const describeFailure = (error: unknown): string => {
  const message = error instanceof Error ? error.message : ""
  for (const prefix of SAFE_FAILURE_PREFIXES) {
    if (message === prefix || message.startsWith(prefix)) return message
  }
  return "backup verification failed"
}

const write = (stream: NodeJS.WriteStream, text: string): Promise<void> =>
  new Promise((resolve) => {
    stream.write(text, () => resolve())
  })

const parseSeconds = (raw: string | undefined, fallback: number, name: string): number => {
  if (raw === undefined) return fallback
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} is invalid`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} is invalid`)
  return value
}

const main = async (): Promise<void> => {
  process.umask(0o077)
  const env = process.env
  const signingPublicKeys = readSigningPublicKeys(env)
  if (REQUIRED_ENV.some((name) => !env[name]) || !signingPublicKeys) {
    await write(process.stderr, USAGE)
    process.exitCode = 1
    return
  }
  let maxCoverageMs: number
  let maxBackupAgeMs: number
  let actionDeadlineMs: number
  let concurrency: number
  let manifestConcurrency: number
  let lockDays: { daily: number; weekly: number; monthly: number; erasures: number }
  try {
    maxCoverageMs =
      parseSeconds(
        env.PORTFOLIO_MAX_COVERAGE_DELAY_SECONDS,
        DEFAULT_MAX_COVERAGE_DELAY_SECONDS,
        "PORTFOLIO_MAX_COVERAGE_DELAY_SECONDS"
      ) * 1000
    maxBackupAgeMs =
      parseSeconds(
        env.PORTFOLIO_MAX_BACKUP_AGE_SECONDS,
        DEFAULT_MAX_BACKUP_AGE_SECONDS,
        "PORTFOLIO_MAX_BACKUP_AGE_SECONDS"
      ) * 1000
    actionDeadlineMs =
      parseSeconds(
        env.PORTFOLIO_ACTION_DEADLINE_SECONDS,
        DEFAULT_ACTION_DEADLINE_SECONDS,
        "PORTFOLIO_ACTION_DEADLINE_SECONDS"
      ) * 1000
    concurrency = parseSeconds(
      env.PORTFOLIO_VERIFY_CONCURRENCY,
      DEFAULT_VERIFY_CONCURRENCY,
      "PORTFOLIO_VERIFY_CONCURRENCY"
    )
    if (concurrency < 1 || concurrency > 256)
      throw new Error("PORTFOLIO_VERIFY_CONCURRENCY is invalid")
    manifestConcurrency = parseSeconds(
      env.PORTFOLIO_VERIFY_MANIFEST_CONCURRENCY,
      DEFAULT_VERIFY_MANIFEST_CONCURRENCY,
      "PORTFOLIO_VERIFY_MANIFEST_CONCURRENCY"
    )
    if (manifestConcurrency < 1 || manifestConcurrency > 256) {
      throw new Error("PORTFOLIO_VERIFY_MANIFEST_CONCURRENCY is invalid")
    }
    const parseLockDays = (name: string, fallback: number): number => {
      const raw = env[name]
      if (raw === undefined) return fallback
      const value = Number(raw)
      if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} is invalid`)
      return value
    }
    lockDays = {
      daily: parseLockDays("PORTFOLIO_LOCK_DAYS_DAILY", 7),
      weekly: parseLockDays("PORTFOLIO_LOCK_DAYS_WEEKLY", 28),
      monthly: parseLockDays("PORTFOLIO_LOCK_DAYS_MONTHLY", 92),
      erasures: parseLockDays("PORTFOLIO_LOCK_DAYS_ERASURES", 100),
    }
  } catch (error) {
    const cause = describeFailure(error)
    await write(process.stderr, `backup verification failed: ${cause}\n`)
    process.exitCode = 1
    return
  }
  let storage
  try {
    storage = s3StorageFromEnv(env)
  } catch (error) {
    await write(process.stderr, `backup verification failed: ${describeFailure(error)}\n`)
    process.exitCode = 1
    return
  }
  const client = new pg.Client({
    connectionString: env.DATABASE_URL!,
    connectionTimeoutMillis: 5_000,
  })
  client.on("error", () => undefined)
  try {
    await client.connect()
    const result = await verifyRemoteState({
      storage,
      signingPublicKeys,
      clock: new PostgresClock(client),
      maxCoverageDelayMs: maxCoverageMs,
      maxBackupAgeMs: maxBackupAgeMs,
      actionDeadlineMs: actionDeadlineMs,
      concurrency,
      manifestConcurrency,
      lockDays,
      onAlert: (alert) => {
        process.stderr.write(formatAlert(alert))
      },
    })
    for (const subject of result.unconfirmedExpirations ?? []) {
      await write(process.stdout, `remote-verification: expiration-unconfirmed ${subject}\n`)
    }
    if (result.alerts.length > 0) {
      process.exitCode = 1
    } else {
      await write(
        process.stdout,
        `remote verification ok: manifests=${result.manifestsVerified} batches=${result.batchesVerified}\n`
      )
      process.exitCode = 0
    }
  } catch (error) {
    const cause = describeFailure(error)
    await write(
      process.stderr,
      cause === "backup verification failed"
        ? "backup verification failed\n"
        : `backup verification failed: ${cause}\n`
    )
    process.exitCode = 1
  } finally {
    await client.end().catch(() => undefined)
  }
}

await main()
