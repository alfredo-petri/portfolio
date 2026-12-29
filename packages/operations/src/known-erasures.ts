import {
  compareStates,
  createErasureUnion,
  erasesMessage,
  namesTwoMessages,
  sortConflicts,
  type ErasureConflict,
  type ErasureMergeResult,
  type ErasureUnion,
} from "./erasure-merge.ts"
import { toUtcTimestamp } from "./clock.ts"
import { erasureEntrySchema, type ErasureEntry } from "./formats.ts"
import type { Queryable } from "./snapshot.ts"

// Every read of the erasure registry and of what witnesses the same erasures lives here. Callers use
// readKnownErasures and never query the table: one function, one union rule (Spec 004, 8.1).
type EntryRow = {
  organization_id: string
  operation_id: string
  message_id: string
  occurred_at: Date | string
  state: string
  state_version: number | string
  reason: string | null
  sequence?: string
}

const REGISTRY_ROWS_SQL = `
  select organization_id::text as organization_id, operation_id::text as operation_id,
         message_id::text as message_id, occurred_at, state, state_version, reason,
         sequence::text as sequence
    from app.erasure_registry
   order by sequence, organization_id, operation_id`

const OPERATION_ROWS_SQL = `
  select organization_id::text as organization_id, id::text as operation_id,
         resource_id::text as message_id, coalesce(completed_at, created_at) as occurred_at,
         case status when 'pending' then 'pending' when 'succeeded' then 'done' else 'denied' end as state,
         case status when 'pending' then 1 else 2 end as state_version,
         case when status in ('denied', 'failed') then status end as reason
    from app.operation
   where action = 'contact-message.erase'
   order by 4, 1, 2`

const EVENT_ROWS_SQL = `
  select organization_id::text as organization_id, operation_id::text as operation_id,
         subject_id::text as message_id, occurred_at,
         case type when 'contact.message-erased' then 'done' else 'pending' end as state,
         case type when 'contact.message-erased' then 2 else 1 end as state_version,
         null::text as reason
    from app.domain_event
   where type in ('contact.message-erased', 'contact.message-erasure-requested')
     and operation_id is not null
   order by 4, 1, 2`

const EVENT_ERASED_MESSAGES_SQL = `
  select organization_id::text || ':' || subject_id::text as message
    from app.domain_event where type = 'contact.message-erased' and operation_id is null
   order by 1`

const ERASED_MESSAGES_SQL = `
  select organization_id::text || ':' || id::text as message
    from app.contact_message where erased_at is not null
  union
${EVENT_ERASED_MESSAGES_SQL}`

const rowToEntry = (row: EntryRow, legacy: boolean): ErasureEntry =>
  erasureEntrySchema.parse({
    organizationId: row.organization_id,
    operationId: row.operation_id,
    messageId: row.message_id,
    occurredAt: toUtcTimestamp(new Date(row.occurred_at)),
    state: row.state,
    stateVersion: Number(row.state_version),
    reason: row.reason,
    sequence: legacy ? "0" : (row.sequence ?? "0"),
  })

export type ErasureEvidence = { operations: ErasureEntry[]; events: ErasureEntry[] }

// Each event is a source of its own: one operation may have several. Operations are another source.
export const addErasureEvidence = (
  union: ErasureUnion,
  { operations, events }: ErasureEvidence
): void => {
  union.addSnapshot(operations, "the operations")
  for (const event of events) union.addSnapshot([event], "the events")
}

// What the witnesses of one database do not agree about. Only `erasure-unexplained` leaves something
// out of the entries: no operation names the message, and an entry needs one.
export type ErasureEvidenceAlert =
  | { code: "erasure-witness-missing"; table: string }
  | { code: "erasure-registry-missing"; organizationId: string; operationId: string }
  | { code: "erasure-registry-contradiction"; organizationId: string; operationId: string }
  | { code: "erasure-conflict"; conflict: ErasureConflict }
  | { code: "erasure-unexplained"; organizationId: string; messageId: string }

// Everything that a database knows about erasures, without personal data. The registry may have
// been damaged before the backup, so it is not the only witness: the operations, the events and the
// messages without content say the same thing in tables of their own.
export type KnownErasures = {
  entries: ErasureEntry[]
  // Rows as they are in app.erasure_registry, for the proof after the merge.
  registry: ErasureEntry[]
  registryExists: boolean
  sequence: string
  // `organization:message` of every message that already had no content, or that an event says so.
  erasedMessages: string[]
  conflicts: ErasureConflict[]
  alerts: ErasureEvidenceAlert[]
}

const keyOf = ({ organizationId, operationId }: ErasureEntry): string =>
  `${organizationId}:${operationId}`
const messageKeyOf = ({ organizationId, messageId }: ErasureEntry): string =>
  `${organizationId}:${messageId}`

// An open request before one that was answered, then the latest one, and then the highest ID.
const testifiesBefore = (one: ErasureEntry, other: ErasureEntry): boolean => {
  const order =
    Number(one.state === "pending") - Number(other.state === "pending") ||
    Date.parse(one.occurredAt) - Date.parse(other.occurredAt)
  return order === 0 ? one.operationId > other.operationId : order > 0
}

