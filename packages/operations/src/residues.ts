import { readdirSync } from "node:fs"
import { join } from "node:path"

import type { ErasureEnvelope } from "./formats.ts"
import { pathExists, readIfPresent } from "./path-exists.ts"

// Where a batch comes from: the storage, what the owner keeps there, or the local backups of the host.
export type BatchSource = "erasures" | "hold" | "local"

// Something that was once an erasure batch and proves nothing now: an upload that stopped before
// its signed envelope, or a damaged copy that was set aside.
export type BatchResidue = {
  source: BatchSource | "rejected"
  key: string
  // What its name or its envelope claims; null when nothing can be read.
  coverageAt: number | null
  sequence: string | null
  // The signature of the envelope verifies, so the claims are the ones of the export.
  verified?: true
}
type Coverage = Pick<ErasureEnvelope, "coverageAt" | "sequence">

// Batches are cumulative, so a later valid one says everything that an earlier one said. A claim
// that no valid batch reaches may hide an erasure that is known nowhere else.
//
// An upload that never had its envelope was never a batch, and its date is enough. A batch that was
// signed may know more than a later one that came from a damaged registry: only its own sequence,
// under a signature that verifies, says that it does not. Without it, what answers is a final export
// of the original database, made after the writes stopped, and never a date.
export const isUncovered = (
  { source, coverageAt, sequence, verified }: BatchResidue,
  latest: Coverage | null,
  finalExport: Coverage | null = null
): boolean => {
  const isBehind = (batch: Coverage | null): boolean =>
    batch !== null &&
    coverageAt !== null &&
    coverageAt < Date.parse(batch.coverageAt) &&
    (sequence === null || BigInt(sequence) <= BigInt(batch.sequence))
  const isProven = source !== "rejected" || (verified === true && sequence !== null)
  return !(isProven && isBehind(latest)) && !isBehind(finalExport)
}

export type BatchParts = { envelope: Uint8Array | null; ciphertext: Uint8Array | null }
export const readParts = (directory: string): BatchParts => ({
  envelope: readIfPresent(join(directory, "envelope.json")),
  ciphertext: readIfPresent(join(directory, "ciphertext.age")),
})

// The copies of a batch that were set aside: the first one has its key, and the next ones a number
// after it, which no key has.
export const rejectedCopiesOf = (directory: string, key: string): string[] =>
  pathExists(directory)
    ? readdirSync(directory)
        .filter((name) => name === key || name.startsWith(`${key}.`))
        .map((name) => join(directory, name))
    : []
export const nextRejectedCopy = (directory: string, key: string): string => {
  for (let copy = 1; ; copy += 1) {
    const path = join(directory, copy === 1 ? key : `${key}.${copy}`)
    if (!pathExists(path)) return path
  }
}
