import pg from "pg"

import { PostgresClock } from "../clock.ts"
import { pruneLocalBackups, retentionFailed } from "../local-retention.ts"
import { describeOperationLockFailure } from "../lock.ts"
import { readSigningPublicKeys } from "../signing-keys.ts"

const USAGE =
  "prune-local-backups: DATABASE_URL, PORTFOLIO_BACKUP_DIRECTORY and PORTFOLIO_SIGNING_PUBLIC_KEYS (keyRef to public key JSON) are required.\n"

const write = (stream: NodeJS.WriteStream, text: string): Promise<void> =>
  new Promise((resolve) => {
    stream.write(text, () => resolve())
  })

const main = async (): Promise<void> => {
  process.umask(0o077)
  const env = process.env
  if (!env.DATABASE_URL || !env.PORTFOLIO_BACKUP_DIRECTORY) {
    await write(process.stderr, USAGE)
    process.exitCode = 1
    return
  }
  const signingPublicKeys = readSigningPublicKeys(env)
  if (!signingPublicKeys) {
    await write(process.stderr, USAGE)
    process.exitCode = 1
    return
  }
  const retentionDays = env.PORTFOLIO_LOCAL_RETENTION_DAYS
    ? Number(env.PORTFOLIO_LOCAL_RETENTION_DAYS)
    : undefined
  if (retentionDays !== undefined && (!Number.isFinite(retentionDays) || retentionDays <= 0)) {
    await write(
      process.stderr,
      "prune-local-backups: PORTFOLIO_LOCAL_RETENTION_DAYS must be a positive number.\n"
    )
    process.exitCode = 1
    return
  }
  const client = new pg.Client({
    connectionString: env.DATABASE_URL,
    connectionTimeoutMillis: 5_000,
  })
  client.on("error", () => undefined)
  try {
    await client.connect()
    const result = await pruneLocalBackups({
      directory: env.PORTFOLIO_BACKUP_DIRECTORY,
      ...(env.PORTFOLIO_ERASURE_DESTINATION_DIRECTORY
        ? { erasureDirectory: env.PORTFOLIO_ERASURE_DESTINATION_DIRECTORY }
        : {}),
      clock: new PostgresClock(client),
      signingPublicKeys,
      ...(retentionDays !== undefined ? { retentionDays } : {}),
    })
    await write(
      process.stdout,
      `local backups pruned: removed=${result.removed.length} kept=${result.kept.length} residues=${result.residues} erasures-removed=${result.erasureBatchesRemoved.length} erasures-kept=${result.erasureBatchesKept.length}\n`
    )
    if (retentionFailed(result.alerts)) {
      await write(process.stderr, "local backup retention failed\n")
      process.exitCode = 1
    } else {
      process.exitCode = 0
    }
  } catch (error) {
    const cause = describeOperationLockFailure(error)
    await write(
      process.stderr,
      cause === null
        ? "local backup retention failed\n"
        : `local backup retention failed: ${cause}\n`
    )
    process.exitCode = 1
  } finally {
    await client.end().catch(() => undefined)
  }
}

await main()
