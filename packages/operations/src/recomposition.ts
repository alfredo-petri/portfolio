import { createHash } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { z } from "zod"

import { toUtcTimestamp, type Clock } from "./clock.ts"
import {
  ageRecipientOf,
  canonicalJson,
  ed25519PublicKeyFromPrivate,
  encryptAge,
  signJson,
} from "./crypto.ts"
import { fsDurability } from "./durability.ts"
import {
  createS3ErasureDestination,
  verifyStoredErasureBatch,
  type ErasureBatch,
} from "./erasure-destination.ts"
import { directoryIdentity } from "./filesystem-isolation.ts"
import { decimalSchema, parseErasureEnvelope, sha256Schema, utcTimestampSchema } from "./formats.ts"
import { acquireOperationLock } from "./lock.ts"
import { appendPrivateLine, writePrivateFile, writePrivateJson } from "./private-files.ts"
import { planFinalRecomposition, type FinalRecompositionOptions } from "./restoration.ts"
import type { S3ObjectStorage } from "./s3.ts"

const REQUEST_FILE = "request.json"
const CIPHERTEXT_FILE = "ciphertext.age"
const AUDIT_FILE = "audit.jsonl"

// Written by the restoration job, which has the age identity of the owner but not the signing key.
// The job that has the signing key only reads this request and its ciphertext.
const requestSchema = z.strictObject({
  version: z.literal(1),
  backupId: z.string().min(1),
  sequence: decimalSchema,
  coverageAt: utcTimestampSchema,
  exportedSequence: decimalSchema,
  minimumSequence: decimalSchema,
  entries: z.number().int().positive(),
  entriesSha256: sha256Schema,
  ciphertextSha256: sha256Schema,
  ciphertextSize: decimalSchema,
  requestedAt: utcTimestampSchema,
})

type RecompositionRequest = z.infer<typeof requestSchema>

const sha256 = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex")
const codeOf = (plan: unknown): string => sha256(canonicalJson(plan)).slice(0, 12)

const summarize = (
  request: Pick<
    RecompositionRequest,
    | "backupId"
    | "sequence"
    | "coverageAt"
    | "exportedSequence"
    | "minimumSequence"
    | "entries"
    | "entriesSha256"
  >
): string[] => [
  `recomposition: backup=${request.backupId}`,
  `union: sequence=${request.sequence} coverage=${request.coverageAt} entries=${request.entries} sha256=${request.entriesSha256}`,
  `regressed export: sequence=${request.exportedSequence} required=${request.minimumSequence}`,
]

export type RecompositionStep = {
  summary: string[]
  confirmationCode: string
  executed: boolean
}

export type RequestRecompositionOptions = {
  directory: string
  // Shared with the job that has the signing key; nothing else of the working directory is.
  requestDirectory: string
  bundle: FinalRecompositionOptions
  confirmationCode?: string
}

// First half, without the signing key: unites the regressed export with every valid batch. Nothing
// is written without the code of the same plan. A repeated request replaces the previous one.
export const requestRecomposition = async ({
  directory,
  requestDirectory,
  bundle,
  confirmationCode,
}: RequestRecompositionOptions): Promise<RecompositionStep> => {
  const lock = await acquireOperationLock(directory)
  try {
    const plan = await planFinalRecomposition(bundle)
    if (plan === null) {
      throw new Error("recomposition is not needed: the final export is not behind the batches")
    }
    const content = {
      version: 1 as const,
      backupId: plan.manifestId,
      sequence: plan.sequence,
      coverageAt: plan.coverageAt,
      exportedSequence: plan.exportedSequence,
      minimumSequence: plan.minimumSequence,
      entries: plan.entries.length,
      entriesSha256: sha256(canonicalJson(plan.entries)),
    }
    const summary = summarize(content)
    const { dev, ino, birthtime } = directoryIdentity(directory)!
    const code = codeOf({
      version: 1,
      action: "recomposition.request",
      directory: { path: directory, dev, ino, birthtime },
      authorization: bundle.authorization,
      stoppedAt: toUtcTimestamp(bundle.source.stoppedAt),
      finalEnvelope: plan.finalEnvelope,
      erasuresDigest: plan.erasuresDigest,
      content,
      summary,
    })
    if (confirmationCode === undefined) return { summary, confirmationCode: code, executed: false }
    if (confirmationCode !== code) {
      throw new Error("recomposition confirmation code does not match; run --dry-run again")
    }
    const ciphertext = await encryptAge(
      new TextEncoder().encode(JSON.stringify({ version: 1, entries: plan.entries })),
      await ageRecipientOf(bundle.ageIdentity)
    )
    const requestedAt = toUtcTimestamp(await bundle.clock.now())
    const request = requestSchema.parse({
      ...content,
      ciphertextSha256: sha256(ciphertext),
      ciphertextSize: String(ciphertext.byteLength),
      requestedAt,
    })
    // The signing job locks only the directory it can see.
    const requestLock = await acquireOperationLock(requestDirectory)
    try {
      writePrivateFile(requestDirectory, CIPHERTEXT_FILE, ciphertext, fsDurability)
      writePrivateJson(requestDirectory, REQUEST_FILE, request, fsDurability)
    } finally {
      requestLock.release()
    }
    appendPrivateLine(
      directory,
      AUDIT_FILE,
      {
        action: "restoration.recompose",
        backupId: plan.manifestId,
        exportedSequence: plan.exportedSequence,
        minimumSequence: plan.minimumSequence,
        recomposedSequence: plan.sequence,
        ciphertextSha256: request.ciphertextSha256,
        result: "requested",
        occurredAt: requestedAt,
      },
      fsDurability
    )
    return { summary, confirmationCode: code, executed: true }
  } finally {
    lock.release()
  }
}

