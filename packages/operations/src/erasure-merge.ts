import type { ErasureEntry } from "./formats.ts"

export type ErasureMergeBatch = {
  entries: readonly ErasureEntry[]
  sequence: string
  coverageAt: string
  // Where the entries came from, to name both sides of a refused conflict.
  label?: string
}

export type FailedErasureRequest = {
  organizationId: string
  operationId: string
  messageId: string
  occurredAt: string
}

// Two sources that no healthy registry can produce, because a terminal state never changes:
// - terminal-state: `done` and `denied`, or two reasons of `denied`, for the same operation;
// - regression: a later sequence with an earlier version of the state;
// - organization: the same operation and message under two organizations.
export type ErasureConflict = {
  kind: "terminal-state" | "regression" | "organization"
  organizationId: string
  operationId: string
}

export type ErasureMergeResult = {
  entries: ErasureEntry[]
  failedRequests: FailedErasureRequest[]
  conflicts: ErasureConflict[]
  maxSequence: string
}

// Position of a batch. It only chooses between entries that say the same thing.
type Rank = { sequence: bigint; coverageAt: number }

type Winner = {
  entry: ErasureEntry
  label: string
  // Highest sequence among every entry of this operation, whichever state won.
  sequence: string
  // Null for the snapshot, which loses to any batch of the same state.
  rank: Rank | null
  // What every source said, to report conflicts whatever the order in which they were read.
  terminals: Set<number>
  lowestTerminal: bigint | null
  highestPending: bigint | null
}

const keyOf = (entry: { organizationId: string; operationId: string }): string =>
  `${entry.organizationId}:${entry.operationId}`

const maxDecimal = (left: string, right: string): string =>
  left === right || BigInt(left) >= BigInt(right) ? left : right

const compareRanks = (left: Rank | null, right: Rank | null): number => {
  if (left === null || right === null) return Number(left !== null) - Number(right !== null)
  return left.sequence === right.sequence
    ? left.coverageAt - right.coverageAt
    : left.sequence > right.sequence
      ? 1
      : -1
}

// How far a state protects the erased person. It decides every conflict, never a date: `done` is
// absorbing, and a failed request stays visible to the owner instead of becoming a plain denial.
const STRENGTH = { pending: 0, denied: 1, failed: 2, done: 3 } as const
type StateOfEntry = Pick<ErasureEntry, "state" | "stateVersion" | "reason">
const strengthOf = ({ state, reason }: Pick<StateOfEntry, "state" | "reason">): number =>
  STRENGTH[state === "denied" && reason === "failed" ? "failed" : state]

// The only comparison between two states of one operation: positive when the first one prevails and
// zero when both say the same. No version replaces `done`.
export const compareStates = (left: StateOfEntry, right: StateOfEntry): number =>
  Number(left.state === "done") - Number(right.state === "done") ||
  left.stateVersion - right.stateVersion ||
  strengthOf(left) - strengthOf(right)

// A pending request was confirmed, so the restoration carries it out like a finished one.
export const erasesMessage = ({ state }: Pick<ErasureEntry, "state">): boolean => state !== "denied"

const observe = (winner: Winner, entry: ErasureEntry): void => {
  const sequence = BigInt(entry.sequence)
  if (entry.state === "pending") {
    if (winner.highestPending === null || sequence > winner.highestPending) {
      winner.highestPending = sequence
    }
    return
  }
  winner.terminals.add(strengthOf(entry))
  // Sources from before the registry have no sequence and carry 0.
  if (sequence === 0n) return
  if (winner.lowestTerminal === null || sequence < winner.lowestTerminal) {
    winner.lowestTerminal = sequence
  }
}

// One entry has room for one message, and choosing it could bring the other one back.
export const namesTwoMessages = (operationId: string, one: string, other: string): Error =>
  new Error(`erasure operation ${operationId} names two messages, in ${one} and in ${other}`)

export type ErasureUnion = {
  addSnapshot(entries: readonly ErasureEntry[], label: string): void
  add(batch: ErasureMergeBatch): void
  result(): ErasureMergeResult
}

