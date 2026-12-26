import { parseArgs } from "node:util"

import { signRecomposition } from "../recomposition.ts"
import { s3StorageFromEnv } from "../s3.ts"
import {
  describeSafely,
  INPUT_PREFIXES,
  requireEnv,
  S3_PREFIXES,
  UsageError,
  write,
} from "./support.ts"

const USAGE = `Usage: erasure-recompose <--dry-run | --confirm <code>>
Signs and publishes the final batch requested by restore-backup recompose. --confirm takes the code
printed by --dry-run.
An interrupted publication is completed by running it again.
Required: PORTFOLIO_RECOMPOSITION_DIRECTORY (the recompose/ directory of the restoration),
PORTFOLIO_AGE_RECIPIENT, PORTFOLIO_SIGNING_PRIVATE_KEY, PORTFOLIO_SIGNING_KEY_REF, PORTFOLIO_R2_ENDPOINT, PORTFOLIO_R2_BUCKET,
PORTFOLIO_R2_ACCESS_KEY_ID and PORTFOLIO_R2_SECRET_ACCESS_KEY.
`

const SAFE_FAILURE_PREFIXES = [
  ...INPUT_PREFIXES,
  ...S3_PREFIXES,
  "age encryption failed",
  "erasure envelope ",
  "recomposition ",
] as const

const main = async (): Promise<void> => {
  process.umask(0o077)
  const env = process.env
  try {
    let values
    try {
      values = parseArgs({
        options: { "dry-run": { type: "boolean" }, confirm: { type: "string" } },
      }).values
    } catch {
      throw new UsageError()
    }
    const { confirm } = values
    if ((values["dry-run"] === true) === (confirm !== undefined)) throw new UsageError()
    for (const name of ["ENDPOINT", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"]) {
      requireEnv(env, `PORTFOLIO_R2_${name}`)
    }
    const result = await signRecomposition({
      requestDirectory: requireEnv(env, "PORTFOLIO_RECOMPOSITION_DIRECTORY"),
      storage: s3StorageFromEnv(env),
      target: { endpoint: env.PORTFOLIO_R2_ENDPOINT!, bucket: env.PORTFOLIO_R2_BUCKET! },
      signingPrivateKey: requireEnv(env, "PORTFOLIO_SIGNING_PRIVATE_KEY"),
      keyRef: requireEnv(env, "PORTFOLIO_SIGNING_KEY_REF"),
      ageRecipient: requireEnv(env, "PORTFOLIO_AGE_RECIPIENT"),
      // This job has no database; the instant only dates its own audit.
      clock: { now: async () => new Date() },
      ...(confirm === undefined ? {} : { confirmationCode: confirm }),
    })
    const outcome = result.executed
      ? `final batch published: key=${result.key}\nDownload it with fetch-backup and name it as finalBatch in the authorization.`
      : `nothing was changed; to sign and publish: erasure-recompose --confirm ${result.confirmationCode}`
    await write(process.stdout, `${[...result.summary, outcome].join("\n")}\n`)
  } catch (error) {
    if (error instanceof UsageError) await write(process.stderr, `${error.message}${USAGE}`)
    else {
      const cause = describeSafely(error, SAFE_FAILURE_PREFIXES)
      await write(process.stderr, `recomposition failed${cause === null ? "" : `: ${cause}`}\n`)
    }
    process.exitCode = 1
  }
}

await main()
