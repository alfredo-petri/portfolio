import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { createHash } from "node:crypto"
import { parseArgs } from "node:util"

import { canonicalJson, ed25519PublicKeyFromPrivate, signJson } from "../crypto.ts"
import { fsDurability } from "../durability.ts"
import { erasureObjectKey } from "../erasure-destination.ts"
import { parseErasureEnvelope } from "../formats.ts"
import { acquireOperationLock } from "../lock.ts"
import { appendPrivateLine, ensurePrivateDirectory } from "../private-files.ts"
import {
  RECOMPOSITION_CIPHERTEXT_FILE,
  RECOMPOSITION_REQUEST_FILE,
  recompositionRequestSchema,
} from "../restoration-files.ts"
import { s3StorageFromEnv } from "../s3.ts"
import { describeSafely, INPUT_PREFIXES, S3_PREFIXES, UsageError, write } from "./support.ts"

const USAGE = `Usage: erasure-recompose <--dry-run | --confirm <code>>
Signs the recomposition request prepared by restore-backup recompose, publishes the batch to the
bucket and writes it to the restoration directory.
Required: PORTFOLIO_SIGNING_PRIVATE_KEY, PORTFOLIO_SIGNING_KEY_REF, PORTFOLIO_R2_ENDPOINT,
PORTFOLIO_R2_BUCKET, PORTFOLIO_R2_ACCESS_KEY_ID, PORTFOLIO_R2_SECRET_ACCESS_KEY,
PORTFOLIO_RESTORATION_DIRECTORY and PORTFOLIO_RECOMPOSE_DIRECTORY.
`

const SAFE_FAILURE_PREFIXES = [
  ...INPUT_PREFIXES,
  ...S3_PREFIXES,
  "recomposition ",
  "object storage ",
] as const

const readPrivate = (path: string, label: string): Buffer => {
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    throw new Error(`recomposition ${label} is missing`)
  }
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    throw new Error(`recomposition ${label} is not a private regular file`)
  }
  return readFileSync(path)
}

const requireEnv = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name]
  if (!value) throw new UsageError(`Missing: ${name}\n`)
  return value
}

const sha256Hex = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex")

const main = async (): Promise<void> => {
  process.umask(0o077)
  const env = process.env
  let lock: Awaited<ReturnType<typeof acquireOperationLock>> | undefined
  try {
    let values
    try {
      values = parseArgs({
        options: { "dry-run": { type: "boolean" }, confirm: { type: "string" } },
      }).values
    } catch {
      throw new UsageError()
    }
    const dryRun = values["dry-run"] === true
    const confirm = values.confirm
    if (dryRun === (confirm !== undefined)) throw new UsageError()
    const work = requireEnv(env, "PORTFOLIO_RESTORATION_DIRECTORY")
    const requestDirectory = requireEnv(env, "PORTFOLIO_RECOMPOSE_DIRECTORY")
    const privateKey = requireEnv(env, "PORTFOLIO_SIGNING_PRIVATE_KEY")
    const keyRef = requireEnv(env, "PORTFOLIO_SIGNING_KEY_REF")
    for (const name of ["ENDPOINT", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"]) {
      requireEnv(env, `PORTFOLIO_R2_${name}`)
    }
    const storage = s3StorageFromEnv(env)
    const publicKey = ed25519PublicKeyFromPrivate(privateKey)
    const request = recompositionRequestSchema.parse(
      JSON.parse(
        readPrivate(join(requestDirectory, RECOMPOSITION_REQUEST_FILE), "request").toString("utf8")
      )
    )
    const ciphertext = new Uint8Array(
      readPrivate(join(requestDirectory, RECOMPOSITION_CIPHERTEXT_FILE), "ciphertext")
    )
    if (
      String(ciphertext.byteLength) !== request.ciphertextSize ||
      sha256Hex(ciphertext) !== request.ciphertextSha256
    ) {
      throw new Error("recomposition ciphertext does not match its request")
    }
    const code = sha256Hex(canonicalJson({ version: 1, request, keyRef, publicKey })).slice(0, 12)
    const summary = [
      `recomposition: backup=${request.backupId}`,
      `sequence=${request.sequence} coverage=${request.coverageAt} exported_sequence=${request.exportedSequence} minimum_sequence=${request.minimumSequence} entries=${request.entries} key_ref=${keyRef}`,
    ]
    if (dryRun) {
      await write(
        process.stdout,
        `${summary.join("\n")}\nnothing was changed; to sign and publish: erasure-recompose --confirm ${code}\n`
      )
      return
    }
    if (confirm !== code) {
      throw new Error("recomposition confirmation code does not match this request")
    }
    lock = await acquireOperationLock(work)
    const envelope = parseErasureEnvelope(
      signJson(
        {
          version: 1 as const,
          sequence: request.sequence,
          coverageAt: request.coverageAt,
          ciphertextSha256: request.ciphertextSha256,
          ciphertextSize: request.ciphertextSize,
          keyRef,
        },
        privateKey
      ),
      publicKey,
      ciphertext
    )
    const key = erasureObjectKey(request.coverageAt)
    const target = join(work, "erasures", key)
    ensurePrivateDirectory(join(work, "erasures"))
    ensurePrivateDirectory(target)
    writeFileSync(join(target, "envelope.json"), JSON.stringify(envelope), {
      mode: 0o600,
      flag: "wx",
    })
    writeFileSync(join(target, "ciphertext.age"), ciphertext, { mode: 0o600, flag: "wx" })
    fsDurability.syncFile(join(target, "envelope.json"))
    fsDurability.syncFile(join(target, "ciphertext.age"))
    fsDurability.syncDirectory(target)
    fsDurability.syncDirectory(join(work, "erasures"))
    await storage.putObject(`erasures/${key}/ciphertext.age`, ciphertext, { condition: true })
    await storage.putObject(
      `erasures/${key}/envelope.json`,
      new TextEncoder().encode(JSON.stringify(envelope)),
      { condition: true }
    )
    const stored = parseErasureEnvelope(
      JSON.parse(
        new TextDecoder().decode(await storage.getObject(`erasures/${key}/envelope.json`))
      ),
      publicKey,
      await storage.getObject(`erasures/${key}/ciphertext.age`)
    )
    if (canonicalJson(stored) !== canonicalJson(envelope)) {
      throw new Error("recomposition stored batch differs from the signed one")
    }
    appendPrivateLine(
      work,
      "audit.jsonl",
      {
        kind: "final-export-recomposition",
        minimumSequence: request.minimumSequence,
        exportedSequence: request.exportedSequence,
        recomposedSequence: request.sequence,
        entries: request.entries,
        occurredAt: existsSync(join(requestDirectory, RECOMPOSITION_REQUEST_FILE))
          ? request.occurredAt
          : new Date().toISOString(),
      },
      fsDurability
    )
    await write(
      process.stdout,
      `${summary.join("\n")}\nrecomposed final batch: key=${key} sequence=${request.sequence} coverage=${request.coverageAt}\n`
    )
  } catch (error) {
    if (error instanceof UsageError) {
      await write(process.stderr, `${error.message}${USAGE}`)
    } else {
      const cause = describeSafely(error, SAFE_FAILURE_PREFIXES)
      await write(process.stderr, `recomposition failed${cause === null ? "" : `: ${cause}`}\n`)
    }
    process.exitCode = 1
  } finally {
    lock?.release()
  }
}

await main()
