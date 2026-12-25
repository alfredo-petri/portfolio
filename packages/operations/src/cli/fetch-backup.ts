import { parseArgs } from "node:util"

import { downloadRestoration, listRemoteBackupSets } from "../backup-download.ts"
import { acquireOperationLock } from "../lock.ts"
import { configInventorySchema } from "../restoration-files.ts"
import { s3StorageFromEnv } from "../s3.ts"
import { readSigningPublicKeys } from "../signing-keys.ts"
import {
  describeSafely,
  INPUT_PREFIXES,
  printableName,
  readPrivateJson,
  requireEnv,
  S3_PREFIXES,
  UsageError,
  write,
} from "./support.ts"

const USAGE = `Usage: fetch-backup --list | --set <daily|weekly|monthly>/<period>
Required: PORTFOLIO_R2_ENDPOINT, PORTFOLIO_R2_BUCKET, PORTFOLIO_R2_ACCESS_KEY_ID and
PORTFOLIO_R2_SECRET_ACCESS_KEY of a read-only token and, with --set, PORTFOLIO_RESTORATION_DIRECTORY,
PORTFOLIO_SIGNING_PUBLIC_KEYS and PORTFOLIO_CONFIG_INVENTORY_FILE.
`

const SAFE_FAILURE_PREFIXES = [
  ...INPUT_PREFIXES,
  ...S3_PREFIXES,
  "backup file ",
  "backup manifest ",
  "backup set must be ",
  "config package ",
  "erasure batch ",
  "erasure object ",
  "local backup ",
  "manifest signing key ",
  "remote backup ",
  "the working directory already holds another backup",
] as const

const main = async (): Promise<void> => {
  process.umask(0o077)
  const env = process.env
  let lock: Awaited<ReturnType<typeof acquireOperationLock>> | undefined
  try {
    let values
    try {
      values = parseArgs({
        options: { list: { type: "boolean" }, set: { type: "string" } },
      }).values
    } catch {
      throw new UsageError()
    }
    if ((values.list === true) === (values.set !== undefined)) throw new UsageError()
    for (const name of ["ENDPOINT", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"]) {
      requireEnv(env, `PORTFOLIO_R2_${name}`)
    }
    const storage = s3StorageFromEnv(env)
    if (values.set === undefined) {
      const sets = await listRemoteBackupSets(storage)
      if (sets.length === 0) throw new Error("remote backup storage has no backup set")
      await write(process.stdout, `${sets.join("\n")}\n`)
      return
    }
    const directory = requireEnv(env, "PORTFOLIO_RESTORATION_DIRECTORY")
    const signingPublicKeys = readSigningPublicKeys(env)
    if (!signingPublicKeys) throw new UsageError("Missing: PORTFOLIO_SIGNING_PUBLIC_KEYS\n")
    const inventory = readPrivateJson(env, "PORTFOLIO_CONFIG_INVENTORY_FILE", configInventorySchema)
    lock = await acquireOperationLock(directory)
    const report = await downloadRestoration({
      storage,
      set: values.set,
      directory,
      signingPublicKeys,
      inventory,
    })
    const { manifest, latest } = report
    const lines = [
      `backup downloaded: id=${manifest.id} snapshot_at=${manifest.snapshotAt} erasure_sequence=${manifest.erasureSequence}`,
      `config packages: ${report.configVersions.map((version) => `v${version}`).join(", ")}`,
      `erasure batches: erasures=${report.batches.erasures} hold=${report.batches.hold}`,
      latest === null
        ? "latest erasure batch: none"
        : `latest erasure batch: key=${latest.key} sequence=${latest.sequence} coverage=${latest.coverageAt}`,
      ...report.expired.map((key) => `expired erasure batch, replaced by a newer one: ${key}`),
      ...(report.ignoredHoldObjects > 0
        ? [`hold/ has ${report.ignoredHoldObjects} objects that are not erasure batches`]
        : []),
    ]
    await write(process.stdout, `${lines.join("\n")}\n`)
    for (const { key, blocking } of report.incomplete) {
      const effect = blocking
        ? "newer than the latest complete one or unsigned; the restoration refuses it"
        : "older than the latest complete one"
      await write(process.stderr, `incomplete erasure batch: ${printableName(key)} (${effect})\n`)
      if (blocking) process.exitCode = 1
    }
  } catch (error) {
    if (error instanceof UsageError) await write(process.stderr, `${error.message}${USAGE}`)
    else {
      const cause = describeSafely(error, SAFE_FAILURE_PREFIXES)
      await write(process.stderr, `backup download failed${cause === null ? "" : `: ${cause}`}\n`)
    }
    process.exitCode = 1
  } finally {
    lock?.release()
  }
}

await main()
