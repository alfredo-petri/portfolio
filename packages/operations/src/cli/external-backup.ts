import pg from "pg"

import { PostgresClock } from "../clock.ts"
import { createS3ErasureDestination } from "../erasure-destination.ts"
import { createExternalBackup } from "../external-backup.ts"
import { describeOperationLockFailure, releaseActiveOperationLocks } from "../lock.ts"
import { s3StorageFromEnv } from "../s3.ts"
import { readSigningPublicKeys } from "../signing-keys.ts"
import { cleanupActiveTempDirectories } from "../temp.ts"

const REQUIRED_ENV = [
  "DATABASE_URL",
  "PORTFOLIO_AGE_RECIPIENT",
  "PORTFOLIO_SIGNING_PRIVATE_KEY",
  "PORTFOLIO_SIGNING_KEY_REF",
  "PORTFOLIO_CONFIG_VERSION",
  "PORTFOLIO_CONFIG_SHA256",
  "PORTFOLIO_CONFIG_SIZE",
  "PORTFOLIO_TEMP_DIRECTORY",
  "PORTFOLIO_R2_ENDPOINT",
  "PORTFOLIO_R2_BUCKET",
  "PORTFOLIO_R2_ACCESS_KEY_ID",
  "PORTFOLIO_R2_SECRET_ACCESS_KEY",
] as const

const USAGE = `external-backup: ${REQUIRED_ENV.join(", ")} are required.\n`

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
  "manifest signing key ",
  "config version must be a positive integer",
  "existing backup set is invalid",
  "existing backup copy set is invalid",
  "latest daily backup for copy is invalid",
  "remote backup copy verification failed",
  "existing remote object differs from the intended bytes",
  "remote backup manifest differs from the signed manifest",
  "remote backup manifest verification differs",
  "temporary directory root is required",
  "object storage ",
  "external backup aborted",
  "S3 configuration is incomplete",
  "S3 endpoint is invalid",
  "S3 bucket is invalid",
  "S3 credentials are missing",
  "S3 region is invalid",
  "S3 checksum mode is invalid",
] as const

const describeFailure = (error: unknown): string => {
  const message = error instanceof Error ? error.message : ""
  for (const prefix of SAFE_FAILURE_PREFIXES) {
    if (message === prefix || message.startsWith(prefix)) return message
  }
  const lock = describeOperationLockFailure(error)
  if (lock) return lock
  return "external backup failed"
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
  process.umask(0o077)
  const env = process.env
  if (REQUIRED_ENV.some((name) => !env[name])) {
    await write(process.stderr, USAGE)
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
      "external-backup: PORTFOLIO_CONFIG_VERSION must be a positive integer.\n"
    )
    process.exitCode = 1
    return
  }
  let storage
  try {
    storage = s3StorageFromEnv(env)
  } catch (error) {
    await write(process.stderr, `external backup failed: ${describeFailure(error)}\n`)
    process.exitCode = 1
    return
  }
  const historyRequested =
    env.PORTFOLIO_SIGNING_PUBLIC_KEYS !== undefined ||
    (env.PORTFOLIO_SIGNING_KEY_REF !== undefined && env.PORTFOLIO_SIGNING_PUBLIC_KEY !== undefined)
  const signingPublicKeys = historyRequested ? readSigningPublicKeys(env) : undefined
  if (historyRequested && !signingPublicKeys) {
    await write(process.stderr, "external-backup: PORTFOLIO_SIGNING_PUBLIC_KEYS is invalid.\n")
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
    controller.abort()
    cleanupActiveTempDirectories()
    watchdog = setTimeout(() => {
      cleanupActiveTempDirectories()
      releaseActiveOperationLocks()
      process.exit(signalCode ?? 1)
    }, 5_000)
  }
  process.on("SIGHUP", () => handleSignal("SIGHUP"))
  process.on("SIGINT", () => handleSignal("SIGINT"))
  process.on("SIGTERM", () => handleSignal("SIGTERM"))
  try {
    await client.connect()
    const result = await createExternalBackup({
      storage,
      connectionString,
      clock: new PostgresClock(client),
      ageRecipient: env.PORTFOLIO_AGE_RECIPIENT!,
      signingPrivateKey: env.PORTFOLIO_SIGNING_PRIVATE_KEY!,
      keyRef: env.PORTFOLIO_SIGNING_KEY_REF!,
      ...(signingPublicKeys ? { signingPublicKeys } : {}),
      configVersion,
      configSha256: env.PORTFOLIO_CONFIG_SHA256!,
      configSize: env.PORTFOLIO_CONFIG_SIZE!,
      erasureDestination: createS3ErasureDestination(storage),
      tempRoot: env.PORTFOLIO_TEMP_DIRECTORY!,
      ...(env.PORTFOLIO_BACKUP_DIRECTORY ? { lockDirectory: env.PORTFOLIO_BACKUP_DIRECTORY } : {}),
      signal: controller.signal,
      alert: (alert) => {
        void write(process.stderr, `remote-backup: ${alert.code}\n`)
      },
    })
    if (signalCode === null) {
      const verb = result.status === "created" ? "completed" : "verified"
      await write(
        process.stdout,
        `external backup ${verb}: ${result.manifest.id} (${result.manifestKey})\n`
      )
      process.exitCode = 0
    }
  } catch (error) {
    if (signalCode === null) {
      const cause = describeFailure(error)
      await write(
        process.stderr,
        cause === "external backup failed"
          ? "external backup failed\n"
          : `external backup failed: ${cause}\n`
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
