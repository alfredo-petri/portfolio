import { createHash } from "node:crypto"

import pg from "pg"
import { z } from "zod"

import { toUtcTimestamp, type Clock } from "./clock.ts"
import { decryptAge, encryptAge, ed25519PublicKeyFromPrivate, signJson } from "./crypto.ts"
import { readKnownErasures, type ErasureEvidenceAlert } from "./known-erasures.ts"
import {
  erasureEntrySchema,
  parseErasureEnvelope,
  parseErasureEntries,
  type ErasureEnvelope,
  type ErasureEntry,
} from "./formats.ts"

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
  onAlert?: (alert: ErasureEvidenceAlert) => void
}

export type PublishErasureBatch = (batch: ErasureBatch) => Promise<void>

export const erasurePayloadSchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(erasureEntrySchema),
})

export type ErasurePayload = z.infer<typeof erasurePayloadSchema>

const describeAlert = (alert: ErasureEvidenceAlert): string => {
  switch (alert.code) {
    case "erasure-conflict":
      return `${alert.conflict.kind} operation=${alert.conflict.operationId}`
    case "erasure-unexplained":
      return `message=${alert.messageId}`
    case "erasure-witness-missing":
      return `table=${alert.table}`
    default:
      return `operation=${alert.operationId}`
  }
}

// A damaged registry repeats the same alert for every request, in every cycle.
const ALERTS_SHOWN = 20
const reportAlerts = (alerts: readonly ErasureEvidenceAlert[]): void => {
  const codes = new Map<string, ErasureEvidenceAlert[]>()
  for (const alert of alerts) {
    const found = codes.get(alert.code)
    if (found) found.push(alert)
    else codes.set(alert.code, [alert])
  }
  for (const [code, found] of codes) {
    for (const alert of found.slice(0, ALERTS_SHOWN)) {
      process.stderr.write(`erasure evidence: ${code} ${describeAlert(alert)}\n`)
    }
    if (found.length > ALERTS_SHOWN) {
      process.stderr.write(`erasure evidence: ${code} total=${found.length}\n`)
    }
  }
}

// The entries come from every witness of the database, not only from the registry. What they
// disagree about is reported and never holds the batch back: it would hold back every other erasure.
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
    const known = await readKnownErasures(client)
    entries = known.entries
    // What was recovered without its row carries 0, so the envelope keeps the numbering of the
    // registry and the next request still gets a higher one.
    sequence = known.sequence
    if (options.onAlert) known.alerts.forEach(options.onAlert)
    else reportAlerts(known.alerts)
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

// The batch is published first, with everything that is known. Then an erased message that no
// operation names fails the job, because no batch can carry it.
export const runErasureExportCycle = async (
  options: ExportErasureOptions & { publish: PublishErasureBatch }
): Promise<ErasureBatch> => {
  const alerts: ErasureEvidenceAlert[] = []
  const batch = await exportErasureBatch({ ...options, onAlert: (alert) => alerts.push(alert) })
  if (options.onAlert) alerts.forEach(options.onAlert)
  else reportAlerts(alerts)
  await options.publish(batch)
  const unexplained = alerts.filter((alert) => alert.code === "erasure-unexplained")
  if (unexplained.length > 0) {
    throw new Error(
      `erasure export was published without ${unexplained.length} erased messages that no operation names`
    )
  }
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
