import type { ErasureEnvelope } from "./formats.ts"

// Something that was once an erasure batch and proves nothing now: an upload that stopped before
// its signed envelope, or a damaged copy that was set aside.
export type BatchResidue = {
  source: "erasures" | "hold" | "rejected"
  key: string
  // What its name or its unsigned envelope claims; null when nothing can be read.
  coverageAt: number | null
  sequence: string | null
}

// Batches are cumulative, so a later valid one says everything that an earlier one said. A claim
// that no valid batch reaches may hide an erasure that is known nowhere else.
export const isUncovered = (
  { coverageAt, sequence }: BatchResidue,
  latest: Pick<ErasureEnvelope, "coverageAt" | "sequence"> | null
): boolean =>
  latest === null ||
  coverageAt === null ||
  coverageAt >= Date.parse(latest.coverageAt) ||
  (sequence !== null && BigInt(sequence) > BigInt(latest.sequence))