const readRequest = (
  directory: string
): { request: RecompositionRequest; ciphertext: Uint8Array } => {
  const read = (name: string): Buffer => {
    const path = join(directory, name)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat === undefined) throw new Error("recomposition request is missing")
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
      throw new Error("recomposition request is not a private regular file")
    }
    return readFileSync(path)
  }
  const ciphertext = new Uint8Array(read(CIPHERTEXT_FILE))
  let request: RecompositionRequest
  try {
    request = requestSchema.parse(JSON.parse(read(REQUEST_FILE).toString("utf8")))
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("recomposition ")) throw error
    throw new Error("recomposition request is invalid")
  }
  if (
    String(ciphertext.byteLength) !== request.ciphertextSize ||
    sha256(ciphertext) !== request.ciphertextSha256 ||
    BigInt(request.sequence) < BigInt(request.minimumSequence) ||
    BigInt(request.exportedSequence) >= BigInt(request.minimumSequence)
  ) {
    throw new Error("recomposition request does not match its content")
  }
  return { request, ciphertext }
}

export type SignRecompositionOptions = {
  requestDirectory: string
  storage: S3ObjectStorage
  // Where the batch is published; part of the plan, because another bucket has another effect.
  target: { endpoint: string; bucket: string }
  signingPrivateKey: string
  keyRef: string
  clock: Clock
  confirmationCode?: string
}

// Second half, in the job that has the signing key and no age identity: it signs and publishes
// exactly the ciphertext covered by its own code. The restoration downloads the batch and still
// checks it against every other one.
export const signRecomposition = async ({
  requestDirectory,
  storage,
  target,
  signingPrivateKey,
  keyRef,
  clock,
  confirmationCode,
}: SignRecompositionOptions): Promise<RecompositionStep & { key: string | null }> => {
  const lock = await acquireOperationLock(requestDirectory)
  try {
    const { request, ciphertext } = readRequest(requestDirectory)
    const signingPublicKey = ed25519PublicKeyFromPrivate(signingPrivateKey)
    const summary = [...summarize(request), `publish: bucket=${target.bucket} key_ref=${keyRef}`]
    const { dev, ino, birthtime } = directoryIdentity(requestDirectory)!
    const code = codeOf({
      version: 1,
      action: "recomposition.sign",
      directory: { path: requestDirectory, dev, ino, birthtime },
      target,
      request,
      keyRef,
      signingPublicKey,
      summary,
    })
    if (confirmationCode === undefined) {
      return { summary, confirmationCode: code, executed: false, key: null }
    }
    if (confirmationCode !== code) {
      throw new Error("recomposition confirmation code does not match; run --dry-run again")
    }
    const batch: ErasureBatch = {
      ciphertext,
      envelope: parseErasureEnvelope(
        signJson(
          {
            version: 1 as const,
            sequence: request.sequence,
            coverageAt: request.coverageAt,
            ciphertextSha256: request.ciphertextSha256,
            ciphertextSize: request.ciphertextSize,
            keyRef,
          },
          signingPrivateKey
        ),
        signingPublicKey,
        ciphertext
      ),
    }
    const audit = async (result: "started" | "completed", key?: string): Promise<void> =>
      appendPrivateLine(
        requestDirectory,
        AUDIT_FILE,
        {
          action: "erasure.recompose",
          ...request,
          keyRef,
          ...(key === undefined ? {} : { key }),
          result,
          occurredAt: toUtcTimestamp(await clock.now()),
        },
        fsDurability
      )
    await audit("started")
    const destination = createS3ErasureDestination(storage)
    const { key } = await destination.write(batch)
    const stored = await verifyStoredErasureBatch({ destination, key, signingPublicKey })
    if (canonicalJson(stored) !== canonicalJson(batch.envelope)) {
      throw new Error("recomposition batch in the storage differs from the signed one")
    }
    await audit("completed", key)
    return { summary, confirmationCode: code, executed: true, key }
  } finally {
    lock.release()
  }
}
