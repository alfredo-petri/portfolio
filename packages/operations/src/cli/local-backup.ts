import pg from "pg"

import { PostgresClock } from "../clock.ts"
import {
  createLocalErasureDestination,
  createS3ErasureDestination,
} from "../erasure-destination.ts"
import { createLocalBackup } from "../local-backup.ts"
import { releaseActiveOperationLocks } from "../lock.ts"
import { s3StorageFromEnv } from "../s3.ts"
import { cleanupActiveTempDirectories } from "../temp.ts"

const USAGE =
  "local-backup: DATABASE_URL, PORTFOLIO_BACKUP_DIRECTORY, PORTFOLIO_ERASURE_DESTINATION_DIRECTORY, PORTFOLIO_AGE_RECIPIENT, PORTFOLIO_SIGNING_PRIVATE_KEY, PORTFOLIO_SIGNING_KEY_REF, PORTFOLIO_CONFIG_VERSION, PORTFOLIO_CONFIG_SHA256 and PORTFOLIO_CONFIG_SIZE are required.\n"

const SAFE_FAILURE_PREFIXES = [
  "another local backup operation is already running",
  "could not acquire the local backup operation lock",
  "local backup ",
  "age encryption failed",
  "age decryption failed",
  "pg_dump failed",
  "dump verification failed",
  "a durable erasure destination is required",
  "persisted erasure batch differs from the exported one",
  "erasure export coverage precedes the snapshot",
  "erasure export cannot explain ",
  "backup manifest signature is invalid",
  "backup file ",
  "backup directory already exists",
  "config version must be a positive integer",
  "an R2 erasure destination is required",
  "object storage ",
  "S3 configuration is incomplete",
  "S3 endpoint is invalid",
  "S3 bucket is invalid",
  "S3 credentials are missing",
  "S3 region is invalid",
  "S3 checksum mode is invalid",
] as const

// Only fixed messages produced by this package enter stderr; unexpected errors cannot leak paths,
// SQL, credentials or configuration values.
const describeBackupFailure = (error: unknown): string => {
  const message = error instanceof Error ? error.message : ""
  for (const prefix of SAFE_FAILURE_PREFIXES) {
    if (message === prefix || message.startsWith(prefix)) return message
  }
  return "local backup failed"
}

const write = (stream: NodeJS.WriteStream, text: string): Promise<void> =>
  new Promise((resolve) => {
    stream.write(text, () => resolve())
  })

const closeClientWithin = async (client: pg.Client, timeoutMs: number): Promise<void> => {
  let timer: NodeJS.Timeout | undefined
  const ended = client.end().catch(() => undefined)
  try {
    const result = await Promise.race([
      ended.then(() => "ended" as const),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs)
      }),
    ])
    if (result === "timeout") {
      client.connection.stream.destroy()
      await ended
    }
  } finally {
    clearTimeout(timer)
  }
}

