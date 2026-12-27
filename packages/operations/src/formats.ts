import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson, verifySignedJson } from "./crypto.ts"

const SHA256_PATTERN = /^[0-9a-f]{64}$/
const MD5_PATTERN = /^[0-9a-f]{32}$/
const DECIMAL_PATTERN = /^(0|[1-9][0-9]*)$/
const UTC_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const sha256Schema = z.string().regex(SHA256_PATTERN)
export const decimalSchema = z.string().regex(DECIMAL_PATTERN)
export const utcTimestampSchema = z
  .string()
  .regex(UTC_PATTERN)
  .refine((value) => !Number.isNaN(Date.parse(value)), "invalid UTC timestamp")

const filenameSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/)
export const keyRefSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/)

const fileEntrySchema = z.strictObject({
  name: filenameSchema,
  sha256: sha256Schema,
  size: decimalSchema,
  encryptedAt: utcTimestampSchema,
})

export const backupManifestSchema = z.strictObject({
  version: z.literal(1),
  id: z.string().regex(/^[A-Za-z0-9-]{1,128}$/),
  kind: z.enum(["manual", "pre-migration", "external"]),
  snapshotAt: utcTimestampSchema,
  erasureSequence: decimalSchema,
  configVersion: z.number().int().positive(),
  configSha256: sha256Schema,
  configSize: decimalSchema,
  keyRef: keyRefSchema,
  files: z.strictObject({
    dump: fileEntrySchema,
    baseline: fileEntrySchema,
  }),
  signature: z.string().min(1),
})

export const baselineSchema = z
  .strictObject({
    version: z.literal(1),
    snapshotAt: utcTimestampSchema,
    erasureSequence: decimalSchema,
    migrationsHash: z.string().regex(MD5_PATTERN),
    counts: z.record(z.string().regex(/^(app|auth|pgboss)\.[a-z0-9_]+$/), decimalSchema),
    dump: z.strictObject({
      sha256: sha256Schema,
      size: decimalSchema,
    }),
  })
  .refine(
    ({ counts }) => !Object.hasOwn(counts, "app.contact_rate_limit"),
    "the UNLOGGED rate-limit table never enters the baseline"
  )

export const erasureEntrySchema = z
  .strictObject({
    organizationId: z.string().regex(UUID_PATTERN),
    operationId: z.string().regex(UUID_PATTERN),
    messageId: z.string().regex(UUID_PATTERN),
    occurredAt: utcTimestampSchema,
    state: z.enum(["pending", "done", "denied"]),
    stateVersion: z.union([z.literal(1), z.literal(2)]),
    reason: z.enum(["denied", "failed"]).nullable(),
    sequence: decimalSchema,
  })
  .superRefine((entry, context) => {
    if (entry.state === "pending") {
      if (entry.stateVersion !== 1 || entry.reason !== null) {
        context.addIssue({
          code: "custom",
          message: "pending requires stateVersion 1 and no reason",
        })
      }
    } else if (
      entry.stateVersion !== 2 ||
      (entry.state === "done" && entry.reason !== null) ||
      (entry.state === "denied" && entry.reason === null)
    ) {
      context.addIssue({
        code: "custom",
        message: "terminal state requires stateVersion 2 and the matching reason",
      })
    }
  })

export const erasureEnvelopeSchema = z.strictObject({
  version: z.literal(1),
  sequence: decimalSchema,
  coverageAt: utcTimestampSchema,
  ciphertextSha256: sha256Schema,
  ciphertextSize: decimalSchema,
  keyRef: keyRefSchema,
  signature: z.string().min(1),
})

export type BackupManifest = z.infer<typeof backupManifestSchema>
export type Baseline = z.infer<typeof baselineSchema>
export type ErasureEntry = z.infer<typeof erasureEntrySchema>
export type ErasureEnvelope = z.infer<typeof erasureEnvelopeSchema>

export const parseBackupManifest = (value: unknown, publicKey: string): BackupManifest => {
  const parsed = backupManifestSchema.parse(value)
  if (!verifySignedJson(value, publicKey)) throw new Error("backup manifest signature is invalid")
  return parsed
}

export const parseBaseline = (value: unknown): Baseline => baselineSchema.parse(value)

const envelopeMatchesCiphertext = (
  envelope: Pick<ErasureEnvelope, "ciphertextSha256" | "ciphertextSize">,
  ciphertext: Uint8Array
): boolean =>
  envelope.ciphertextSize === String(ciphertext.byteLength) &&
  envelope.ciphertextSha256 === createHash("sha256").update(ciphertext).digest("hex")

export const verifyErasureEnvelope = (
  value: unknown,
  publicKey: string,
  ciphertext?: Uint8Array
): boolean => {
  if (!verifySignedJson(value, publicKey)) return false
  const parsed = erasureEnvelopeSchema.safeParse(value)
  if (!parsed.success) return false
  if (ciphertext !== undefined && !envelopeMatchesCiphertext(parsed.data, ciphertext)) return false
  return true
}

export const parseErasureEnvelope = (
  value: unknown,
  publicKey: string,
  ciphertext?: Uint8Array
): ErasureEnvelope => {
  const parsed = erasureEnvelopeSchema.parse(value)
  if (!verifyErasureEnvelope(parsed, publicKey, ciphertext)) {
    throw new Error("erasure envelope signature or ciphertext mismatch")
  }
  return parsed
}

// What an envelope signs, whatever its serialization: the same content is the same batch.
export const signedContentOf = ({ signature: _signature, ...content }: ErasureEnvelope): string =>
  canonicalJson(content)

export const parseErasureEntries = (value: unknown): ErasureEntry[] =>
  z.array(erasureEntrySchema).parse(value)
