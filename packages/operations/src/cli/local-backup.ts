import pg from "pg"

import { closePool } from "@portfolio/db"
import { PostgresClock } from "../clock.ts"
import { createLocalBackup } from "../local-backup.ts"
import { cleanupActiveTempDirectories } from "../temp.ts"

const USAGE =
  "local-backup: DATABASE_URL, PORTFOLIO_BACKUP_DIRECTORY, PORTFOLIO_AGE_RECIPIENT, PORTFOLIO_SIGNING_PRIVATE_KEY, PORTFOLIO_SIGNING_KEY_REF, PORTFOLIO_CONFIG_VERSION, PORTFOLIO_CONFIG_SHA256 and PORTFOLIO_CONFIG_SIZE are required.\n"

const write = (stream: NodeJS.WriteStream, text: string): Promise<void> =>
  new Promise((resolve) => {
    stream.write(text, () => resolve())
  })

const main = async (): Promise<void> => {
  // Every file created by this job inherits private permissions (Spec 004, 8.1).
  process.umask(0o077)
  const env = process.env
  const required = [
    "DATABASE_URL",
    "PORTFOLIO_BACKUP_DIRECTORY",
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
  const clock = new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5_000,
  })
  clock.on("error", () => undefined)
  const controller = new AbortController()
  let terminating = false
  const handleSignal = (signal: "SIGINT" | "SIGTERM") => {
    if (terminating) return
    terminating = true
    // Abort kills the running pg_dump and its process group; the synchronous removal also erases
    // any clear dump/baseline written before the signal arrived.
    controller.abort()
    cleanupActiveTempDirectories()
    process.exit(signal === "SIGINT" ? 130 : 143)
  }
  const onSigint = () => handleSignal("SIGINT")
  const onSigterm = () => handleSignal("SIGTERM")
  process.on("SIGINT", onSigint)
  process.on("SIGTERM", onSigterm)
  try {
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
      clock: new PostgresClock(clock),
      signal: controller.signal,
    })
    await write(process.stdout, `local backup completed: ${result.manifest.id}\n`)
    process.exitCode = 0
  } catch {
    await write(process.stderr, "local backup failed\n")
    process.exitCode = 1
  } finally {
    await closePool(clock, { timeoutMs: 2_000 }).catch(() => false)
  }
}

await main()