const main = async (): Promise<void> => {
  // Every file created by this job inherits private permissions (Spec 004, 8.1).
  process.umask(0o077)
  const env = process.env
  const required = [
    "DATABASE_URL",
    "PORTFOLIO_BACKUP_DIRECTORY",
    "PORTFOLIO_ERASURE_DESTINATION_DIRECTORY",
    "PORTFOLIO_AGE_RECIPIENT",
    "PORTFOLIO_SIGNING_PRIVATE_KEY",
    "PORTFOLIO_SIGNING_KEY_REF",
    "PORTFOLIO_CONFIG_VERSION",
    "PORTFOLIO_CONFIG_SHA256",
    "PORTFOLIO_CONFIG_SIZE",
  ]
  if (required.some((name) => !env[name])) {
    await write(process.stderr, USAGE)
    process.exitCode = 1
    return
  }
  const kind = env.PORTFOLIO_BACKUP_KIND ?? "pre-migration"
  if (kind !== "manual" && kind !== "pre-migration") {
    await write(
      process.stderr,
      "local-backup: PORTFOLIO_BACKUP_KIND must be manual or pre-migration.\n"
    )
    process.exitCode = 1
    return
  }
  const r2Names = [
    "PORTFOLIO_R2_ENDPOINT",
    "PORTFOLIO_R2_BUCKET",
    "PORTFOLIO_R2_ACCESS_KEY_ID",
    "PORTFOLIO_R2_SECRET_ACCESS_KEY",
  ] as const
  const r2Configured = r2Names.every((name) => env[name] !== undefined)
  const anyR2Configured = r2Names.some((name) => env[name] !== undefined)
  if (kind === "pre-migration" && !r2Configured) {
    await write(
      process.stderr,
      "local-backup: PORTFOLIO_R2_ENDPOINT, PORTFOLIO_R2_BUCKET, PORTFOLIO_R2_ACCESS_KEY_ID and PORTFOLIO_R2_SECRET_ACCESS_KEY are required for pre-migration backups.\n"
    )
    process.exitCode = 1
    return
  }
  if (kind === "manual" && anyR2Configured && !r2Configured) {
    await write(
      process.stderr,
      "local-backup: PORTFOLIO_R2_ENDPOINT, PORTFOLIO_R2_BUCKET, PORTFOLIO_R2_ACCESS_KEY_ID and PORTFOLIO_R2_SECRET_ACCESS_KEY must be complete.\n"
    )
    process.exitCode = 1
    return
  }
  const configVersion = Number(env.PORTFOLIO_CONFIG_VERSION)
  if (
    !Number.isInteger(configVersion) ||
    configVersion <= 0 ||
    !/^[0-9]+$/.test(env.PORTFOLIO_CONFIG_VERSION!)
  ) {
    await write(
      process.stderr,
      "local-backup: PORTFOLIO_CONFIG_VERSION must be a positive integer.\n"
    )
    process.exitCode = 1
    return
  }

  const connectionString = env.DATABASE_URL!
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 5_000,
  })
  client.on("error", () => undefined)
  const controller = new AbortController()
  let signalCode: number | null = null
  let watchdog: NodeJS.Timeout | undefined
  const handleSignal = (signal: "SIGHUP" | "SIGINT" | "SIGTERM") => {
    if (signalCode !== null) return
    signalCode = signal === "SIGHUP" ? 129 : signal === "SIGINT" ? 130 : 143
    // Abort kills the running pg_dump and its process group; wait for the termination (including
    // the SIGKILL timer for a stubborn child) before exiting. The watchdog bounds a stuck job.
    controller.abort()
    cleanupActiveTempDirectories()
    watchdog = setTimeout(() => {
      cleanupActiveTempDirectories()
      releaseActiveOperationLocks()
      process.exit(signalCode ?? 1)
    }, 5_000)
  }
  const onSighup = () => handleSignal("SIGHUP")
  const onSigint = () => handleSignal("SIGINT")
  const onSigterm = () => handleSignal("SIGTERM")
  process.on("SIGHUP", onSighup)
  process.on("SIGINT", onSigint)
  process.on("SIGTERM", onSigterm)
  try {
    await client.connect()
    const destination = createLocalErasureDestination(env.PORTFOLIO_ERASURE_DESTINATION_DIRECTORY!)
    const remoteDestination = r2Configured
      ? createS3ErasureDestination(s3StorageFromEnv(env))
      : undefined
    const result = await createLocalBackup({
      connectionString,
      directory: env.PORTFOLIO_BACKUP_DIRECTORY!,
      kind,
      configVersion,
      configSha256: env.PORTFOLIO_CONFIG_SHA256!,
      configSize: env.PORTFOLIO_CONFIG_SIZE!,
      ageRecipient: env.PORTFOLIO_AGE_RECIPIENT!,
      signingPrivateKey: env.PORTFOLIO_SIGNING_PRIVATE_KEY!,
      keyRef: env.PORTFOLIO_SIGNING_KEY_REF!,
      clock: new PostgresClock(client),
      erasureDestination: destination,
      ...(remoteDestination ? { remoteErasureDestination: remoteDestination } : {}),
      signal: controller.signal,
    })
    if (signalCode === null) {
      await write(process.stdout, `local backup completed: ${result.manifest.id}\n`)
      process.exitCode = 0
    }
  } catch (error) {
    if (signalCode === null) {
      const cause = describeBackupFailure(error)
      await write(
        process.stderr,
        cause === "local backup failed"
          ? "local backup failed\n"
          : `local backup failed: ${cause}\n`
      )
      process.exitCode = 1
    }
  } finally {
    if (watchdog) clearTimeout(watchdog)
    await closeClientWithin(client, 2_000)
    if (signalCode !== null) process.exitCode = signalCode
  }
}

await main()
