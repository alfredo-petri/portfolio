import { parseArgs } from "node:util"

import { join } from "node:path"

import {
  markDeployValidated,
  markObservationClosed,
  verifyLocalBackup,
} from "../local-retention.ts"
import { acquireOperationLock, describeOperationLockFailure } from "../lock.ts"
import { readSigningPublicKeys } from "../signing-keys.ts"

const USAGE =
  'Usage: PORTFOLIO_BACKUP_DIRECTORY=... PORTFOLIO_SIGNING_PUBLIC_KEYS=\'{"keyRef":"publicKey"}\' mark-pre-migration --backup-id <id> [--deploy-validated] [--observation-closed]\n'

const write = (stream: NodeJS.WriteStream, text: string): Promise<void> =>
  new Promise((resolve) => {
    stream.write(text, () => resolve())
  })

const main = async (): Promise<void> => {
  process.umask(0o077)
  const env = process.env
  const signingPublicKeys = readSigningPublicKeys(env)
  if (!env.PORTFOLIO_BACKUP_DIRECTORY || !signingPublicKeys) {
    await write(process.stderr, USAGE)
    process.exitCode = 1
    return
  }
  let values: {
    "backup-id"?: string
    "deploy-validated"?: boolean
    "observation-closed"?: boolean
  }
  try {
    values = parseArgs({
      options: {
        "backup-id": { type: "string" },
        "deploy-validated": { type: "boolean" },
        "observation-closed": { type: "boolean" },
      },
    }).values
  } catch {
    await write(process.stderr, USAGE)
    process.exitCode = 1
    return
  }
  const backupId = values["backup-id"]
  const deployValidated = values["deploy-validated"] === true
  const observationClosed = values["observation-closed"] === true
  if (
    !backupId ||
    !/^[A-Za-z0-9-]{1,128}$/.test(backupId) ||
    backupId.includes("..") ||
    (!deployValidated && !observationClosed)
  ) {
    await write(process.stderr, USAGE)
    process.exitCode = 1
    return
  }
  let lock: Awaited<ReturnType<typeof acquireOperationLock>> | undefined
  try {
    const directory = join(env.PORTFOLIO_BACKUP_DIRECTORY, backupId)
    lock = await acquireOperationLock(env.PORTFOLIO_BACKUP_DIRECTORY)
    const manifest = await verifyLocalBackup({ directory, signingPublicKeys })
    if (manifest.kind !== "pre-migration") throw new Error("not a pre-migration backup")
    if (deployValidated) markDeployValidated(directory)
    if (observationClosed) markObservationClosed(directory)
    await write(process.stdout, `pre-migration state updated: ${backupId}\n`)
    process.exitCode = 0
  } catch (error) {
    const cause = describeOperationLockFailure(error)
    await write(
      process.stderr,
      cause === null ? "pre-migration state failed\n" : `pre-migration state failed: ${cause}\n`
    )
    process.exitCode = 1
  } finally {
    lock?.release()
  }
}

await main()
