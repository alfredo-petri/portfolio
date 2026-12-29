import { createHash } from "node:crypto"
import { lstatSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"

import { z } from "zod"

import { requireComparedBatches } from "./batch-acquisition.ts"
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
  newErasureBatchKey,
  verifyStoredErasureBatch,
} from "./erasure-destination.ts"
import { directoryIdentity } from "./filesystem-isolation.ts"
import {
  decimalSchema,
  erasureEntrySchema,
  erasureEnvelopeSchema,
  parseErasureEnvelope,
  sha256Schema,
  utcTimestampSchema,
} from "./formats.ts"
import { acquireOperationLock } from "./lock.ts"
import { appendPrivateLine, writePrivateJson } from "./private-files.ts"
import { restorationPaths } from "./restoration-files.ts"
import { planFinalRecomposition, type FinalRecompositionOptions } from "./restoration.ts"
import { isObjectConflictError, type S3ObjectStorage } from "./s3.ts"

const REQUEST_FILE = "request.json"
const SIGNED_FILE = "signed.json"
const AUDIT_FILE = "audit.jsonl"

const contentSchema = z.strictObject({
  version: z.literal(1),
  backupId: z.string().min(1),
  sequence: decimalSchema,
  coverageAt: utcTimestampSchema,
  exportedSequence: decimalSchema,
  minimumSequence: decimalSchema,
  // Public key of the owner who confirmed the union. The batch is encrypted to this key only.
  ageRecipient: z.string().min(1),
  entriesSha256: sha256Schema,
})

// Written by the restoration job, which has the age identity of the owner but not the signing key.
// The job that has the signing key reads only this request. The entries are identifiers, instants
// and states, without personal data, so it can check and encrypt them itself.
const requestSchema = contentSchema.extend({
  entries: z.array(erasureEntrySchema).min(1),
  requestedAt: utcTimestampSchema,
})
type RecompositionRequest = z.infer<typeof requestSchema>

// The exact batch, recorded before the first upload: an interrupted publication is completed with
// the same name and bytes instead of leaving half a batch behind and starting another one.
const signedSchema = z.strictObject({
  version: z.literal(1),
  key: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/),
  request: sha256Schema,
  target: z.strictObject({ endpoint: z.string(), bucket: z.string() }),
  envelope: erasureEnvelopeSchema,
  ciphertext: z.base64(),
  publishedAt: utcTimestampSchema.nullable(),
})
type SignedBatch = z.infer<typeof signedSchema>

const sha256 = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex")
const codeOf = (plan: unknown): string => sha256(canonicalJson(plan)).slice(0, 12)
const contentOf = (request: RecompositionRequest): z.infer<typeof contentSchema> => {
  const { entries: _entries, requestedAt: _requestedAt, ...content } = request
  return content
}

const summarize = (request: RecompositionRequest): string[] => [
  `recomposition: backup=${request.backupId}`,
  `union: sequence=${request.sequence} coverage=${request.coverageAt} entries=${request.entries.length} sha256=${request.entriesSha256}`,
  `regressed export: sequence=${request.exportedSequence} required=${request.minimumSequence}`,
  `owner key: ${request.ageRecipient}`,
]

const readPrivateJson = <T>(directory: string, name: string, schema: z.ZodType<T>): T | null => {
  const path = join(directory, name)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat === undefined) return null
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new Error("recomposition request is not a private regular file")
  }
  try {
    return schema.parse(JSON.parse(readFileSync(path, "utf8")))
  } catch {
    throw new Error("recomposition request is invalid")
  }
}

export type RecompositionStep = {
  summary: string[]
  confirmationCode: string
  executed: boolean
}

export type RequestRecompositionOptions = {
  directory: string
  bundle: FinalRecompositionOptions
  confirmationCode?: string
}

