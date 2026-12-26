import { addErasureEvidence, readErasureEvidence, readErasureRegistry } from "./erasure-export.ts"
import {
  createErasureUnion,
  erasesMessage,
  sortConflicts,
  type ErasureConflict,
  type ErasureMergeResult,
} from "./erasure-merge.ts"
import type { ErasureEntry } from "./formats.ts"
import type { Queryable } from "./snapshot.ts"

// Everything that a database knows about erasures, without personal data. The registry may have
// been damaged before the backup, so it is not the only witness: the operations, the events and the
// messages without content say the same thing in tables of their own.
export type KnownErasures = {
  entries: ErasureEntry[]
  // `organization:message` of every message that already had no content, or that an event says so.
  erasedMessages: string[]
  conflicts: ErasureConflict[]
}

const keyOf = ({ organizationId, operationId }: ErasureEntry): string =>
  `${organizationId}:${operationId}`

export const readKnownErasures = async (client: Queryable): Promise<KnownErasures> => {
  const registry = await readErasureRegistry(client)
  const registered = new Map(registry.map((entry) => [keyOf(entry), entry]))
  const evidence = await readErasureEvidence(client)
  // The merge refuses a request that is still open in the registry and was denied in its operation.
  // Here it is only reported: taking the denial would hide it.
  const isHidden = (entry: ErasureEntry): boolean =>
    !erasesMessage(entry) && registered.get(keyOf(entry))?.state === "pending"
  const unread = evidence.operations.filter(isHidden).map(({ organizationId, operationId }) => ({
    kind: "regression" as const,
    organizationId,
    operationId,
  }))
  const union = createErasureUnion()
  union.addSnapshot(registry, "the erasure registry")
  addErasureEvidence(union, {
    ...evidence,
    operations: evidence.operations.filter((entry) => !isHidden(entry)),
  })
  const { entries, conflicts } = union.result()
  // An event without its operation cannot enter the union, but it names the message.
  const { rows } = await client.query<{ message: string }>(
    `select organization_id::text || ':' || id::text as message
       from app.contact_message where erased_at is not null
     union
     select organization_id::text || ':' || subject_id::text
       from app.domain_event where type = 'contact.message-erased' and operation_id is null
      order by 1`
  )
  return {
    entries,
    conflicts: sortConflicts([...conflicts, ...unread]),
    erasedMessages: rows.map(({ message }) => message),
  }
}

// Union of the batches with what the backup knew when it was loaded and what the database says now.
// The first one matters when the database changed in between.
export const uniteKnownErasures = (
  batches: ErasureMergeResult & { coverageAt: string },
  databases: readonly KnownErasures[]
): ErasureMergeResult & { erasedMessages: string[] } => {
  const union = createErasureUnion()
  for (const { entries } of databases) union.addSnapshot(entries, "the restored database")
  union.add({
    entries: batches.entries,
    sequence: batches.maxSequence,
    coverageAt: batches.coverageAt,
    label: "the erasure batches",
  })
  const united = union.result()
  return {
    ...united,
    conflicts: sortConflicts([
      ...united.conflicts,
      ...batches.conflicts,
      ...databases.flatMap(({ conflicts }) => conflicts),
    ]),
    erasedMessages: [...new Set(databases.flatMap(({ erasedMessages }) => erasedMessages))].sort(),
  }
}
