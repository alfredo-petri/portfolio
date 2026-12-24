import { lstatSync, readFileSync } from "node:fs"

import { uploadConfigPackage } from "../config-package.ts"
import { s3StorageFromEnv } from "../s3.ts"

const REQUIRED_ENV = [
  "PORTFOLIO_CONFIG_PAYLOAD_FILE",
  "PORTFOLIO_AGE_RECIPIENT",
  "PORTFOLIO_R2_ENDPOINT",
  "PORTFOLIO_R2_BUCKET",
  "PORTFOLIO_R2_ACCESS_KEY_ID",
  "PORTFOLIO_R2_SECRET_ACCESS_KEY",
] as const

const USAGE = `upload-config: ${REQUIRED_ENV.join(", ")} are required.\n`

const SAFE_FAILURE_PREFIXES = [
  "config payload file is not a private regular file",
  "config package version already exists",
  "config package ",
  "config version must be a positive integer",
  "age encryption failed",
  "stored config package differs from the encrypted package",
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
  return "config package failed"
}

const write = (stream: NodeJS.WriteStream, text: string): Promise<void> =>
  new Promise((resolve) => {
    stream.write(text, () => resolve())
  })

const readPayload = (path: string): unknown => {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    throw new Error("config payload file is not a private regular file")
  }
  const text = readFileSync(path, "utf8")
  return JSON.parse(text) as unknown
}

const main = async (): Promise<void> => {
  process.umask(0o077)
  const env = process.env
  if (REQUIRED_ENV.some((name) => !env[name])) {
    await write(process.stderr, USAGE)
    process.exitCode = 1
    return
  }
  try {
    const storage = s3StorageFromEnv(env)
    let payload: unknown
    try {
      payload = readPayload(env.PORTFOLIO_CONFIG_PAYLOAD_FILE!)
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "config payload file is not a private regular file"
      ) {
        throw error
      }
      throw new Error("config package failed")
    }
    const result = await uploadConfigPackage({
      storage,
      payload,
      ageRecipient: env.PORTFOLIO_AGE_RECIPIENT!,
    })
    await write(
      process.stdout,
      `config package published: version=${result.version} sha256=${result.sha256} size=${result.size} status=${result.status}\n`
    )
    process.exitCode = 0
  } catch (error) {
    const cause = describeFailure(error)
    await write(
      process.stderr,
      cause === "config package failed"
        ? "config package failed\n"
        : `config package failed: ${cause}\n`
    )
    process.exitCode = 1
  }
}

await main()