// Union rule of Spec 004, 8.1: `done` is absorbing, whatever the version of the other state, and then
// the highest stateVersion wins. A terminal state never changes, so two of them for one operation are
// evidence of a damaged registry: `done` is kept and the conflict is reported. Two messages for one operation cannot be kept in one entry, so they
// are refused. Between entries of the same state, the batch wins over the snapshot and the highest
// (sequence, coverageAt) over the others. The resulting sequence is the maximum of every entry.
//
// Sources are folded one at a time, in any order, and only the winner of each operation is kept:
// thousands of cumulative batches need the memory of one.
export const createErasureUnion = (): ErasureUnion => {
  const winners = new Map<string, Winner>()
  const fold = (entries: readonly ErasureEntry[], rank: Rank | null, label: string): void => {
    const seen = new Set<string>()
    for (const entry of entries) {
      const key = keyOf(entry)
      if (seen.has(key)) throw new Error(`${label} has duplicate erasure entries for one operation`)
      seen.add(key)
      let winner = winners.get(key)
      if (winner === undefined) {
        winner = {
          entry,
          label,
          sequence: entry.sequence,
          rank,
          terminals: new Set(),
          lowestTerminal: null,
          highestPending: null,
        }
        winners.set(key, winner)
      }
      observe(winner, entry)
      if (winner.entry.messageId !== entry.messageId) {
        throw namesTwoMessages(entry.operationId, winner.label, label)
      }
      winner.sequence = maxDecimal(winner.sequence, entry.sequence)
      const order =
        compareStates(entry, winner.entry) ||
        compareRanks(rank, winner.rank) ||
        Date.parse(entry.occurredAt) - Date.parse(winner.entry.occurredAt)
      if (order > 0) Object.assign(winner, { entry, label, rank })
    }
  }
  const conflicts = (): ErasureConflict[] => {
    const found: ErasureConflict[] = []
    const organizations = new Map<string, ErasureEntry[]>()
    for (const { entry, terminals, lowestTerminal, highestPending } of winners.values()) {
      const { organizationId, operationId, messageId } = entry
      if (terminals.size > 1) found.push({ kind: "terminal-state", organizationId, operationId })
      if (lowestTerminal !== null && highestPending !== null && highestPending > lowestTerminal) {
        found.push({ kind: "regression", organizationId, operationId })
      }
      const pair = `${operationId}:${messageId}`
      organizations.set(pair, [...(organizations.get(pair) ?? []), entry])
    }
    for (const entries of organizations.values()) {
      if (entries.length < 2) continue
      for (const { organizationId, operationId } of entries) {
        found.push({ kind: "organization", organizationId, operationId })
      }
    }
    return sortConflicts(found)
  }
  return {
    addSnapshot: (entries, label) => fold(entries, null, label),
    add: (batch) =>
      fold(
        batch.entries,
        { sequence: BigInt(batch.sequence), coverageAt: Date.parse(batch.coverageAt) },
        batch.label ?? "erasure batch"
      ),
    result: () => {
      const entries = [...winners.values()].map(({ entry, sequence }) => ({ ...entry, sequence }))
      entries.sort((left, right) => {
        const sequence = BigInt(left.sequence) - BigInt(right.sequence)
        if (sequence !== 0n) return sequence > 0n ? 1 : -1
        return keyOf(left).localeCompare(keyOf(right))
      })
      const erasedMessages = new Set(
        entries
          .filter(erasesMessage)
          .map((merged) => `${merged.organizationId}:${merged.messageId}`)
      )
      const failedRequests = entries
        .filter(
          (merged) =>
            strengthOf(merged) === STRENGTH.failed &&
            !erasedMessages.has(`${merged.organizationId}:${merged.messageId}`)
        )
        .map(({ organizationId, operationId, messageId, occurredAt }) => ({
          organizationId,
          operationId,
          messageId,
          occurredAt,
        }))
        .sort((left, right) => keyOf(left).localeCompare(keyOf(right)))
      const maxSequence = entries.reduce((max, entry) => maxDecimal(max, entry.sequence), "0")
      return { entries, failedRequests, conflicts: conflicts(), maxSequence }
    },
  }
}

// The last value that the generator of the registry has.
export const LAST_SEQUENCE = 9_223_372_036_854_775_807n

// Two entries may come with one number, when it is the 0 of a legacy batch or when the registries that
// gave it were not the same one. The first keeps it, and each other one gets a new number above the
// floor and above every entry, also the ones that come after it, so no number is used twice.
export const assignSequences = (
  entries: readonly ErasureEntry[],
  floor: bigint
): { entries: ErasureEntry[]; maxSequence: string } => {
  let last = entries.reduce(
    (max, { sequence }) => (BigInt(sequence) > max ? BigInt(sequence) : max),
    floor
  )
  const used = new Set<bigint>()
  const numbered = entries.map((entry) => {
    let sequence = BigInt(entry.sequence)
    if (used.has(sequence)) {
      last += 1n
      sequence = last
    }
    used.add(sequence)
    return { ...entry, sequence: sequence.toString() }
  })
  if (last > LAST_SEQUENCE) throw new Error("erasure registry sequence is exhausted")
  return { entries: numbered, maxSequence: last.toString() }
}

export const sortConflicts = (conflicts: Iterable<ErasureConflict>): ErasureConflict[] => {
  const unique = new Map<string, ErasureConflict>()
  for (const conflict of conflicts) unique.set(`${keyOf(conflict)}:${conflict.kind}`, conflict)
  return [...unique.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, conflict]) => conflict)
}

export const mergeErasureRegistry = (
  snapshotEntries: readonly ErasureEntry[],
  batches: readonly ErasureMergeBatch[]
): ErasureMergeResult => {
  const union = createErasureUnion()
  union.addSnapshot(snapshotEntries, "snapshot erasure registry")
  for (const batch of batches) union.add(batch)
  return union.result()
}
