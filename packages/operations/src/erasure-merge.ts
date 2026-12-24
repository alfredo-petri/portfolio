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

type Candidate = {
  entry: ErasureEntry
  // 0 for the snapshot, 1 or more for batches in ascending (sequence, coverageAt) order.
  origin: number
}

const keyOf = (entry: ErasureEntry): string => `${entry.organizationId}:${entry.operationId}`

const maxDecimal = (left: string, right: string): string => {
  const a = BigInt(left)
  const b = BigInt(right)
  return a >= b ? left : right
}

const compareBatches = (left: ErasureMergeBatch, right: ErasureMergeBatch): number => {
  const sequence = BigInt(left.sequence) - BigInt(right.sequence)
  if (sequence !== 0n) return sequence > 0n ? 1 : -1
  return Date.parse(left.coverageAt) - Date.parse(right.coverageAt)
}

const uniqueEntries = (
  entries: readonly ErasureEntry[],
  label: string
): Map<string, ErasureEntry> => {
  const map = new Map<string, ErasureEntry>()
  for (const entry of entries) {
    const key = keyOf(entry)
    if (map.has(key)) throw new Error(`${label} has duplicate erasure entries for one operation`)
    map.set(key, entry)
  }
  return map
}

// Union rule of Spec 004, 8.1: highest stateVersion wins; on equal stateVersion the batch wins over
// the snapshot even if older than it. Among batches the same stateVersion is decided by the
// highest (sequence, coverageAt) batch. The resulting sequence never regresses: it is the maximum
// sequence among every entry and batch that contributed to the operation.
export const mergeErasureRegistry = (
  snapshotEntries: readonly ErasureEntry[],
  batches: readonly ErasureMergeBatch[]
): ErasureMergeResult => {
  const snapshot = uniqueEntries(snapshotEntries, "snapshot erasure registry")
  const orderedBatches = [...batches].sort(compareBatches)
  const candidates = new Map<string, Candidate[]>()
  const add = (entry: ErasureEntry, origin: number): void => {
    const key = keyOf(entry)
    const current = candidates.get(key) ?? []
    current.push({ entry, origin })
    candidates.set(key, current)
  }
  for (const entry of snapshot.values()) add(entry, 0)
  orderedBatches.forEach((batch, index) => {
    const entries = uniqueEntries(batch.entries, "erasure batch")
    for (const entry of entries.values()) add(entry, index + 1)
  })
  const entries: ErasureEntry[] = []
  const failedRequests: FailedErasureRequest[] = []
  for (const [key, list] of candidates) {
    let winner = list[0]!
    let sequence = "0"
    for (const candidate of list) {
      // The final sequence is the highest among the entries of this operation, never the batch
      // envelope maximum (which belongs to other operations too), and it never regresses.
      sequence = maxDecimal(sequence, candidate.entry.sequence)
      const currentVersion = winner.entry.stateVersion
      const nextVersion = candidate.entry.stateVersion
      if (
        nextVersion > currentVersion ||
        // Equal stateVersion: a batch (origin > 0) wins over the snapshot, and a later batch wins
        // over an earlier one; list is already in ascending origin order.
        (nextVersion === currentVersion &&
          ((candidate.origin > 0 && winner.origin === 0) ||
            (candidate.origin > 0 && winner.origin > 0)))
      ) {
        winner = candidate
      }
    }
    const merged: ErasureEntry = { ...winner.entry, sequence }
    entries.push(merged)
    if (merged.state === "denied" && merged.reason === "failed") {
      failedRequests.push({
        organizationId: merged.organizationId,
        operationId: merged.operationId,
        messageId: merged.messageId,
        occurredAt: merged.occurredAt,
      })
    }
  }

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
  const remainingFailedRequests = failedRequests.filter(
    (request) => !erasedMessages.has(`${request.organizationId}:${request.messageId}`)
  )
  const requestKey = (request: { organizationId: string; operationId: string }): string =>
    `${request.organizationId}:${request.operationId}`
  remainingFailedRequests.sort((left, right) => requestKey(left).localeCompare(requestKey(right)))
  const maxSequence = entries.reduce((max, entry) => maxDecimal(max, entry.sequence), "0")
  return { entries, failedRequests: remainingFailedRequests, maxSequence }
}
