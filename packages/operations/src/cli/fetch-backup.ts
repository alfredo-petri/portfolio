import { parseArgs } from "node:util"

import {
  countRemoteBatches,
  describeStored,
  downloadRestoration,
  listRemoteBackupSets,
} from "../backup-download.ts"
import { acquireOperationLock } from "../lock.ts"
import { setAsideBatch } from "../rejected-batches.ts"
import { configInventorySchema, restorationPaths } from "../restoration-files.ts"
import { s3StorageFromEnv, type S3ObjectStorage } from "../s3.ts"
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

const USAGE = `Usage: fetch-backup --list | --set <daily|weekly|monthly>/<period> | --set hold/<path>
       fetch-backup --set local/<id> [--offline]
       fetch-backup --set-aside <erasures|hold|local>/<key> <--dry-run | --confirm <code>>
  --list       shows the backups and how many complete erasure batches the storage has
  --set        downloads and verifies one backup, its config packages and every erasure batch.
               hold/<path> is a copy of the owner that has a backup-manifest.json; local/<id> is
               the backup of a host that is already in backup/, which is only verified
  --offline    only with local/<id>: checks it without asking the storage. The packages of config/ and
               the batches must be there. It authorizes nothing, and a storage that does not answer
               is not a total loss: load still asks for the final export or for the owner
  --set-aside  takes out of the union a batch that is damaged and that nothing repairs, or an intact one
               when another version of it that verifies stays. Also for local/<key>. It gives no coverage
Required: PORTFOLIO_R2_ENDPOINT, PORTFOLIO_R2_BUCKET, PORTFOLIO_R2_ACCESS_KEY_ID and
PORTFOLIO_R2_SECRET_ACCESS_KEY of a read-only token and, except for --list, PORTFOLIO_RESTORATION_DIRECTORY and
PORTFOLIO_SIGNING_PUBLIC_KEYS. --set also needs PORTFOLIO_CONFIG_INVENTORY_FILE, and reads the batches
that the local backups left in PORTFOLIO_HOST_ERASURE_DIRECTORY. Only --offline needs none of
PORTFOLIO_R2_*: --set-aside always asks for them, because the code is tied to the bucket, and looks
there for an intact copy of a damaged batch of erasures/ or hold/.
`

const SAFE_FAILURE_PREFIXES = [
  ...INPUT_PREFIXES,
  ...S3_PREFIXES,
  "backup file ",
  "backup manifest ",
  "backup set ",
  "config package ",
  "erasure batch ",
  "erasure object ",
  "host erasure directory ",
  "local backup ",
  "manifest signing key ",
  "remote backup ",
  "the working directory already holds another backup",
] as const

const refuseRequest = async (): Promise<never> => {
  throw new Error("object storage must not be used with --offline")
}
const withoutStorage: S3ObjectStorage = {
  putObject: refuseRequest,
  getObject: refuseRequest,
  listKeys: refuseRequest,
}

const main = async (): Promise<void> => {
  process.umask(0o077)
  const env = process.env
  let lock: Awaited<ReturnType<typeof acquireOperationLock>> | undefined
  try {
    let values
    try {
      values = parseArgs({
        options: {
          list: { type: "boolean" },
          set: { type: "string" },
          "set-aside": { type: "string" },
          "dry-run": { type: "boolean" },
          confirm: { type: "string" },
          offline: { type: "boolean" },
        },
      }).values
    } catch {
      throw new UsageError()
    }
    const { list, set, "set-aside": setAside, "dry-run": dryRun, confirm, offline } = values
    const chosen = [list === true, set !== undefined, setAside !== undefined].filter(Boolean).length
    const confirmed = (dryRun === true) !== (confirm !== undefined)
    const plain = dryRun !== true && confirm === undefined
    if (chosen !== 1 || (setAside === undefined ? !plain : !confirmed)) throw new UsageError()
    if (offline === true && set === undefined) throw new UsageError()
    for (const name of ["ENDPOINT", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"]) {
      if (offline !== true) requireEnv(env, `PORTFOLIO_R2_${name}`)
    }
    const storage = offline === true ? withoutStorage : s3StorageFromEnv(env)
    if (list === true) {
      const sets = await listRemoteBackupSets(storage)
      const { erasures, hold } = await countRemoteBatches(storage)
      const counts = `batches in the storage: erasures=${erasures} hold=${hold}`
      await write(
        process.stdout,
        `${[...(sets.length === 0 ? ["backup sets in the storage: none"] : sets), counts].join("\n")}\n`
      )
      return
    }
    const directory = requireEnv(env, "PORTFOLIO_RESTORATION_DIRECTORY")
    const signingPublicKeys = readSigningPublicKeys(env)
    if (!signingPublicKeys) throw new UsageError("Missing: PORTFOLIO_SIGNING_PUBLIC_KEYS\n")
    if (setAside !== undefined) {
      const result = await setAsideBatch({
        storage,
        target: { endpoint: env.PORTFOLIO_R2_ENDPOINT!, bucket: env.PORTFOLIO_R2_BUCKET! },
        directory,
        name: setAside,
        signingPublicKeys,
        ...(confirm === undefined ? {} : { confirmationCode: confirm }),
      })
      const outcome = result.executed
        ? "batch set aside; its files are in rejected/"
        : `nothing was changed; to execute: fetch-backup --set-aside ${setAside} --confirm ${result.confirmationCode}`
      await write(process.stdout, `${[...result.summary, outcome].join("\n")}\n`)
      return
    }
    const inventory = readPrivateJson(env, "PORTFOLIO_CONFIG_INVENTORY_FILE", configInventorySchema)
    lock = await acquireOperationLock(restorationPaths(directory).state)
    const report = await downloadRestoration({
      storage,
      set: set!,
      directory,
      signingPublicKeys,
      inventory,
      hostBatches: env.PORTFOLIO_HOST_ERASURE_DIRECTORY || undefined,
      offline: offline === true,
    })
    const { manifest, latest } = report
    const lines = [
      `backup downloaded: id=${manifest.id} snapshot_at=${manifest.snapshotAt} erasure_sequence=${manifest.erasureSequence}`,
      `config packages: ${report.configVersions.map((version) => `v${version}`).join(", ")}`,
      `erasure batches: erasures=${report.batches.erasures} hold=${report.batches.hold}`,
      `erasure batches of this host: local=${report.batches.local}`,
      ...(offline === true
        ? ["the storage was not asked: nothing proves that these are all the batches"]
        : []),
      latest === null
        ? "latest erasure batch: none"
        : `latest erasure batch: key=${latest.key} sequence=${latest.sequence} coverage=${latest.coverageAt}`,
      ...report.expired.map((key) => `expired erasure batch, replaced by a newer one: ${key}`),
      ...(report.stored === null ? [] : describeStored(report)),
      ...(report.ignoredHoldObjects > 0
        ? [`hold/ has ${report.ignoredHoldObjects} objects that are not erasure batches`]
        : []),
    ]
    await write(process.stdout, `${lines.join("\n")}\n`)
    for (const { key, blocking, reason, place } of report.incomplete) {
      const where = place === undefined ? "" : ` at ${printableName(place)}`
      const effect =
        reason === "lost"
          ? `it had a signed envelope${where} and lost a part or was damaged, and nothing proves that it expired; the restoration refuses it`
          : blocking
            ? "newer than the latest complete one; the restoration refuses it"
            : "an upload that stopped, older than the latest complete one"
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