export const readKnownErasures = async (client: Queryable): Promise<KnownErasures> => {
  const { rows: existsRows } = await client.query<{ registry: boolean; messages: boolean }>(
    "select to_regclass('app.erasure_registry') is not null as registry, to_regclass('app.contact_message') is not null as messages"
  )
  const registryExists = existsRows[0]?.registry === true
  const messagesExists = existsRows[0]?.messages === true
  const read = async (sql: string, legacy: boolean): Promise<ErasureEntry[]> => {
    const { rows } = await client.query<EntryRow>(sql)
    return rows.map((row) => rowToEntry(row, legacy))
  }
  const registry = registryExists ? await read(REGISTRY_ROWS_SQL, false) : []
  const operations = await read(OPERATION_ROWS_SQL, true)
  const events = await read(EVENT_ROWS_SQL, true)
  const registered = new Map(registry.map((entry) => [keyOf(entry), entry]))

  // The merge refuses a request that is still open in the registry and was denied in its operation.
  // Here it is only reported: taking the denial would hide it.
  const isHidden = (entry: ErasureEntry): boolean =>
    !erasesMessage(entry) && registered.get(keyOf(entry))?.state === "pending"
  const hidden = operations.filter(isHidden)
  // Only the state stays out of the union, never the message that the operation names.
  for (const { organizationId, operationId, messageId } of hidden) {
    if (registered.get(`${organizationId}:${operationId}`)?.messageId !== messageId) {
      throw namesTwoMessages(operationId, "the erasure registry", "the operations")
    }
  }
  const unread = hidden.map(({ organizationId, operationId }) => ({
    kind: "regression" as const,
    organizationId,
    operationId,
  }))
  const union = createErasureUnion()
  union.addSnapshot(registry, "the erasure registry")
  addErasureEvidence(union, {
    operations: operations.filter((entry) => !isHidden(entry)),
    events,
  })
  const { rows } = await client.query<{ message: string }>(
    messagesExists ? ERASED_MESSAGES_SQL : EVENT_ERASED_MESSAGES_SQL
  )
  const erasedMessages = rows.map(({ message }) => message)
  // A message without content proves an erasure that no request says that it finished. It has no
  // operation of its own, so it testifies through the last open request that names it: one that was
  // denied keeps its answer. Only when none is open does the last of all of them contradict itself.
  const uncovered = new Set(erasedMessages)
  const named = union.result().entries
  for (const entry of named) if (entry.state === "done") uncovered.delete(messageKeyOf(entry))
  const proved = new Map<string, ErasureEntry>()
  for (const entry of named) {
    const key = messageKeyOf(entry)
    const other = proved.get(key)
    if (!uncovered.has(key)) continue
    if (other === undefined || testifiesBefore(entry, other)) proved.set(key, entry)
  }
  union.addSnapshot(
    [...proved.values()].map((entry) => ({
      ...entry,
      state: "done" as const,
      stateVersion: 2 as const,
      reason: null,
      sequence: "0",
    })),
    "the messages without content"
  )
  const { entries, conflicts } = union.result()
  const allConflicts = sortConflicts([...conflicts, ...unread])

  const alerts: ErasureEvidenceAlert[] = allConflicts.map((conflict) => ({
    code: "erasure-conflict",
    conflict,
  }))
  if (!messagesExists) {
    alerts.push({ code: "erasure-witness-missing", table: "app.contact_message" })
  }
  const hiddenKeys = new Set(hidden.map(keyOf))
  for (const { organizationId, operationId } of hidden) {
    alerts.push({ code: "erasure-registry-contradiction", organizationId, operationId })
  }
  for (const entry of entries) {
    const row = registered.get(keyOf(entry))
    if (row === undefined) {
      if (registryExists) {
        alerts.push({
          code: "erasure-registry-missing",
          organizationId: entry.organizationId,
          operationId: entry.operationId,
        })
      }
      continue
    }
    // What was hidden is already told above.
    if (compareStates(row, entry) !== 0 && !hiddenKeys.has(keyOf(entry))) {
      alerts.push({
        code: "erasure-registry-contradiction",
        organizationId: entry.organizationId,
        operationId: entry.operationId,
      })
    }
  }
  for (const message of uncovered) {
    if (proved.has(message)) continue
    const at = message.indexOf(":")
    alerts.push({
      code: "erasure-unexplained",
      organizationId: message.slice(0, at),
      messageId: message.slice(at + 1),
    })
  }
  const sequence = registry.reduce(
    (max, entry) => (BigInt(entry.sequence) > BigInt(max) ? entry.sequence : max),
    "0"
  )
  return {
    entries,
    registry,
    registryExists,
    sequence,
    conflicts: allConflicts,
    erasedMessages,
    alerts,
  }
}

export const readErasureSequence = async (
  queryable: Queryable
): Promise<{ exists: boolean; sequence: string }> => {
  const { rows } = await queryable.query<{ exists: boolean }>(
    "select to_regclass('app.erasure_registry') is not null as exists"
  )
  const exists = rows[0]?.exists === true
  if (!exists) return { exists: false, sequence: "0" }
  const { rows: sequenceRows } = await queryable.query<{ sequence: string }>(
    "select coalesce(max(sequence), 0)::text as sequence from app.erasure_registry"
  )
  return { exists: true, sequence: sequenceRows[0]?.sequence ?? "0" }
}

// What the generator gives next, read without using it: the last value itself while nobody took it.
// Above LAST_SEQUENCE there is no other one.
export const readNextErasureSequence = async (queryable: Queryable): Promise<bigint> => {
  const { rows } = await queryable.query<{ value: string; called: boolean }>(
    "select last_value::text as value, is_called as called from app.erasure_registry_sequence"
  )
  const { value, called } = rows[0]!
  return BigInt(value) + (called ? 1n : 0n)
}

export type ErasureKnowledge = Pick<KnownErasures, "entries" | "erasedMessages" | "conflicts">

// Union of the batches with what the backup knew when it was loaded and what the database says now.
// The first one matters when the database changed in between.
export const uniteKnownErasures = (
  batches: ErasureMergeResult & { coverageAt: string },
  databases: readonly ErasureKnowledge[]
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
