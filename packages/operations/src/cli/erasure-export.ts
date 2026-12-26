import pg from "pg"

import { canonicalJson, ed25519PublicKeyFromPrivate } from "../crypto.ts"
import { PostgresClock } from "../clock.ts"
import { createS3ErasureDestination, verifyStoredErasureBatch } from "../erasure-destination.ts"
import { runErasureExportCycle } from "../erasure-export.ts"
import { s3StorageFromEnv } from "../s3.ts"

const REQUIRED_ENV = [
  "DATABASE_URL",
  "PORTFOLIO_AGE_RECIPIENT",
  "PORTFOLIO_SIGNING_PRIVATE_KEY",
  "PORTFOLIO_SIGNING_KEY_REF",
  "PORTFOLIO_R2_ENDPOINT",
  "PORTFOLIO_R2_BUCKET",
  "PORTFOLIO_R2_ACCESS_KEY_ID",
  "PORTFOLIO_R2_SECRET_ACCESS_KEY",
] as const

const USAGE = `erasure-export: ${REQUIRED_ENV.join(", ")} are required.\n`

const SAFE_FAILURE_PREFIXES = [
  "age encryption failed",
  "erasure export coverage precedes the snapshot",
  "erasure envelope ",
  "erasure export was published without ",
  "erasure operation ",
  "persisted erasure batch differs from the exported one",
  "erasure batch payload is not valid JSON",
  "object storage ",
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
  return "erasure export failed"
}

const write = (stream: NodeJS.WriteStream, text: string): Promise<void> =>
  new Promise((resolve) => {
    stream.write(text, () => resolve())
  })

const main = async (): Promise<void> => {
  process.umask(0o077)
  const env = process.env
  if (REQUIRED_ENV.some((name) => !env[name])) {
    await write(process.stderr, USAGE)
    process.exitCode = 1
    return
  }
  let storage
  try {
    storage = s3StorageFromEnv(env)
  } catch (error) {
    await write(process.stderr, `erasure export failed: ${describeFailure(error)}\n`)
    process.exitCode = 1
    return
  }
  const destination = createS3ErasureDestination(storage)
  const signingPublicKey = ed25519PublicKeyFromPrivate(env.PORTFOLIO_SIGNING_PRIVATE_KEY!)
  const client = new pg.Client({
    connectionString: env.DATABASE_URL!,
    connectionTimeoutMillis: 5_000,
  })
  client.on("error", () => undefined)
  try {
    await client.connect()
    let publishedKey = ""
    const batch = await runErasureExportCycle({
      connectionString: env.DATABASE_URL!,
      clock: new PostgresClock(client),
      ageRecipient: env.PORTFOLIO_AGE_RECIPIENT!,
      signingPrivateKey: env.PORTFOLIO_SIGNING_PRIVATE_KEY!,
      keyRef: env.PORTFOLIO_SIGNING_KEY_REF!,
      publish: async (exported) => {
        const stored = await destination.write(exported)
        publishedKey = stored.key
        const envelope = await verifyStoredErasureBatch({
          destination,
          key: stored.key,
          signingPublicKey,
        })
        if (canonicalJson(envelope) !== canonicalJson(exported.envelope)) {
          throw new Error("persisted erasure batch differs from the exported one")
        }
      },
    })
    await write(
      process.stdout,
      `erasure export completed: sequence=${batch.envelope.sequence} coverage=${batch.envelope.coverageAt} key=${publishedKey}\n`
    )
    process.exitCode = 0
  } catch (error) {
    const cause = describeFailure(error)
    await write(
      process.stderr,
      cause === "erasure export failed"
        ? "erasure export failed\n"
        : `erasure export failed: ${cause}\n`
    )
    process.exitCode = 1
  } finally {
    await client.end().catch(() => undefined)
  }
}

await main()
