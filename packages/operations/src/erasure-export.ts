import { createHash } from "node:crypto"

import pg from "pg"
import { z } from "zod"

import { toUtcTimestamp, type Clock } from "./clock.ts"
import { decryptAge, encryptAge, ed25519PublicKeyFromPrivate, signJson } from "./crypto.ts"
import {
  erasureEntrySchema,
  parseErasureEnvelope,
  parseErasureEntries,
  type ErasureEnvelope,
  type ErasureEntry,
} from "./formats.ts"
import { readErasureSequence, type Queryable } from "./snapshot.ts"

export type ErasureBatch = {
  envelope: ErasureEnvelope
  ciphertext: Uint8Array
}

export type ExportErasureOptions = {
  connectionString: string
  clock: Clock
  ageRecipient: string
  signingPrivateKey: string
  keyRef: string
  snapshotAt?: Date
  connectTimeoutMs?: number
}

export type PublishErasureBatch = (batch: ErasureBatch) => Promise<void>

export const erasurePayloadSchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(erasureEntrySchema),
})

export type ErasurePayload = z.infer<typeof erasurePayloadSchema>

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

const REGISTRY_ENTRIES_SQL = `
  select organization_id::text as organization_id, operation_id::text as operation_id,
         message_id::text as message_id, occurred_at, state, state_version, reason,
         sequence::text as sequence
    from app.erasure_registry
   order by sequence, organization_id, operation_id`

// Mirrors the migration 0002 backfill: terminal operation, then terminal event, then the last
// request. Legacy exports always use sequence 0 (Spec 004, 8.1).
const LEGACY_ENTRIES_SQL = `
  select organization_id::text as organization_id, operation_id::text as operation_id,
         message_id::text as message_id, occurred_at, state, state_version, reason
    from (
      select distinct on (organization_id, operation_id)
             organization_id, operation_id, message_id, state, state_version, reason, occurred_at
        from (
          select organization_id, id as operation_id, resource_id as message_id,
                 case status when 'pending' then 'pending' when 'succeeded' then 'done' else 'denied' end as state,
                 case status when 'pending' then 1 else 2 end as state_version,
                 case when status in ('denied', 'failed') then status end as reason,
                 coalesce(completed_at, created_at) as occurred_at,
                 case status when 'pending' then 3 else 0 end as precedence
            from app.operation
           where action = 'contact-message.erase'
          union all
          select organization_id, operation_id, subject_id as message_id,
                 case type when 'contact.message-erased' then 'done' else 'pending' end as state,
                 case type when 'contact.message-erased' then 2 else 1 end as state_version,
                 null::text as reason, occurred_at,
                 case type when 'contact.message-erased' then 1 else 2 end as precedence
            from app.domain_event
           where type in ('contact.message-erased', 'contact.message-erasure-requested')
             and operation_id is not null
        ) source
       order by organization_id, operation_id, precedence, occurred_at desc
    ) latest
   order by occurred_at, organization_id, operation_id`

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

export const readErasureRegistry = async (queryable: Queryable): Promise<ErasureEntry[]> => {
  const { rows: existsRows } = await queryable.query<{ exists: boolean }>(
    "select to_regclass('app.erasure_registry') is not null as exists"
  )
  if (existsRows[0]?.exists !== true) return []
  const { rows } = await queryable.query<EntryRow>(REGISTRY_ENTRIES_SQL)
  return parseErasureEntries(rows.map((row) => rowToEntry(row, false)))
}

// The same erasures, as told by the operations and events instead of the registry.
export const readErasureEvidence = async (queryable: Queryable): Promise<ErasureEntry[]> => {
  const { rows } = await queryable.query<EntryRow>(LEGACY_ENTRIES_SQL)
  return parseErasureEntries(rows.map((row) => rowToEntry(row, true)))
}

const readEntries = async (
  queryable: Queryable
): Promise<{ entries: ErasureEntry[]; legacy: boolean }> => {
  const { rows: existsRows } = await queryable.query<{ exists: boolean }>(
    "select to_regclass('app.erasure_registry') is not null as exists"
  )
  const legacy = existsRows[0]?.exists !== true
  const { rows } = await queryable.query<EntryRow>(
    legacy ? LEGACY_ENTRIES_SQL : REGISTRY_ENTRIES_SQL
  )
  return { entries: parseErasureEntries(rows.map((row) => rowToEntry(row, legacy))), legacy }
}

export const exportErasureBatch = async (options: ExportErasureOptions): Promise<ErasureBatch> => {
  const client = new pg.Client({
    connectionString: options.connectionString,
    connectionTimeoutMillis: options.connectTimeoutMs ?? 5_000,
  })
  client.on("error", () => undefined)
  await client.connect()
  let coverageAt: Date
  let entries: ErasureEntry[]
  let sequence: string
  try {
    await client.query("begin transaction isolation level repeatable read read only")
    // A fresh transaction after the backup snapshot: it covers every commit before this read.
    coverageAt = await options.clock.now()
    const read = await readEntries(client)
    entries = read.entries
    if (read.legacy) {
      sequence = "0"
    } else {
      sequence = (await readErasureSequence(client)).sequence
    }
    await client.query("commit")
  } catch (error) {
    await client.query("rollback").catch(() => undefined)
    throw error
  } finally {
    await client.end().catch(() => undefined)
  }
  if (options.snapshotAt && coverageAt.getTime() < options.snapshotAt.getTime()) {
    throw new Error("erasure export coverage precedes the snapshot")
  }
  const payload = erasurePayloadSchema.parse({ version: 1, entries })
  const clear = new TextEncoder().encode(JSON.stringify(payload))
  const ciphertext = await encryptAge(clear, options.ageRecipient)
  const signed = signJson(
    {
      version: 1 as const,
      sequence,
      coverageAt: toUtcTimestamp(coverageAt),
      ciphertextSha256: createHash("sha256").update(ciphertext).digest("hex"),
      ciphertextSize: String(ciphertext.byteLength),
      keyRef: options.keyRef,
    },
    options.signingPrivateKey
  )
  const publicKey = ed25519PublicKeyFromPrivate(options.signingPrivateKey)
  const envelope = parseErasureEnvelope(signed, publicKey, ciphertext)
  return { envelope, ciphertext }
}

export const runErasureExportCycle = async (
  options: ExportErasureOptions & { publish: PublishErasureBatch }
): Promise<ErasureBatch> => {
  const batch = await exportErasureBatch(options)
  await options.publish(batch)
  return batch
}

export const decryptErasureBatch = async (options: {
  envelope: unknown
  ciphertext: Uint8Array
  ageIdentity: string
  signingPublicKey: string
}): Promise<ErasureEntry[]> => {
  parseErasureEnvelope(options.envelope, options.signingPublicKey, options.ciphertext)
  const clear = await decryptAge(options.ciphertext, options.ageIdentity)
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(clear))
  } catch {
    throw new Error("erasure batch payload is not valid JSON")
  }
  return erasurePayloadSchema.parse(value).entries
}
