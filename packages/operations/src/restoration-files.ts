import { lstatSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { z } from "zod"

import { fsDurability } from "./durability.ts"
import {
  decimalSchema,
  erasureEntrySchema,
  keyRefSchema,
  sha256Schema,
  utcTimestampSchema,
} from "./formats.ts"

// Layout of the working directory shared by the download and the restoration stages.
export const restorationPaths = (directory: string) => ({
  backup: join(directory, "backup"),
  config: join(directory, "config"),
  erasures: join(directory, "erasures"),
  hold: join(directory, "hold"),
  recompose: join(directory, "recompose"),
})

const positive = z.number().int().positive()

// Owner inventory of config packages. `pendingPublication` is mandatory: leaving it out would hide
// a rotation that was not published yet.
export const configInventorySchema = z.strictObject({
  activeVersion: positive,
  minimumVersion: positive,
  pendingPublication: z.boolean(),
  packages: z.record(
    z.string().regex(/^[1-9][0-9]*$/),
    z.strictObject({ sha256: sha256Schema, size: decimalSchema })
  ),
})

// An alias of the owner: the authorization is audited, and the audit has no personal data.
const ownerAlias = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)

export const restorationAuthorizationSchema = z.strictObject({
  kind: z.literal("restoration"),
  owner: ownerAlias,
  backupId: z.string().regex(/^[A-Za-z0-9-]{1,128}$/),
  confirmedAt: utcTimestampSchema,
  window: z.strictObject({ from: utcTimestampSchema, to: utcTimestampSchema }),
  source: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("available"),
      stoppedAt: utcTimestampSchema,
      finalBatch: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/),
    }),
    z.strictObject({
      kind: z.literal("total-loss"),
      lossAt: utcTimestampSchema.optional(),
      acceptUncovered: z
        .strictObject({ reason: z.string().trim().min(1), confirmedAt: utcTimestampSchema })
        .optional(),
    }),
  ]),
  incident: z.union([
    z.strictObject({ noIncident: z.literal(true) }),
    z.strictObject({ confirmed: z.literal(true), evidence: z.string().trim().min(1) }),
  ]),
})

export type RestorationAuthorizationFile = z.infer<typeof restorationAuthorizationSchema>

// A recomposition request is written by the restoration job, which has the owner's age identity but
// not the signing key. The job that holds the signing key checks it and signs the envelope. The
// entries carry only registry identifiers and instants, never personal data.
export const recompositionRequestSchema = z.strictObject({
  version: z.literal(1),
  backupId: z.string().min(1),
  sequence: decimalSchema,
  coverageAt: utcTimestampSchema,
  ciphertextSha256: sha256Schema,
  ciphertextSize: decimalSchema,
  minimumSequence: decimalSchema,
  exportedSequence: decimalSchema,
  entries: z.number().int().nonnegative(),
  entriesSha256: sha256Schema,
  occurredAt: utcTimestampSchema,
})

export type RecompositionRequest = z.infer<typeof recompositionRequestSchema>

export const recompositionPayloadSchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(erasureEntrySchema),
})

export const RECOMPOSITION_REQUEST_FILE = "request.json"
export const RECOMPOSITION_CIPHERTEXT_FILE = "ciphertext.age"

// Accepts the file written by age-keygen, with its comment lines.
export const parseAgeIdentity = (text: string): string => {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
  if (lines.length !== 1 || !/^AGE-SECRET-KEY-1[0-9A-Z]+$/.test(lines[0]!)) {
    throw new Error("PORTFOLIO_AGE_IDENTITY_FILE must hold exactly one age identity")
  }
  return lines[0]!
}

export const keyRefSchemaForRequest = keyRefSchema

// Writes clear secrets once, only inside a directory that nobody else can enter.
export const writeClearConfig = (path: string, content: string): void => {
  const parent = lstatSync(dirname(path))
  if (!parent.isDirectory() || (parent.mode & 0o077) !== 0) {
    throw new Error("PORTFOLIO_RESTORED_CONFIG_FILE must be inside a private directory (0700)")
  }
  try {
    writeFileSync(path, content, { mode: 0o600, flag: "wx" })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    throw new Error("PORTFOLIO_RESTORED_CONFIG_FILE already exists")
  }
  fsDurability.syncFile(path)
}
