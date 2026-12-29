import { randomUUID, createHash } from "node:crypto"
import { chmodSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import pg from "pg"

import { toUtcTimestamp, type Clock } from "./clock.ts"
import { canonicalJson, decryptAge } from "./crypto.ts"
import {
  baseKeyOf,
  coverageFromBatchKey,
  type ErasureDestination,
  type StoredErasureBatch,
} from "./erasure-destination.ts"
import { decryptErasureBatch, type ErasureBatch } from "./erasure-export.ts"
import {
  assignSequences,
  createErasureUnion,
  erasesMessage,
  type ErasureConflict,
  type ErasureMergeResult,
  type ErasureUnion,
  type FailedErasureRequest,
} from "./erasure-merge.ts"
import {
  erasureEnvelopeSchema,
  parseBaseline,
  parseErasureEnvelope,
  signedContentOf,
  utcTimestampSchema,
  type BackupManifest,
  type Baseline,
  type ErasureEntry,
  type ErasureEnvelope,
} from "./formats.ts"
import {
  readKnownErasures,
  readNextErasureSequence,
  uniteKnownErasures,
  type ErasureKnowledge,
  type KnownErasures,
} from "./known-erasures.ts"
import { acquireOperationLock } from "./lock.ts"
import { verifyLocalBackup, type SigningPublicKeys } from "./local-retention.ts"
import { runPgRestore, verifyDump } from "./pg-tools.ts"
import { isUncovered, type BatchResidue, type BatchSource } from "./residues.ts"
import { resolveSigningPublicKey } from "./signing-keys.ts"
import {
  validateConfigForRestoration,
  type ActiveRestoredConfig,
  type ConfigRestorationOptions,
} from "./restoration-config.ts"
import { readMigrationsHash, readTableCounts } from "./snapshot.ts"
import { scanResiduals, cleanupActiveTempDirectories, withTempDirectory } from "./temp.ts"
import { traceStage } from "./trace.ts"

export type FinalExportRecompositionInput = {
  entries: ErasureEntry[]
  sequence: string
  coverageAt: string
  exportedSequence: string
  minimumSequence: string
}

export type RecompositionAuditRecord = {
  kind: "final-export-recomposition"
  minimumSequence: string
  exportedSequence: string
  recomposedSequence: string
  entries: number
  occurredAt: string
}

export type RestorationSource =
  | {
      kind: "available"
      // Runs in the elimination job that owns the host signing key. The restoration never receives
      // the Ed25519 private key (Spec 004, 8.1/T31).
      exportFinal: () => Promise<ErasureBatch>
      // Optional audited recovery when the accessible source registry regressed: the callback
      // receives the union of all valid existing batches and signs it as the final export.
      recomposeFinal?: (input: FinalExportRecompositionInput) => Promise<ErasureBatch>
      auditRecomposition?: (record: RecompositionAuditRecord) => void | Promise<void>
      destination: ErasureDestination
      stoppedAt: Date
    }
  | {
      kind: "total-loss"
      lossAt?: Date
      confirmation?: TotalLossConfirmation
    }

// A final export that its own job already wrote and verified in the storage, and that is among the
// batches of erasures/. It is only read: there is nothing here to export, write, recompose or audit.
export type PersistedFinalExport = { kind: "persisted"; stoppedAt: Date; key: string }

export type TotalLossAuditRecord = {
  kind: "total-loss"
  owner: string
  reason: string
  confirmedAt: string
  uncoveredFrom: string
  uncoveredTo: string
  exception: string
}

export type TotalLossConfirmation = {
  kind: "total-loss"
  owner: string
  reason: string
  confirmedAt: string
  audit: (record: TotalLossAuditRecord) => void | Promise<void>
}

export type RestorationAuthorization = {
  ownerConfirmation: {
    kind: "restoration"
    owner: string
    backupId: string
    confirmedAt: string
  }
  window: { from: string; to: string }
}

// Identity and signed envelope of a batch. Its entries are not kept: thousands of cumulative
// batches are folded into the union one at a time, and the ciphertext hash in the signed envelope
// fixes their content.
export type ValidatedErasureBatch = {
  source: BatchSource | "final"
  key: string
  envelope: ErasureEnvelope
}

export type FinalErasureBatch = ValidatedErasureBatch & { entries: ErasureEntry[] }

export type RestorationAlert =
  | {
      code: "erasure-batch-rejected" | "erasure-batch-incomplete"
      source: BatchSource
      key: string
    }
  | { code: "erasure-conflict"; conflict: ErasureConflict }

export type RestorationCoverage = {
  latestSequence: string | null
  latestCoverageAt: string | null
  residualWindowMs: number
  totalLossException: boolean
}

export type ValidatedRestorationBundle = {
  manifest: BackupManifest
  baseline: Baseline
  dumpCiphertext: Uint8Array
  batches: ValidatedErasureBatch[]
  finalBatch: FinalErasureBatch | null
  // Union of every valid batch (and of the final export when it came from the original database).
  erasures: ErasureMergeResult
  latestCoverageAt: string | null
  latestSequence: string | null
  maxEnvelopeSequence: string
  // One hash over every batch (source, key and signed envelope) as read from the disk.
  erasuresDigest: string
  // Batches that prove nothing: ciphertext-only uploads and damaged copies that were set aside.
  residues: BatchResidue[]
  // Exception of the owner for a total-loss restoration, audited only when it takes effect.
  totalLossAudit: TotalLossAuditRecord | null
  activeConfig: ActiveRestoredConfig & { sha256: string; size: string }
  coverage: RestorationCoverage
}

export type RestorationBundleOptions = {
  backupDirectory: string
  signingPublicKeys: SigningPublicKeys
  ageIdentity: string
  clock: Clock
  config: ConfigRestorationOptions
  erasureSources: readonly {
    kind: BatchSource
    destination: ErasureDestination
  }[]
  // Damaged copies that the operator set aside; what they claimed still needs coverage.
  rejectedBatches?: readonly BatchResidue[]
  maxCoverageGapMs: number
  source: RestorationSource
  authorization: RestorationAuthorization
  preserveCurrentState?: () => Promise<void>
  alert?: (alert: RestorationAlert) => void
}

type TotalLossSource = Extract<RestorationSource, { kind: "total-loss" }>
// What a simulation, or a stage before its confirmation, may ask for: it checks everything and has no
// effect. The final export must be persisted already, because making it is an effect.
export type RestorationInspectionOptions = Omit<
  RestorationBundleOptions,
  "source" | "preserveCurrentState"
> & { source: PersistedFinalExport | TotalLossSource }

// What the database must contain after the merge, proved again before any traffic.
export type ExpectedErasures = Pick<KnownErasures, "entries" | "erasedMessages">

export type RestorationMergeReport = {
  mergedEntries: number
  erasedMessages: number
  completedOperations: number
  discardedJobs: number
  failedRequests: FailedErasureRequest[]
  // Sources that contradicted each other about one operation, resolved towards the erasure.
  conflicts: ErasureConflict[]
  maxSequence: string
}

export type SanitizedAuthResult = {
  deletedSessions: number
  deletedVerifications: number
  clearedOauthAccounts: number
  revokedGrants: number
}

export type RestorationTargetOptions = {
  // Migration login of a new, empty and already provisioned database (Spec 004, 8.2).
  connectionString: string
  expectedMigrationsHash: string
  migrate: (connectionString: string) => Promise<void>
  // Explicit step 6 of 8.2: restoration never completes without bootstrapping an active owner.
  bootstrapOwner: () => Promise<void>
  pgRestoreBinary?: string
  tempRoot?: string
  sanitize?: boolean
  signal?: AbortSignal
}

export type GithubRevocationEvidence = {
  confirmed?: boolean
  evidence?: string
  // Explicit declaration that the host had no security incident requiring GitHub revocation.
  noIncident?: boolean
}

export type RestoreIsolatedDatabaseOptions = {
  bundle: RestorationBundleOptions
  target: RestorationTargetOptions
  incident?: GithubRevocationEvidence
}

export type IsolatedRestoreResult = {
  manifestId: string
  activeConfig: ActiveRestoredConfig
  coverage: RestorationCoverage
  merge: RestorationMergeReport
  sanitized: SanitizedAuthResult
  bootstrapRan: boolean
}

const parseInstant = (value: string, label: string): Date => {
  utcTimestampSchema.parse(value)
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error(`${label} is invalid`)
  return date
}

const requireNonEmpty = (value: unknown, label: string): string => {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} is required`)
  return value.trim()
}

const assertRestorationAuthorization = async (
  authorization: RestorationAuthorization,
  manifest: BackupManifest,
  clock: Clock
): Promise<void> => {
  const confirmation = authorization?.ownerConfirmation
  if (!confirmation || confirmation.kind !== "restoration") {
    throw new Error("explicit owner confirmation of the restoration is required")
  }
  requireNonEmpty(confirmation.owner, "restoration owner")
  if (confirmation.backupId !== manifest.id) {
    throw new Error("restoration confirmation does not name the backup being restored")
  }
  const confirmedAt = parseInstant(confirmation.confirmedAt, "restoration confirmation instant")
  const from = parseInstant(authorization.window?.from, "authorized window start")
  const to = parseInstant(authorization.window?.to, "authorized window end")
  if (from.getTime() > to.getTime()) throw new Error("authorized window is invalid")
  const now = await clock.now()
  if (now.getTime() < from.getTime() || now.getTime() > to.getTime()) {
    throw new Error("restoration is outside the authorized window")
  }
  if (confirmedAt.getTime() > now.getTime()) {
    throw new Error("restoration confirmation is in the future")
  }
}

const validateEntriesAgainstEnvelope = (
  entries: ErasureEntry[],
  envelope: ErasureEnvelope
): void => {
  const envelopeSequence = BigInt(envelope.sequence)
  for (const entry of entries) {
    if (BigInt(entry.sequence) > envelopeSequence) {
      throw new Error("erasure batch entry sequence exceeds its envelope")
    }
  }
  if (entries.length === 0) {
    // An empty batch is valid and distinct from an absent batch; it only comes from an empty registry.
    if (envelope.sequence !== "0") throw new Error("empty erasure batch has a non-zero sequence")
    return
  }
  const maxEntry = entries.reduce(
    (max, entry) => (BigInt(entry.sequence) > BigInt(max) ? entry.sequence : max),
    "0"
  )
  if (maxEntry !== envelope.sequence) {
    throw new Error("erasure batch envelope sequence differs from its entries")
  }
}

const parseStoredBatch = async ({
  stored,
  signingPublicKeys,
  ageIdentity,
  label,
}: {
  stored: StoredErasureBatch
  signingPublicKeys: SigningPublicKeys
  ageIdentity: string
  label: string
}): Promise<{ envelope: ErasureEnvelope; entries: ErasureEntry[] }> => {
  let parsedEnvelope: ErasureEnvelope
  try {
    parsedEnvelope = erasureEnvelopeSchema.parse(stored.envelope)
  } catch {
    throw new Error(`${label} is invalid`)
  }
  let publicKey: string
  try {
    publicKey = resolveSigningPublicKey({
      signingPublicKeys,
      keyRef: parsedEnvelope.keyRef,
      issuedAt: Date.parse(parsedEnvelope.coverageAt),
      purpose: "erasure envelope",
    })
  } catch (error) {
    if (error instanceof Error && /unknown/.test(error.message)) {
      throw new Error(`${label} is invalid`)
    }
    throw error
  }
  let envelope: ErasureEnvelope
  try {
    envelope = parseErasureEnvelope(stored.envelope, publicKey, stored.ciphertext)
  } catch {
    throw new Error(`${label} is invalid`)
  }
  try {
    const entries = await decryptErasureBatch({
      envelope,
      ciphertext: stored.ciphertext,
      ageIdentity,
      signingPublicKey: publicKey,
    })
    validateEntriesAgainstEnvelope(entries, envelope)
    return { envelope, entries }
  } catch {
    throw new Error(`${label} is invalid`)
  }
}

const compareBatchCoverage = (
  left: { envelope: ErasureEnvelope },
  right: { envelope: ErasureEnvelope }
): number => {
  const sequence = BigInt(left.envelope.sequence) - BigInt(right.envelope.sequence)
  if (sequence !== 0n) return sequence > 0n ? 1 : -1
  return Date.parse(left.envelope.coverageAt) - Date.parse(right.envelope.coverageAt)
}

type ExistingBatches = {
  references: ValidatedErasureBatch[]
  maxEnvelopeSequence: string
  latest: ErasureEnvelope | null
  digest: string
}

const loadExistingBatches = async ({
  sources,
  signingPublicKeys,
  ageIdentity,
  union,
  alert,
}: {
  sources: RestorationBundleOptions["erasureSources"]
  signingPublicKeys: SigningPublicKeys
  ageIdentity: string
  union: ErasureUnion
  alert?: (alert: RestorationAlert) => void
}): Promise<ExistingBatches> => {
  const references: ValidatedErasureBatch[] = []
  const digest = createHash("sha256")
  let maxEnvelopeSequence = "0"
  let latest: ErasureEnvelope | null = null
  // The same key in two sources is the same batch, or two versions of it. Both envelopes verify.
  const known = new Map<string, string>()
  for (const source of sources) {
    if (typeof source.destination.list !== "function") {
      throw new Error("erasure destination cannot list batches")
    }
    const keys = await source.destination.list()
    // Each version may know an erasure that the other one does not.
    const conflict = keys.find((key) => baseKeyOf(key) !== key)
    if (conflict !== undefined) {
      alert?.({ code: "erasure-batch-rejected", source: source.kind, key: conflict })
      throw new Error(
        `erasure batch ${baseKeyOf(conflict)} has two signed versions, or a copy that lost its envelope`
      )
    }
    for (const key of keys) {
      let parsed: { envelope: ErasureEnvelope; entries: ErasureEntry[] }
      try {
        const stored = await source.destination.read(key)
        parsed = await parseStoredBatch({
          stored,
          signingPublicKeys,
          ageIdentity,
          label: `erasure batch ${key}`,
        })
      } catch (error) {
        // One rejected batch blocks the entire union, even when other cumulative batches are
        // valid: never silently drop coverage. The alert identifies the rejected key.
        alert?.({ code: "erasure-batch-rejected", source: source.kind, key })
        if (error instanceof SyntaxError) throw new Error(`erasure batch ${key} is invalid`)
        throw error
      }
      const { envelope, entries } = parsed
      const content = signedContentOf(envelope)
      if ((known.get(key) ?? content) !== content) {
        alert?.({ code: "erasure-batch-rejected", source: source.kind, key })
        throw new Error(`erasure batch ${key} has two signed versions`)
      }
      known.set(key, content)
      references.push({ source: source.kind, key, envelope })
      digest.update(canonicalJson({ source: source.kind, key, envelope })).update("\n")
      union.add({
        entries,
        sequence: envelope.sequence,
        coverageAt: envelope.coverageAt,
        label: `${source.kind}/${key}`,
      })
      if (BigInt(envelope.sequence) > BigInt(maxEnvelopeSequence)) {
        maxEnvelopeSequence = envelope.sequence
      }
      if (latest === null || compareBatchCoverage({ envelope }, { envelope: latest }) > 0) {
        latest = envelope
      }
    }
  }
  return { references, maxEnvelopeSequence, latest, digest: digest.digest("hex") }
}

// An export interrupted before its signed envelope proves nothing about its content.
const listResidues = async (
  sources: RestorationBundleOptions["erasureSources"],
  alert?: (alert: RestorationAlert) => void
): Promise<BatchResidue[]> => {
  const residues: BatchResidue[] = []
  for (const { kind, destination } of sources) {
    for (const key of (await destination.residues?.()) ?? []) {
      alert?.({ code: "erasure-batch-incomplete", source: kind, key })
      residues.push({ source: kind, key, coverageAt: coverageFromBatchKey(key), sequence: null })
    }
  }
  return residues
}

const validateCoverage = async ({
  manifest,
  clock,
  maxCoverageGapMs,
  source,
  latest,
  finalExport,
  residues,
}: {
  manifest: BackupManifest
  clock: Clock
  maxCoverageGapMs: number
  source: RestorationSource | PersistedFinalExport
  latest: ErasureEnvelope | null
  // Made from the original database after its writes stopped, and not behind any valid evidence.
  finalExport: ErasureEnvelope | null
  residues: readonly BatchResidue[]
}): Promise<{ coverage: RestorationCoverage; audit: TotalLossAuditRecord | null }> => {
  if (!Number.isFinite(maxCoverageGapMs) || maxCoverageGapMs < 0) {
    throw new Error("maximum coverage gap must be a non-negative number")
  }
  const snapshotAt = parseInstant(manifest.snapshotAt, "backup snapshot instant")
  const now = await clock.now()
  let endpoint: Date
  if (source.kind !== "total-loss") {
    endpoint = source.stoppedAt
    if (Number.isNaN(endpoint.getTime())) throw new Error("write stop instant is invalid")
  } else {
    endpoint = source.lossAt ?? now
    if (Number.isNaN(endpoint.getTime())) throw new Error("loss instant is invalid")
  }
  const failures: string[] = []
  if (!latest) {
    failures.push("erasure batch is missing")
  } else {
    if (BigInt(latest.sequence) < BigInt(manifest.erasureSequence)) {
      failures.push("erasure batch sequence is older than the backup")
    }
    if (Date.parse(latest.coverageAt) < snapshotAt.getTime()) {
      failures.push("erasure batch coverage precedes the backup snapshot")
    }
  }
  const uncovered = residues.filter((residue) => isUncovered(residue, latest, finalExport))
  for (const [isSetAside, failure] of [
    [false, "an incomplete erasure batch is newer than the last valid one"],
    [true, "nothing proves that a valid erasure batch covers one that was set aside"],
  ] as const) {
    const keys = uncovered.filter(({ source }) => (source === "rejected") === isSetAside)
    if (keys.length > 0) failures.push(`${failure}: ${keys.map(({ key }) => key).join(", ")}`)
  }
  if (endpoint.getTime() < snapshotAt.getTime()) {
    failures.push("coverage end precedes the backup snapshot")
  }
  const latestCoverage = latest ? Date.parse(latest.coverageAt) : snapshotAt.getTime()
  const residualWindowMs = Math.max(0, endpoint.getTime() - latestCoverage)
  if (failures.length === 0 && residualWindowMs > maxCoverageGapMs) {
    failures.push("erasure coverage gap exceeds the configured limit")
  }
  if (source.kind !== "total-loss" && failures.length > 0) {
    // With the original database accessible there is no exception: even an owner confirmation
    // cannot bypass missing/older coverage or a failed final export.
    throw new Error(`restoration coverage is invalid: ${failures.join("; ")}`)
  }
  if (failures.length > 0) {
    const confirmation = source.kind === "total-loss" ? source.confirmation : undefined
    const valid =
      confirmation?.kind === "total-loss" &&
      typeof confirmation.owner === "string" &&
      confirmation.owner.trim() !== "" &&
      typeof confirmation.reason === "string" &&
      confirmation.reason.trim() !== "" &&
      typeof confirmation.confirmedAt === "string" &&
      !Number.isNaN(Date.parse(confirmation.confirmedAt)) &&
      typeof confirmation.audit === "function"
    if (!valid) {
      throw new Error(`restoration coverage is invalid: ${failures.join("; ")}`)
    }
    if (Date.parse(confirmation!.confirmedAt) > now.getTime()) {
      throw new Error("total-loss confirmation instant is in the future")
    }
    const audit: TotalLossAuditRecord = {
      kind: "total-loss",
      owner: confirmation!.owner.trim(),
      reason: confirmation!.reason.trim(),
      confirmedAt: confirmation!.confirmedAt,
      uncoveredFrom: latest?.coverageAt ?? manifest.snapshotAt,
      uncoveredTo: toUtcTimestamp(endpoint),
      exception: failures.join("; "),
    }
    return {
      coverage: {
        latestSequence: latest?.sequence ?? null,
        latestCoverageAt: latest?.coverageAt ?? null,
        residualWindowMs,
        totalLossException: true,
      },
      audit,
    }
  }
  return {
    coverage: {
      latestSequence: latest?.sequence ?? null,
      latestCoverageAt: latest?.coverageAt ?? null,
      residualWindowMs,
      totalLossException: false,
    },
    audit: null,
  }
}

const validateBaseline = async ({
  manifest,
  backupDirectory,
  ageIdentity,
}: {
  manifest: BackupManifest
  backupDirectory: string
  ageIdentity: string
}): Promise<Baseline> => {
  let baseline: Baseline
  try {
    const ciphertext = new Uint8Array(
      readFileSync(join(backupDirectory, manifest.files.baseline.name))
    )
    const clear = await decryptAge(ciphertext, ageIdentity)
    baseline = parseBaseline(JSON.parse(new TextDecoder().decode(clear)))
  } catch {
    throw new Error("baseline is invalid or could not be decrypted")
  }
  if (
    baseline.snapshotAt !== manifest.snapshotAt ||
    baseline.erasureSequence !== manifest.erasureSequence ||
    baseline.dump.sha256 !== manifest.files.dump.sha256 ||
    baseline.dump.size !== manifest.files.dump.size
  ) {
    throw new Error("baseline does not match the signed manifest")
  }
  return baseline
}

const readDumpCiphertext = (manifest: BackupManifest, backupDirectory: string): Uint8Array => {
  const bytes = new Uint8Array(readFileSync(join(backupDirectory, manifest.files.dump.name)))
  const digest = createHash("sha256").update(bytes).digest("hex")
  if (
    String(bytes.byteLength) !== manifest.files.dump.size ||
    digest !== manifest.files.dump.sha256
  ) {
    throw new Error("dump does not match the signed manifest")
  }
  return bytes
}

const persistFinalBatch = async ({
  source,
  signingPublicKeys,
  ageIdentity,
  batch,
}: {
  source: Extract<RestorationSource, { kind: "available" }>
  signingPublicKeys: SigningPublicKeys
  ageIdentity: string
  batch: ErasureBatch
}): Promise<FinalErasureBatch> => {
  const parsed = await parseStoredBatch({
    stored: { envelope: batch.envelope, ciphertext: batch.ciphertext },
    signingPublicKeys,
    ageIdentity,
    label: "final erasure batch",
  })
  let storedKey: string
  try {
    storedKey = (await source.destination.write(batch)).key
  } catch (error) {
    throw new Error("final erasure export could not be persisted", { cause: error })
  }
  const stored = await source.destination.read(storedKey)
  const verified = await parseStoredBatch({
    stored,
    signingPublicKeys,
    ageIdentity,
    label: "persisted final erasure batch",
  })
  if (canonicalJson(verified.envelope) !== canonicalJson(parsed.envelope)) {
    throw new Error("persisted final erasure batch differs from the exported one")
  }
  if (Buffer.compare(Buffer.from(stored.ciphertext), Buffer.from(batch.ciphertext)) !== 0) {
    throw new Error("persisted final erasure batch ciphertext differs")
  }
  return { source: "final", key: storedKey, ...verified }
}

const persistFinalExport = async ({
  source,
  signingPublicKeys,
  ageIdentity,
  minimumSequence,
  union,
  clock,
}: {
  source: Extract<RestorationSource, { kind: "available" }>
  signingPublicKeys: SigningPublicKeys
  ageIdentity: string
  minimumSequence: bigint
  union: ErasureUnion
  clock: Clock
}): Promise<FinalErasureBatch> => {
  const exported = await readFinalExport({ source, signingPublicKeys, ageIdentity })
  let batch = exported.batch
  let parsed = { envelope: exported.envelope, entries: exported.entries }
  if (BigInt(parsed.envelope.sequence) < minimumSequence) {
    if (!source.recomposeFinal || !source.auditRecomposition) {
      throw new Error("final erasure export sequence regressed")
    }
    // The regressed export final is still evidence from the accessible original database: union
    // it with every valid batch by the same union rule, never dropping an
    // entry that exists only in the regressed export.
    union.add({
      entries: parsed.entries,
      sequence: parsed.envelope.sequence,
      coverageAt: parsed.envelope.coverageAt,
      label: "the final export",
    })
    const united = union.result()
    if (BigInt(united.maxSequence) < minimumSequence) {
      throw new Error("final erasure export sequence regressed")
    }
    const exportedSequence = parsed.envelope.sequence
    const recomposed = await source.recomposeFinal({
      entries: united.entries,
      sequence: united.maxSequence,
      coverageAt: parsed.envelope.coverageAt,
      exportedSequence,
      minimumSequence: minimumSequence.toString(),
    })
    parsed = await parseStoredBatch({
      stored: { envelope: recomposed.envelope, ciphertext: recomposed.ciphertext },
      signingPublicKeys,
      ageIdentity,
      label: "recomposed final erasure batch",
    })
    if (
      canonicalJson(parsed.entries) !== canonicalJson(united.entries) ||
      parsed.envelope.sequence !== united.maxSequence
    ) {
      throw new Error("recomposed final erasure batch does not match the valid batch union")
    }
    if (BigInt(parsed.envelope.sequence) < minimumSequence) {
      throw new Error("final erasure export sequence regressed")
    }
    if (Date.parse(parsed.envelope.coverageAt) < source.stoppedAt.getTime()) {
      throw new Error("final erasure export coverage precedes the write stop")
    }
    await source.auditRecomposition({
      kind: "final-export-recomposition",
      minimumSequence: minimumSequence.toString(),
      exportedSequence,
      recomposedSequence: parsed.envelope.sequence,
      entries: parsed.entries.length,
      occurredAt: toUtcTimestamp(await clock.now()),
    })
    batch = recomposed
  }
  const final = await persistFinalBatch({ source, signingPublicKeys, ageIdentity, batch })
  union.add({
    entries: final.entries,
    sequence: final.envelope.sequence,
    coverageAt: final.envelope.coverageAt,
    label: "the final export",
  })
  return final
}

export type FinalRecompositionOptions = Pick<
  RestorationBundleOptions,
  "backupDirectory" | "signingPublicKeys" | "ageIdentity" | "clock" | "erasureSources" | "alert"
> & {
  authorization: RestorationAuthorization
  source: PersistedFinalExport
}

export type FinalRecompositionPlan = {
  manifestId: string
  finalEnvelope: ErasureEnvelope
  erasuresDigest: string
  exportedSequence: string
  minimumSequence: string
  // Union of every valid batch with the regressed export, which stays as evidence.
  sequence: string
  coverageAt: string
  entries: ErasureEntry[]
  conflicts: ErasureConflict[]
}

const minimumFinalSequence = (existing: ExistingBatches, manifest: BackupManifest): bigint => {
  const batches = BigInt(existing.maxEnvelopeSequence)
  const backup = BigInt(manifest.erasureSequence)
  return batches > backup ? batches : backup
}

const FINAL_EXPORT_FAILED = "final erasure export from the original database failed"
const readFinalExport = async ({
  source,
  signingPublicKeys,
  ageIdentity,
}: {
  source: Pick<Extract<RestorationSource, { kind: "available" }>, "stoppedAt" | "exportFinal">
  signingPublicKeys: SigningPublicKeys
  ageIdentity: string
}): Promise<{
  batch: ErasureBatch
  envelope: ErasureEnvelope
  entries: ErasureEntry[]
}> => {
  let batch: ErasureBatch
  try {
    batch = await source.exportFinal()
  } catch (error) {
    throw new Error(FINAL_EXPORT_FAILED, { cause: error })
  }
  const parsed = await parseStoredBatch({
    stored: { envelope: batch.envelope, ciphertext: batch.ciphertext },
    signingPublicKeys,
    ageIdentity,
    label: "final erasure batch",
  })
  if (Date.parse(parsed.envelope.coverageAt) < source.stoppedAt.getTime()) {
    throw new Error("final erasure export coverage precedes the write stop")
  }
  return { batch, ...parsed }
}

// The final export as the union of the batches already read it, without a second way to the storage.
const readPersistedExport = async (
  {
    source,
    erasureSources,
    signingPublicKeys,
    ageIdentity,
  }: Pick<FinalRecompositionOptions, "source" | "erasureSources" | "signingPublicKeys"> & {
    ageIdentity: string
  },
  existing: ExistingBatches
): Promise<FinalErasureBatch> => {
  const { key, stoppedAt } = source
  const known = existing.references.find((one) => one.source === "erasures" && one.key === key)
  const erasures = erasureSources.find(({ kind }) => kind === "erasures")
  if (!known || !erasures) throw new Error(FINAL_EXPORT_FAILED)
  const parsed = await parseStoredBatch({
    stored: await erasures.destination.read(key),
    signingPublicKeys,
    ageIdentity,
    label: "final erasure batch",
  })
  if (canonicalJson(parsed.envelope) !== canonicalJson(known.envelope)) {
    throw new Error("persisted final erasure batch differs from the one of the union")
  }
  if (Date.parse(parsed.envelope.coverageAt) < stoppedAt.getTime()) {
    throw new Error("final erasure export coverage precedes the write stop")
  }
  return { source: "final", key, ...parsed }
}

// The same union that `recomposeFinal` receives, for a restoration whose signing key lives in
// another job. It changes nothing; null means that the export did not regress.
export const planFinalRecomposition = async (
  options: FinalRecompositionOptions
): Promise<FinalRecompositionPlan | null> => {
  const manifest = await verifyLocalBackup({
    directory: options.backupDirectory,
    signingPublicKeys: options.signingPublicKeys,
  })
  await assertRestorationAuthorization(options.authorization, manifest, options.clock)
  const union = createErasureUnion()
  const existing = await loadExistingBatches({
    sources: options.erasureSources,
    signingPublicKeys: options.signingPublicKeys,
    ageIdentity: options.ageIdentity,
    union,
    ...(options.alert ? { alert: options.alert } : {}),
  })
  const minimumSequence = minimumFinalSequence(existing, manifest)
  const { envelope } = await readPersistedExport(options, existing)
  if (BigInt(envelope.sequence) >= minimumSequence) return null
  const united = union.result()
  if (BigInt(united.maxSequence) < minimumSequence) {
    throw new Error("final erasure export sequence regressed")
  }
  return {
    manifestId: manifest.id,
    finalEnvelope: envelope,
    erasuresDigest: existing.digest,
    exportedSequence: envelope.sequence,
    minimumSequence: minimumSequence.toString(),
    sequence: united.maxSequence,
    coverageAt: envelope.coverageAt,
    entries: united.entries,
    conflicts: united.conflicts,
  }
}

// Validates the signed manifest, baseline, dump, historical config integrity, owner inventory,
// erasure batches, final export from an accessible original database, coverage and owner
// authorization. It does not touch the restore target (Spec 004, 8.1/8.2, T31/T41).
export const validateRestorationBundle = async (
  options: RestorationBundleOptions
): Promise<ValidatedRestorationBundle> => {
  assertExecution(options)
  return validateBundle(options, true)
}

// The same checks without any effect: nothing is exported, written, recomposed, preserved or audited.
// The exception of a total loss comes in the answer, for whoever executes the plan to audit it.
export const inspectRestorationBundle = async (
  options: RestorationInspectionOptions
): Promise<ValidatedRestorationBundle> => {
  if (options.source.kind !== "persisted" && options.source.kind !== "total-loss") {
    throw new Error("restoration inspection needs a final export that is already persisted")
  }
  return validateBundle(options, false)
}

// The types already say it, and a caller without them must not restore anything without the audit or
// without the export of the original database.
const assertExecution = (options: RestorationBundleOptions): void => {
  const { performEffects } = options as { performEffects?: unknown }
  if (performEffects !== undefined && performEffects !== true) {
    throw new Error("restoration effects cannot be left out of its execution")
  }
  if (options.source.kind !== "available" && options.source.kind !== "total-loss") {
    throw new Error("restoration source must be the accessible original database or its total loss")
  }
}

const validateBundle = async (
  options: Omit<RestorationBundleOptions, "source"> & {
    source: RestorationSource | PersistedFinalExport
  },
  isExecution: boolean
): Promise<ValidatedRestorationBundle> => {
  const manifest = await verifyLocalBackup({
    directory: options.backupDirectory,
    signingPublicKeys: options.signingPublicKeys,
  })
  await assertRestorationAuthorization(options.authorization, manifest, options.clock)
  const baseline = await validateBaseline({
    manifest,
    backupDirectory: options.backupDirectory,
    ageIdentity: options.ageIdentity,
  })
  const dumpCiphertext = readDumpCiphertext(manifest, options.backupDirectory)
  const activeConfig = await validateConfigForRestoration({
    manifest,
    config: options.config,
    ageIdentity: options.ageIdentity,
  })
  const union = createErasureUnion()
  const existing = await loadExistingBatches({
    sources: options.erasureSources,
    signingPublicKeys: options.signingPublicKeys,
    ageIdentity: options.ageIdentity,
    union,
    ...(options.alert ? { alert: options.alert } : {}),
  })
  const residues = [
    ...(await listResidues(options.erasureSources, options.alert)),
    ...(options.rejectedBatches ?? []),
  ]
  let finalBatch: FinalErasureBatch | null = null
  if (options.source.kind === "persisted") {
    finalBatch = await readPersistedExport({ ...options, source: options.source }, existing)
    if (BigInt(finalBatch.envelope.sequence) < minimumFinalSequence(existing, manifest)) {
      throw new Error("final erasure export sequence regressed")
    }
  } else if (options.source.kind === "available") {
    if (options.preserveCurrentState) await options.preserveCurrentState()
    finalBatch = await persistFinalExport({
      source: options.source,
      signingPublicKeys: options.signingPublicKeys,
      ageIdentity: options.ageIdentity,
      minimumSequence: minimumFinalSequence(existing, manifest),
      union,
      clock: options.clock,
    })
  }
  const latest =
    finalBatch !== null &&
    (existing.latest === null ||
      compareBatchCoverage({ envelope: finalBatch.envelope }, { envelope: existing.latest }) > 0)
      ? finalBatch.envelope
      : existing.latest
  const maxEnvelopeSequence =
    finalBatch !== null &&
    BigInt(finalBatch.envelope.sequence) > BigInt(existing.maxEnvelopeSequence)
      ? finalBatch.envelope.sequence
      : existing.maxEnvelopeSequence
  const { coverage, audit: totalLossAudit } = await validateCoverage({
    manifest,
    clock: options.clock,
    maxCoverageGapMs: options.maxCoverageGapMs,
    source: options.source,
    latest,
    finalExport: finalBatch?.envelope ?? null,
    residues,
  })
  if (isExecution && totalLossAudit !== null && options.source.kind === "total-loss") {
    // Audited before any change; a failure here stops the restoration.
    await options.source.confirmation!.audit(totalLossAudit)
  }
  const erasures = union.result()
  for (const conflict of erasures.conflicts) options.alert?.({ code: "erasure-conflict", conflict })
  const activePackage = options.config.inventory.packages[String(activeConfig.version)]!
  return {
    manifest,
    baseline,
    dumpCiphertext,
    batches: finalBatch
      ? [
          ...existing.references,
          { source: finalBatch.source, key: finalBatch.key, envelope: finalBatch.envelope },
        ]
      : existing.references,
    finalBatch,
    erasures,
    latestCoverageAt: latest?.coverageAt ?? null,
    latestSequence: latest?.sequence ?? null,
    maxEnvelopeSequence,
    erasuresDigest: existing.digest,
    residues,
    totalLossAudit,
    activeConfig: {
      ...activeConfig,
      sha256: activePackage.sha256,
      size: activePackage.size,
    },
    coverage,
  }
}

const connectClient = async (connectionString: string): Promise<pg.Client> => {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5_000 })
  client.on("error", () => undefined)
  await client.connect()
  return client
}

const targetIsEmpty = async (client: pg.Client): Promise<boolean> => {
  const { rows } = await client.query<{ relations: string; functions: string }>(
    `select
       (select count(*)::text
          from pg_catalog.pg_class c
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
         where n.nspname in ('app', 'auth', 'pgboss', 'public')
           and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')) as relations,
       (select count(*)::text
          from pg_catalog.pg_proc p
          join pg_catalog.pg_namespace n on n.oid = p.pronamespace
         where n.nspname in ('app', 'auth', 'pgboss', 'public')) as functions`
  )
  return rows[0]?.relations === "0" && rows[0]?.functions === "0"
}

const checkRateLimitTable = async (client: pg.Client): Promise<"missing" | "ready"> => {
  const { rows: existsRows } = await client.query<{ exists: boolean }>(
    "select to_regclass('app.contact_rate_limit') is not null as exists"
  )
  if (existsRows[0]?.exists !== true) return "missing"
  const { rows } = await client.query<{ persistence: string; total: number | string }>(
    `select relpersistence::text as persistence,
            (select count(*)::int from app.contact_rate_limit) as total
       from pg_catalog.pg_class where oid = 'app.contact_rate_limit'::regclass`
  )
  if (rows[0]?.persistence !== "u" || Number(rows[0]?.total) !== 0) {
    throw new Error("the restored rate-limit table must be unlogged and empty")
  }
  return "ready"
}

const compareBaselineCounts = (
  actual: Record<string, string>,
  expected: Record<string, string>
): void => {
  const actualKeys = Object.keys(actual).sort()
  const expectedKeys = Object.keys(expected).sort()
  if (actualKeys.length !== expectedKeys.length) {
    throw new Error("restored table counts differ from the backup baseline")
  }
  for (let index = 0; index < actualKeys.length; index += 1) {
    const key = actualKeys[index]!
    if (key !== expectedKeys[index] || actual[key] !== expected[key]) {
      throw new Error("restored table counts differ from the backup baseline")
    }
  }
}

const verifyTriggerOwner = async (client: pg.Client): Promise<void> => {
  const { rows: owners } = await client.query<{ name: string; owner: string | null }>(
    `select p.proname as name, pg_catalog.pg_get_userbyid(p.proowner) as owner
       from pg_catalog.pg_proc p
      where p.oid in (
        'app.register_erasure()'::regprocedure,
        'app.erasure_registry_state(uuid,uuid)'::regprocedure
      )`
  )
  const expected = ["erasure_registry_state", "register_erasure"]
  if (
    owners.length !== expected.length ||
    expected.some((name) => !owners.some((row) => row.name === name)) ||
    owners.some((row) => row.owner !== "portfolio_erasure_trigger")
  ) {
    throw new Error("the restored erasure functions have the wrong owner")
  }
  const signatures: readonly { signature: string; worker: boolean }[] = [
    { signature: "app.register_erasure()", worker: false },
    { signature: "app.erasure_registry_state(uuid,uuid)", worker: true },
  ]
  for (const { signature, worker } of signatures) {
    const { rows } = await client.query<{
      worker: boolean
      api: boolean
      backup: boolean
      public_grants: number
    }>(
      `select
         pg_catalog.has_function_privilege('portfolio_worker', $1::regprocedure, 'EXECUTE') as worker,
         pg_catalog.has_function_privilege('portfolio_api', $1::regprocedure, 'EXECUTE') as api,
         pg_catalog.has_function_privilege('portfolio_backup', $1::regprocedure, 'EXECUTE') as backup,
         (select count(*)::int
            from pg_catalog.pg_proc p,
                 lateral pg_catalog.aclexplode(
                   coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
                 ) a
           where p.oid = $1::regprocedure and a.grantee = 0) as public_grants`,
      [signature]
    )
    const acl = rows[0]
    if (!acl || acl.worker !== worker || acl.api || acl.backup || acl.public_grants !== 0) {
      throw new Error("the restored erasure function privileges are invalid")
    }
  }
}

// Everything that must be erased or kept in the restored database, with its sources united.
export const expectedErasures = (
  bundle: ValidatedRestorationBundle,
  databases: readonly ErasureKnowledge[]
): ReturnType<typeof uniteKnownErasures> =>
  uniteKnownErasures(
    { ...bundle.erasures, coverageAt: bundle.latestCoverageAt ?? bundle.manifest.snapshotAt },
    databases
  )

const applyRestorationMerge = async (
  client: pg.Client,
  bundle: ValidatedRestorationBundle,
  loaded: ErasureKnowledge,
  clock: Clock
): Promise<{ report: RestorationMergeReport; expected: ExpectedErasures }> => {
  const now = await clock.now()
  await client.query("lock table app.erasure_registry in exclusive mode")
  const merged = expectedErasures(bundle, [loaded, await readKnownErasures(client)])
  const externalMax =
    BigInt(bundle.maxEnvelopeSequence) > BigInt(bundle.manifest.erasureSequence)
      ? bundle.maxEnvelopeSequence
      : bundle.manifest.erasureSequence
  if (
    BigInt(merged.maxSequence) < BigInt(bundle.manifest.erasureSequence) ||
    BigInt(externalMax) < BigInt(bundle.manifest.erasureSequence)
  ) {
    throw new Error("erasure registry regressed below the backup sequence")
  }
  const organizations = [...new Set(merged.entries.map((entry) => entry.organizationId))]
  if (organizations.length > 0) {
    const { rows } = await client.query<{ id: string }>(
      "select id::text as id from app.organization where id = any($1::uuid[])",
      [organizations]
    )
    if (rows.length !== organizations.length) {
      throw new Error("erasure registry references an organization missing from the restore")
    }
  }

  // A sequence is never reused or reduced: neither one that the envelopes and the manifest know, nor
  // one that the generator of the backup already gave, whose row may be lost.
  const given = (await readNextErasureSequence(client)) - 1n
  const outside = BigInt(externalMax)
  const { entries: rowsToInsert, maxSequence: maxUsed } = assignSequences(
    merged.entries,
    given > outside ? given : outside
  )

  await client.query("delete from app.erasure_registry")
  for (const row of rowsToInsert) {
    await client.query(
      `insert into app.erasure_registry
           (organization_id, operation_id, message_id, state, state_version, reason, occurred_at, sequence)
         values ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::bigint)`,
      [
        row.organizationId,
        row.operationId,
        row.messageId,
        row.state,
        row.stateVersion,
        row.reason,
        new Date(row.occurredAt),
        row.sequence,
      ]
    )
  }
  if (maxUsed !== "0") {
    await client.query("select setval('app.erasure_registry_sequence', $1::bigint, true)", [
      maxUsed,
    ])
  } else {
    await client.query("select setval('app.erasure_registry_sequence', 1, false)")
  }

  const erasedMessages = new Set<string>()
  let completedOperations = 0
  let discardedJobs = 0
  for (const entry of rowsToInsert) {
    const { rows: operations } = await client.query<{
      actor_key: string
      status: string
      resource_id: string | null
    }>(
      `select actor_key, status, resource_id::text as resource_id
           from app.operation
          where organization_id = $1::uuid and id = $2::uuid and action = 'contact-message.erase'
            for update`,
      [entry.organizationId, entry.operationId]
    )
    const operation = operations[0]
    if (operation?.resource_id && operation.resource_id !== entry.messageId) {
      throw new Error("operation and erasure registry disagree on the message")
    }
    if (erasesMessage(entry)) {
      const updated = await client.query(
        `update app.contact_message
              set name = null, email = null, message = null,
                  erased_at = coalesce(erased_at, $3)
            where organization_id = $1::uuid and id = $2::uuid
            returning id`,
        [entry.organizationId, entry.messageId, now]
      )
      if (updated.rowCount && updated.rowCount > 0) {
        erasedMessages.add(`${entry.organizationId}:${entry.messageId}`)
      }
      // messages.erase also removes the submission idempotency record with personal data.
      await client.query(
        `delete from app.operation
            where organization_id = $1::uuid and action = 'contact-message.submit'
              and resource_id = $2::uuid`,
        [entry.organizationId, entry.messageId]
      )
    }

    if (
      entry.state === "pending" &&
      operation &&
      operation.status !== "pending" &&
      operation.status !== "succeeded"
    ) {
      throw new Error("pending erasure registry entry conflicts with a terminal operation")
    }
    if (!erasesMessage(entry)) {
      if (operation?.status === "pending") {
        const status = entry.reason === "failed" ? "failed" : "denied"
        await client.query(
          `update app.operation
                set status = $3, result = $4::jsonb, completed_at = $5
              where organization_id = $1::uuid and id = $2::uuid and status = 'pending'`,
          [
            entry.organizationId,
            entry.operationId,
            status,
            JSON.stringify({ reason: entry.reason ?? "denied" }),
            now,
          ]
        )
        completedOperations += 1
      }
    } else if (operation?.status === "pending") {
      await client.query(
        `update app.operation
              set status = 'succeeded', result = $3::jsonb, completed_at = $4
            where organization_id = $1::uuid and id = $2::uuid and status = 'pending'`,
        [entry.organizationId, entry.operationId, JSON.stringify({ outcome: "erased" }), now]
      )
      completedOperations += 1
    } else if (entry.state === "pending") {
      // No operation (post-snapshot request) or a terminal succeeded operation: the deferred
      // trigger will not fire, so the applied pending entry becomes done here.
      await client.query(
        `update app.erasure_registry
              set state = 'done', state_version = 2, reason = null,
                  occurred_at = $3, sequence = nextval('app.erasure_registry_sequence')
            where organization_id = $1::uuid and operation_id = $2::uuid`,
        [entry.organizationId, entry.operationId, now]
      )
    }

    const decision = erasesMessage(entry) ? "allowed" : "denied"
    const reason = erasesMessage(entry) ? null : (entry.reason ?? "denied")
    await client.query(
      `insert into app.audit_entry
           (organization_id, id, actor_key, action, resource_type, resource_id, decision, reason,
            operation_id, trace_id, occurred_at)
         values ($1::uuid, $2::uuid, $3, 'contact-message.erase', 'contact-message', $4::uuid,
                 $5, $6, $7::uuid, null, $8)
         on conflict do nothing`,
      [
        entry.organizationId,
        randomUUID(),
        operation?.actor_key ?? "system:restoration",
        entry.messageId,
        decision,
        reason,
        entry.operationId,
        now,
      ]
    )

    const discarded = await client.query(
      `delete from pgboss.job
          where name = any($3::text[])
            and data->>'organizationId' = $1
            and data->>'operationId' = $2`,
      [entry.organizationId, entry.operationId, ["contact.erase", "contact.erase.dead"]]
    )
    discardedJobs += discarded.rowCount ?? 0
  }
  // Already without content in the backup, whatever the registry says about them.
  await client.query(
    `update app.contact_message
        set name = null, email = null, message = null, erased_at = coalesce(erased_at, $2)
      where organization_id::text || ':' || id::text = any($1::text[])
        and (erased_at is null or name is not null or email is not null or message is not null)`,
    [merged.erasedMessages, now]
  )
  // The same erasure as the ones of the requests: the record of the submission goes too, and the
  // decision is audited. A message that no request erases has no operation to name.
  await client.query(
    `delete from app.operation
      where action = 'contact-message.submit'
        and organization_id::text || ':' || resource_id::text = any($1::text[])`,
    [merged.erasedMessages]
  )
  const requested = new Set(
    merged.entries
      .filter(erasesMessage)
      .map(({ organizationId, messageId }) => `${organizationId}:${messageId}`)
  )
  for (const message of merged.erasedMessages.filter((key) => !requested.has(key))) {
    const [organizationId, messageId] = message.split(":")
    await client.query(
      `insert into app.audit_entry
           (organization_id, id, actor_key, action, resource_type, resource_id, decision, reason,
            operation_id, trace_id, occurred_at)
       select $1::uuid, $2::uuid, 'system:restoration', 'contact-message.erase', 'contact-message',
              $3::uuid, 'allowed', 'erased_without_request', null, null, $4
        where not exists (
          select 1 from app.audit_entry
           where organization_id = $1::uuid and resource_id = $3::uuid
             and actor_key = 'system:restoration' and reason = 'erased_without_request')`,
      [organizationId, randomUUID(), messageId, now]
    )
  }
  return {
    report: {
      mergedEntries: rowsToInsert.length,
      erasedMessages: erasedMessages.size,
      completedOperations,
      discardedJobs,
      failedRequests: merged.failedRequests,
      conflicts: merged.conflicts,
      maxSequence: maxUsed,
    },
    expected: {
      entries: closePending(merged.entries),
      erasedMessages: merged.erasedMessages,
    },
  }
}

// Every request is closed by the merge: a pending one erases its message and becomes done.
export const closePending = (entries: readonly ErasureEntry[]): ErasureEntry[] =>
  entries.map((entry) =>
    entry.state === "pending"
      ? { ...entry, state: "done" as const, stateVersion: 2 as const }
      : entry
  )

// Deletes every session, verification and OAuth token of auth.account and revokes all grants
// (Spec 004, 8.2). The owner only returns through an explicit bootstrap after this step.
const sanitizeRestoredAuth = async (client: pg.Client, now: Date): Promise<SanitizedAuthResult> => {
  const sessions = await client.query("delete from auth.session")
  const verifications = await client.query("delete from auth.verification")
  const accounts = await client.query(
    `update auth.account
        set access_token = null, refresh_token = null, id_token = null,
            access_token_expires_at = null, refresh_token_expires_at = null,
            scope = null, password = null, updated_at = $1`,
    [now]
  )
  const grants = await client.query(
    `update app.access_grant
        set revoked_at = coalesce(revoked_at, $1)`,
    [now]
  )
  return {
    deletedSessions: sessions.rowCount ?? 0,
    deletedVerifications: verifications.rowCount ?? 0,
    clearedOauthAccounts: accounts.rowCount ?? 0,
    revokedGrants: grants.rowCount ?? 0,
  }
}

type FusionResult = {
  merge: RestorationMergeReport
  sanitized: SanitizedAuthResult
  expected: ExpectedErasures
}

// One transaction: a restored database is never seen with the old erasures applied and the old
// access still valid, and an interruption leaves it as it was before.
const fuseAndSanitize = async (
  client: pg.Client,
  bundle: ValidatedRestorationBundle,
  loaded: ErasureKnowledge,
  clock: Clock
): Promise<FusionResult> => {
  await client.query("begin")
  try {
    const { report, expected } = await applyRestorationMerge(client, bundle, loaded, clock)
    const sanitized = await sanitizeRestoredAuth(client, await clock.now())
    await client.query("commit")
    return { merge: report, sanitized, expected }
  } catch (error) {
    await client.query("rollback").catch(() => undefined)
    throw error
  }
}

const writeClearDump = (path: string, bytes: Uint8Array): void => {
  writeFileSync(path, bytes, { mode: 0o600, flag: "wx" })
  chmodSync(path, 0o600)
  const stat = lstatSync(path)
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new Error("restoration temporary dump is not private")
  }
}

// Real termination signals abort pg_restore and remove every clear temp directory before the process
// exits with the signal code.
const RESTORATION_SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const
type RestorationTerminationSignal = keyof typeof RESTORATION_SIGNAL_EXIT_CODES

export const withRestorationLock = async <T>(
  {
    lockDirectory,
    tempRoot,
    signal,
  }: {
    // One lock for the working directory: the download and every restoration stage take it here.
    lockDirectory: string
    // Where the clear dump lives while pg_restore reads it. Only a load has one.
    tempRoot?: string
    signal?: AbortSignal
  },
  work: (operation: { signal: AbortSignal; abortIfRequested: () => void }) => Promise<T>
): Promise<T> => {
  const restoreLock = await acquireOperationLock(lockDirectory)
  const controller = new AbortController()
  let termination: RestorationTerminationSignal | null = null
  let watchdog: NodeJS.Timeout | undefined
  const onExternalAbort = () => controller.abort()
  const handleSignal = (received: RestorationTerminationSignal) => {
    if (termination !== null) return
    termination = received
    const exitCode = RESTORATION_SIGNAL_EXIT_CODES[received]
    process.exitCode = exitCode
    controller.abort()
    cleanupActiveTempDirectories()
    watchdog = setTimeout(() => {
      cleanupActiveTempDirectories()
      process.exit(exitCode)
    }, 5_000)
  }
  const onSighup = () => handleSignal("SIGHUP")
  const onSigint = () => handleSignal("SIGINT")
  const onSigterm = () => handleSignal("SIGTERM")
  try {
    // Scan residuals only while holding the temp-root lock, before any refusal (authorization,
    // target state or validation), like local backup: a SIGKILL/OOM never leaves a clear dump
    // indefinitely, and a concurrent restore can never sweep an active dump.
    if (tempRoot !== undefined) scanResiduals(tempRoot, "portfolio-restore-")
    if (signal?.aborted) controller.abort()
    else signal?.addEventListener("abort", onExternalAbort, { once: true })
    process.on("SIGHUP", onSighup)
    process.on("SIGINT", onSigint)
    process.on("SIGTERM", onSigterm)
    return await work({
      signal: controller.signal,
      abortIfRequested: () => {
        if (controller.signal.aborted) throw new Error("restore aborted")
      },
    })
  } finally {
    if (watchdog) clearTimeout(watchdog)
    signal?.removeEventListener("abort", onExternalAbort)
    process.off("SIGHUP", onSighup)
    process.off("SIGINT", onSigint)
    process.off("SIGTERM", onSigterm)
    restoreLock.release()
  }
}

const REVOCATION_REQUIRED =
  "GitHub application revocation evidence is required before restoring an incident"

export const assertIncident = (
  incident: GithubRevocationEvidence | undefined,
  source: Pick<RestorationSource | PersistedFinalExport, "kind">
): void => {
  if (!incident) {
    if (source.kind !== "total-loss") return
    throw new Error(
      "GitHub application revocation evidence or an explicit no-incident declaration is required before a total-loss restoration"
    )
  }
  if (incident.noIncident === true) {
    if (incident.confirmed === true) throw new Error(REVOCATION_REQUIRED)
  } else if (
    incident.confirmed !== true ||
    typeof incident.evidence !== "string" ||
    incident.evidence.trim() === ""
  ) {
    throw new Error(REVOCATION_REQUIRED)
  }
}

export const withDatabase = async <T>(
  connectionString: string,
  work: (client: pg.Client) => Promise<T>
): Promise<T> => {
  const client = await connectClient(connectionString)
  try {
    return await work(client)
  } finally {
    await client.end().catch(() => undefined)
  }
}

export const assertRestoreTargetIsEmpty = (connectionString: string): Promise<void> =>
  withDatabase(connectionString, async (client) => {
    if (!(await targetIsEmpty(client))) throw new Error("restore target database is not empty")
  })

type RestorationTools = Pick<RestorationTargetOptions, "connectionString" | "pgRestoreBinary">

// Loads the validated dump into the empty target and compares it with the signed baseline before
// anything changes. Answers with the erasures that the backup itself knows.
export const loadBackup = async (
  target: RestorationTools & { tempRoot: string },
  bundle: ValidatedRestorationBundle,
  ageIdentity: string,
  { signal, abortIfRequested }: { signal: AbortSignal; abortIfRequested: () => void }
): Promise<KnownErasures> => {
  await assertRestoreTargetIsEmpty(target.connectionString)
  abortIfRequested()
  await withTempDirectory(
    { root: target.tempRoot, prefix: "portfolio-restore-" },
    async (tempDirectory) => {
      abortIfRequested()
      const clearDump = await decryptAge(bundle.dumpCiphertext, ageIdentity)
      const clearDumpPath = join(tempDirectory, "database.dump")
      writeClearDump(clearDumpPath, clearDump)
      try {
        await traceStage("pg_restore --list", () =>
          verifyDump({ path: clearDumpPath, binary: target.pgRestoreBinary, signal })
        )
        abortIfRequested()
        await traceStage("pg_restore", () =>
          runPgRestore({
            connectionString: target.connectionString,
            inputPath: clearDumpPath,
            binary: target.pgRestoreBinary,
            signal,
          })
        )
      } finally {
        rmSync(clearDumpPath, { force: true })
      }
    }
  )
  abortIfRequested()
  return withDatabase(target.connectionString, async (client) => {
    compareBaselineCounts(await readTableCounts(client), bundle.baseline.counts)
    if ((await readMigrationsHash(client)) !== bundle.baseline.migrationsHash) {
      throw new Error("restored migration hash differs from the backup baseline")
    }
    await checkRateLimitTable(client)
    if (bundle.baseline.counts["app.contact_rate_limit"] !== undefined) {
      throw new Error("the rate-limit table never enters the backup baseline")
    }
    return readKnownErasures(client)
  })
}

export const assertMigrated = async (
  client: pg.Client,
  expectedMigrationsHash: string
): Promise<void> => {
  if ((await readMigrationsHash(client)) !== expectedMigrationsHash) {
    throw new Error("migrations did not reach the expected hash")
  }
  if ((await checkRateLimitTable(client)) !== "ready") {
    throw new Error("the restored rate-limit table is missing after migrations")
  }
  await verifyTriggerOwner(client)
}

export const mergeErasures = (
  target: Pick<RestorationTargetOptions, "connectionString" | "expectedMigrationsHash">,
  bundle: ValidatedRestorationBundle,
  loaded: ErasureKnowledge,
  clock: Clock
): Promise<FusionResult> =>
  withDatabase(target.connectionString, async (client) => {
    await assertMigrated(client, target.expectedMigrationsHash)
    return fuseAndSanitize(client, bundle, loaded, clock)
  })

// Restores a validated local backup into a new, empty, already provisioned database through the
// migration login, runs the destination release migrations, then the 8.1 fusion, sanitization and
// explicit owner bootstrap (Spec 004, 8.2). Any failure stops before traffic and never touches the
// active database.
export const restoreIsolatedDatabase = async (
  options: RestoreIsolatedDatabaseOptions
): Promise<IsolatedRestoreResult> => {
  const { target } = options
  const tempRoot = target.tempRoot ?? join(tmpdir(), "portfolio-restoration")
  return withRestorationLock(
    { lockDirectory: tempRoot, tempRoot, signal: target.signal },
    async (operation) => {
      if (target.sanitize === false) {
        throw new Error("restorations always sanitize restored authentication")
      }
      if (typeof target.bootstrapOwner !== "function") {
        throw new Error("restoration requires an explicit owner bootstrap")
      }
      assertIncident(options.incident, options.bundle.source)
      operation.abortIfRequested()
      const bundle = await traceStage("validate", () => validateRestorationBundle(options.bundle))
      operation.abortIfRequested()
      const loaded = await loadBackup(
        { ...target, tempRoot },
        bundle,
        options.bundle.ageIdentity,
        operation
      )
      operation.abortIfRequested()
      await traceStage("migrate", () => target.migrate(target.connectionString))
      operation.abortIfRequested()
      const { merge, sanitized } = await traceStage("merge", () =>
        mergeErasures(target, bundle, loaded, options.bundle.clock)
      )
      operation.abortIfRequested()
      await traceStage("bootstrap-owner", () => target.bootstrapOwner())
      operation.abortIfRequested()
      return {
        manifestId: bundle.manifest.id,
        activeConfig: bundle.activeConfig,
        coverage: bundle.coverage,
        merge,
        sanitized,
        bootstrapRan: true,
      }
    }
  )
}
