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

// The payload is read with the same function that reads the snapshot: every witness of an erasure
// enters the union, `done` is absorbing, and what cannot be explained refuses the export.
export const describeEvidenceAlert = (alert: ErasureEvidenceAlert): string => {
  switch (alert.code) {
    case "erasure-registry-missing":
      return `erasure-registry-missing operation=${alert.operationId}`
    case "erasure-registry-contradiction":
      return `erasure-registry-contradiction operation=${alert.operationId}`
    case "erasure-conflict":
      return `erasure-conflict ${alert.conflict.kind} operation=${alert.conflict.operationId}`
    case "erasure-unexplained":
      return `erasure-unexplained message=${alert.messageId}`
  }
}

const reportEvidence =
  (onAlert?: (alert: ErasureEvidenceAlert) => void) =>
  (alert: ErasureEvidenceAlert): void => {
    if (onAlert) onAlert(alert)
    else process.stderr.write(`erasure evidence: ${describeEvidenceAlert(alert)}\n`)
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
  let unexplained: Array<Extract<ErasureEvidenceAlert, { code: "erasure-unexplained" }>>
  try {
    await client.query("begin transaction isolation level repeatable read read only")
    // A fresh transaction after the backup snapshot: it covers every commit before this read.
    coverageAt = await options.clock.now()
    const known = await readKnownErasures(client)
    entries = known.entries
    // A registry that exists keeps its numbering; evidence recovered without a row contributes an
    // entry with sequence 0, and the merge gives it a new value. A legacy database has none.
    sequence = known.registryExists ? known.sequence : "0"
    unexplained = known.alerts.filter(
      (alert): alert is Extract<ErasureEvidenceAlert, { code: "erasure-unexplained" }> =>
        alert.code === "erasure-unexplained"
    )
    const report = reportEvidence(options.onAlert)
    for (const alert of known.alerts) report(alert)
    await client.query("commit")
  } catch (error) {
    await client.query("rollback").catch(() => undefined)
    throw error
  } finally {
    await client.end().catch(() => undefined)
  }
  if (unexplained.length > 0) {
    throw new Error(
      `erasure export cannot explain ${unexplained.length} erased message(s) without an operation: message=${unexplained[0]!.messageId}`
    )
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