// First half, without the signing key: unites the regressed export with every valid batch. Nothing
// is written without the code of the same plan.
export const requestRecomposition = async ({
  directory,
  bundle,
  confirmationCode,
}: RequestRecompositionOptions): Promise<RecompositionStep> => {
  const { state, recompose } = restorationPaths(directory)
  const lock = await acquireOperationLock(state)
  try {
    requireComparedBatches(directory)
    const plan = await planFinalRecomposition(bundle)
    if (plan === null) {
      throw new Error("recomposition is not needed: the final export is not behind the batches")
    }
    const request: RecompositionRequest = {
      version: 1,
      backupId: plan.manifestId,
      sequence: plan.sequence,
      coverageAt: plan.coverageAt,
      exportedSequence: plan.exportedSequence,
      minimumSequence: plan.minimumSequence,
      ageRecipient: await ageRecipientOf(bundle.ageIdentity),
      entriesSha256: sha256(canonicalJson(plan.entries)),
      entries: plan.entries,
      requestedAt: toUtcTimestamp(await bundle.clock.now()),
    }
    const content = contentOf(request)
    const summary = [
      ...summarize(request),
      ...plan.conflicts.map(
        ({ kind, operationId }) => `conflict: ${kind} operation=${operationId}`
      ),
    ]
    const { dev, ino, birthtime } = directoryIdentity(state)!
    const code = codeOf({
      version: 1,
      action: "recomposition.request",
      directory: { path: state, dev, ino, birthtime },
      signingPublicKeys: bundle.signingPublicKeys,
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
    // The signing job locks only the directory it can see.
    const requestLock = await acquireOperationLock(recompose)
    try {
      const signed = readPrivateJson(recompose, SIGNED_FILE, signedSchema)
      if (signed !== null && signed.request !== sha256(canonicalJson(content))) {
        // Its first object may already be in the storage, where nothing removes it.
        if (signed.publishedAt === null) {
          throw new Error(
            "recomposition of another union is half published; run erasure-recompose again to complete it"
          )
        }
        rmSync(join(recompose, SIGNED_FILE))
      }
      writePrivateJson(recompose, REQUEST_FILE, requestSchema.parse(request), fsDurability)
    } finally {
      requestLock.release()
    }
    appendPrivateLine(
      state,
      AUDIT_FILE,
      {
        action: "restoration.recompose",
        ...content,
        result: "requested",
        occurredAt: request.requestedAt,
      },
      fsDurability
    )
    return { summary, confirmationCode: code, executed: true }
  } finally {
    lock.release()
  }
}

const readRequest = (directory: string): RecompositionRequest => {
  const request = readPrivateJson(directory, REQUEST_FILE, requestSchema)
  if (request === null) throw new Error("recomposition request is missing")
  const highest = request.entries.reduce(
    (max, { sequence }) => (BigInt(sequence) > max ? BigInt(sequence) : max),
    0n
  )
  if (
    sha256(canonicalJson(request.entries)) !== request.entriesSha256 ||
    highest !== BigInt(request.sequence) ||
    highest < BigInt(request.minimumSequence) ||
    BigInt(request.exportedSequence) >= BigInt(request.minimumSequence)
  ) {
    throw new Error("recomposition request does not match its content")
  }
  return request
}

// Conditional upload that accepts an object left by an earlier attempt only when it is the same.
const putOnce = async (storage: S3ObjectStorage, key: string, bytes: Uint8Array): Promise<void> => {
  try {
    await storage.putObject(key, bytes, { condition: true })
  } catch (error) {
    if (!isObjectConflictError(error)) throw error
    if (Buffer.compare(await storage.getObject(key), bytes) !== 0) {
      throw new Error("recomposition found another object under the name of its batch")
    }
  }
}

export type SignRecompositionOptions = {
  requestDirectory: string
  storage: S3ObjectStorage
  // Where the batch is published; part of the plan, because another bucket has another effect.
  target: { endpoint: string; bucket: string }
  signingPrivateKey: string
  keyRef: string
  // Key of the owner known by this job, the same one that every export uses.
  ageRecipient: string
  clock: Clock
  confirmationCode?: string
}

// Second half, in the job that has the signing key and no age identity. It cannot decrypt a batch to
// check it, so it accepts none: it encrypts the confirmed entries itself, to the key of the owner
// that it already knows, and refuses a request made for any other.
export const signRecomposition = async ({
  requestDirectory,
  storage,
  target,
  signingPrivateKey,
  keyRef,
  ageRecipient,
  clock,
  confirmationCode,
}: SignRecompositionOptions): Promise<RecompositionStep & { key: string | null }> => {
  const lock = await acquireOperationLock(requestDirectory)
  try {
    const request = readRequest(requestDirectory)
    if (request.ageRecipient !== ageRecipient) {
      throw new Error(
        "recomposition request is for another owner key; the batch would be unreadable"
      )
    }
    const signingPublicKey = ed25519PublicKeyFromPrivate(signingPrivateKey)
    const contentSha256 = sha256(canonicalJson(contentOf(request)))
    const previous = readPrivateJson(requestDirectory, SIGNED_FILE, signedSchema)
    // An attempt for the same union and place is completed, whatever stopped it.
    const resumed =
      previous !== null &&
      previous.request === contentSha256 &&
      canonicalJson(previous.target) === canonicalJson(target) &&
      previous.envelope.keyRef === keyRef
        ? previous
        : null
    if (previous !== null && resumed === null && previous.publishedAt === null) {
      throw new Error(
        "recomposition is half published to another place or with another key; complete it first"
      )
    }
    const summary = [
      ...summarize(request),
      `publish: bucket=${target.bucket} key_ref=${keyRef}${resumed === null ? "" : ` resuming=${resumed.key}`}`,
    ]
    const { dev, ino, birthtime } = directoryIdentity(requestDirectory)!
    const code = codeOf({
      version: 1,
      action: "recomposition.sign",
      directory: { path: requestDirectory, dev, ino, birthtime },
      target,
      request,
      resumed: resumed?.key ?? null,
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
    const save = (batch: SignedBatch): void =>
      writePrivateJson(requestDirectory, SIGNED_FILE, batch, fsDurability)
    const sign = async (): Promise<SignedBatch> => {
      const ciphertext = await encryptAge(
        new TextEncoder().encode(JSON.stringify({ version: 1, entries: request.entries })),
        ageRecipient
      )
      const envelope = signJson(
        {
          version: 1 as const,
          sequence: request.sequence,
          coverageAt: request.coverageAt,
          ciphertextSha256: sha256(ciphertext),
          ciphertextSize: String(ciphertext.byteLength),
          keyRef,
        },
        signingPrivateKey
      )
      const batch: SignedBatch = {
        version: 1,
        key: newErasureBatchKey(request.coverageAt),
        request: contentSha256,
        target,
        envelope,
        ciphertext: Buffer.from(ciphertext).toString("base64"),
        publishedAt: null,
      }
      save(batch)
      return batch
    }
    const batch = resumed ?? (await sign())
    const ciphertext = new Uint8Array(Buffer.from(batch.ciphertext, "base64"))
    const envelope = parseErasureEnvelope(batch.envelope, signingPublicKey, ciphertext)
    const audit = async (result: "started" | "completed"): Promise<void> =>
      appendPrivateLine(
        requestDirectory,
        AUDIT_FILE,
        {
          action: "erasure.recompose",
          ...contentOf(request),
          keyRef,
          key: batch.key,
          result,
          occurredAt: toUtcTimestamp(await clock.now()),
        },
        fsDurability
      )
    await audit("started")
    await putOnce(storage, `erasures/${batch.key}/ciphertext.age`, ciphertext)
    await putOnce(
      storage,
      `erasures/${batch.key}/envelope.json`,
      new TextEncoder().encode(JSON.stringify(envelope))
    )
    const stored = await verifyStoredErasureBatch({
      destination: createS3ErasureDestination(storage),
      key: batch.key,
      signingPublicKey,
    })
    if (canonicalJson(stored) !== canonicalJson(envelope)) {
      throw new Error("recomposition batch in the storage differs from the signed one")
    }
    save({ ...batch, publishedAt: toUtcTimestamp(await clock.now()) })
    await audit("completed")
    return { summary, confirmationCode: code, executed: true, key: batch.key }
  } finally {
    lock.release()
  }
}
