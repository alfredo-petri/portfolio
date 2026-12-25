import type { ErasureEntry } from "./formats.ts"

export type ErasureMergeBatch = {
  entries: readonly ErasureEntry[]
  sequence: string
  coverageAt: string
}

export type FailedErasureRequest = {
  organizationId: string
  operationId: string
  messageId: string
  occurredAt: string
}

export type ErasureMergeResult = {
  entries: ErasureEntry[]
  failedRequests: FailedErasureRequest[]
  maxSequence: string
}

// Position of a batch: the highest (sequence, coverageAt) decides between equal versions.
type Rank = { sequence: bigint; coverageAt: number }

type Winner = {
  entry: ErasureEntry
  // Highest sequence among every entry of this operation, whichever state won.
  sequence: string
  // Null for the snapshot, which loses to any batch of the same version.
  rank: Rank | null
}

const keyOf = (entry: ErasureEntry): string => `${entry.organizationId}:${entry.operationId}`

const maxDecimal = (left: string, right: string): string =>
  left === right || BigInt(left) >= BigInt(right) ? left : right

export const compareRanks = (left: Rank, right: Rank): number =>
  left.sequence === right.sequence
    ? left.coverageAt - right.coverageAt
    : left.sequence > right.sequence
      ? 1
      : -1

export const rankOf = (batch: Pick<ErasureMergeBatch, "sequence" | "coverageAt">): Rank => ({
  sequence: BigInt(batch.sequence),
  coverageAt: Date.parse(batch.coverageAt),
})

export type ErasureUnion = {
  add(batch: ErasureMergeBatch): void
  result(): ErasureMergeResult
}

// Union rule of Spec 004, 8.1: highest stateVersion wins; on equal stateVersion the batch wins over
// the snapshot even if older than it. Among batches the same stateVersion is decided by the
// highest (sequence, coverageAt) batch. The resulting sequence never regresses: it is the maximum
// sequence among every entry that contributed to the operation.
//
// Batches are folded one at a time, in any order, and only the winner of each operation is kept:
// thousands of cumulative batches need the memory of one.
export const createErasureUnion = (snapshotEntries: readonly ErasureEntry[] = []): ErasureUnion => {
  const winners = new Map<string, Winner>()
  const fold = (entries: readonly ErasureEntry[], rank: Rank | null, label: string): void => {
    const seen = new Set<string>()
    for (const entry of entries) {
      const key = keyOf(entry)
      if (seen.has(key)) throw new Error(`${label} has duplicate erasure entries for one operation`)
      seen.add(key)
      const current = winners.get(key)
      if (current === undefined) {
        winners.set(key, { entry, sequence: entry.sequence, rank })
        continue
      }
      const sequence = maxDecimal(current.sequence, entry.sequence)
      const wins =
        entry.stateVersion > current.entry.stateVersion ||
        (entry.stateVersion === current.entry.stateVersion &&
          rank !== null &&
          (current.rank === null || compareRanks(rank, current.rank) >= 0))
      if (wins) winners.set(key, { entry, sequence, rank })
      else current.sequence = sequence
    }
  }
  fold(snapshotEntries, null, "snapshot erasure registry")
  return {
    add: (batch) => fold(batch.entries, rankOf(batch), "erasure batch"),
    result: () => {
      const entries = [...winners.values()].map(({ entry, sequence }) => ({ ...entry, sequence }))
      entries.sort((left, right) => {
        const sequence = BigInt(left.sequence) - BigInt(right.sequence)
        if (sequence !== 0n) return sequence > 0n ? 1 : -1
        return keyOf(left).localeCompare(keyOf(right))
      })
      const erasedMessages = new Set(
        entries
          .filter((merged) => merged.state === "done" || merged.state === "pending")
          .map((merged) => `${merged.organizationId}:${merged.messageId}`)
      )
      const requestKey = (request: { organizationId: string; operationId: string }): string =>
        `${request.organizationId}:${request.operationId}`
      const failedRequests = entries
        .filter(
          (merged) =>
            merged.state === "denied" &&
            merged.reason === "failed" &&
            !erasedMessages.has(`${merged.organizationId}:${merged.messageId}`)
        )
        .map(({ organizationId, operationId, messageId, occurredAt }) => ({
          organizationId,
          operationId,
          messageId,
          occurredAt,
        }))
        .sort((left, right) => requestKey(left).localeCompare(requestKey(right)))
      const maxSequence = entries.reduce((max, entry) => maxDecimal(max, entry.sequence), "0")
      return { entries, failedRequests, maxSequence }
    },
  }
}

export const mergeErasureRegistry = (
  snapshotEntries: readonly ErasureEntry[],
  batches: readonly ErasureMergeBatch[]
): ErasureMergeResult => {
  const union = createErasureUnion(snapshotEntries)
  for (const batch of batches) union.add(batch)
  return union.result()
}
