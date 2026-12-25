import { randomUUID, createHash } from "node:crypto"
import { chmodSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import pg from "pg"

import { toUtcTimestamp, type Clock } from "./clock.ts"
import { canonicalJson, decryptAge } from "./crypto.ts"
import {
  coverageFromBatchKey,
  type ErasureDestination,
  type StoredErasureBatch,
} from "./erasure-destination.ts"
import { decryptErasureBatch, type ErasureBatch } from "./erasure-export.ts"
import { mergeErasureRegistry, type FailedErasureRequest } from "./erasure-merge.ts"
import {
  erasureEntrySchema,
  erasureEnvelopeSchema,
  parseBaseline,
  parseErasureEnvelope,
  utcTimestampSchema,
  type BackupManifest,
  type Baseline,
  type ErasureEntry,
  type ErasureEnvelope,
} from "./formats.ts"
import { acquireOperationLock } from "./lock.ts"
import { verifyLocalBackup, type SigningPublicKeys } from "./local-retention.ts"
import { runPgRestore, verifyDump } from "./pg-tools.ts"
import { resolveSigningPublicKey } from "./signing-keys.ts"
import {
  validateConfigForRestoration,
  type ActiveRestoredConfig,
  type ConfigRestorationOptions,
} from "./restoration-config.ts"
import { readMigrationsHash, readTableCounts } from "./snapshot.ts"
import { scanResiduals, cleanupActiveTempDirectories, withTempDirectory } from "./temp.ts"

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

export type ValidatedErasureBatch = {
  source: "erasures" | "hold" | "final"
  key: string
  envelope: ErasureEnvelope
  entries: ErasureEntry[]
}

export type RestorationAlert = {
  code: "erasure-batch-rejected" | "erasure-batch-incomplete"
  source: "erasures" | "hold"
  key: string
}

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
  activeConfig: ActiveRestoredConfig
  coverage: RestorationCoverage
}

export type RestorationBundleOptions = {
  backupDirectory: string
  signingPublicKeys: SigningPublicKeys
  ageIdentity: string
  clock: Clock
  config: ConfigRestorationOptions
  erasureSources: readonly {
    kind: "erasures" | "hold"
    destination: ErasureDestination
  }[]
  maxCoverageGapMs: number
  source: RestorationSource
  authorization: RestorationAuthorization
  preserveCurrentState?: () => Promise<void>
  alert?: (alert: RestorationAlert) => void
}

export type RestorationMergeReport = {
  mergedEntries: number
  erasedMessages: number
  completedOperations: number
  discardedJobs: number
  failedRequests: FailedErasureRequest[]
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
  let entries: ErasureEntry[]
  try {
    envelope = parseErasureEnvelope(stored.envelope, publicKey, stored.ciphertext)
    entries = await decryptErasureBatch({
      envelope,
      ciphertext: stored.ciphertext,
      ageIdentity,
      signingPublicKey: publicKey,
    })
    validateEntriesAgainstEnvelope(entries, envelope)
  } catch {
    throw new Error(`${label} is invalid`)
  }
  return { envelope, entries }
}

const compareBatchCoverage = (
  left: { envelope: ErasureEnvelope },
  right: { envelope: ErasureEnvelope }
): number => {
  const sequence = BigInt(left.envelope.sequence) - BigInt(right.envelope.sequence)
  if (sequence !== 0n) return sequence > 0n ? 1 : -1
  return Date.parse(left.envelope.coverageAt) - Date.parse(right.envelope.coverageAt)
}

const loadExistingBatches = async ({
  sources,
  signingPublicKeys,
  ageIdentity,
  alert,
}: {
  sources: RestorationBundleOptions["erasureSources"]
  signingPublicKeys: SigningPublicKeys
  ageIdentity: string
  alert?: (alert: RestorationAlert) => void
}): Promise<ValidatedErasureBatch[]> => {
  const batches: ValidatedErasureBatch[] = []
  for (const source of sources) {
    if (typeof source.destination.list !== "function") {
      throw new Error("erasure destination cannot list batches")
    }
    const keys = await source.destination.list()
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
        throw error
      }
      batches.push({ source: source.kind, key, ...parsed })
    }
  }
  return batches
}

// An export interrupted before its signed envelope proves nothing about its content. When it is
// newer than every valid batch, erasures requested in between may exist only there.
const listResidues = async (
  sources: RestorationBundleOptions["erasureSources"],
  alert?: (alert: RestorationAlert) => void
): Promise<string[]> => {
  const residues: string[] = []
  for (const { kind, destination } of sources) {
    for (const key of (await destination.residues?.()) ?? []) {
      alert?.({ code: "erasure-batch-incomplete", source: kind, key })
      residues.push(key)
    }
  }
  return residues
}

const validateCoverage = async ({
  manifest,
  clock,
  maxCoverageGapMs,
  source,
  batches,
  residues,
}: {
  manifest: BackupManifest
  clock: Clock
  maxCoverageGapMs: number
  source: RestorationSource
  batches: ValidatedErasureBatch[]
  residues: readonly string[]
}): Promise<RestorationCoverage> => {
  if (!Number.isFinite(maxCoverageGapMs) || maxCoverageGapMs < 0) {
    throw new Error("maximum coverage gap must be a non-negative number")
  }
  const snapshotAt = parseInstant(manifest.snapshotAt, "backup snapshot instant")
  const latest = [...batches].sort(compareBatchCoverage).at(-1)
  const now = await clock.now()
  let endpoint: Date
  if (source.kind === "available") {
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
    if (BigInt(latest.envelope.sequence) < BigInt(manifest.erasureSequence)) {
      failures.push("erasure batch sequence is older than the backup")
    }
    if (Date.parse(latest.envelope.coverageAt) < snapshotAt.getTime()) {
      failures.push("erasure batch coverage precedes the backup snapshot")
    }
  }
  const covered = latest ? Date.parse(latest.envelope.coverageAt) : -Infinity
  const newer = residues.filter((key) => (coverageFromBatchKey(key) ?? Infinity) >= covered)
  if (newer.length > 0) {
    failures.push(
      `an incomplete erasure batch is newer than the last valid one: ${newer.join(", ")}`
    )
  }
  if (endpoint.getTime() < snapshotAt.getTime()) {
    failures.push("coverage end precedes the backup snapshot")
  }
  const latestCoverage = latest ? Date.parse(latest.envelope.coverageAt) : snapshotAt.getTime()
  const residualWindowMs = Math.max(0, endpoint.getTime() - latestCoverage)
  if (failures.length === 0 && residualWindowMs > maxCoverageGapMs) {
    failures.push("erasure coverage gap exceeds the configured limit")
  }
  if (source.kind === "available" && failures.length > 0) {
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
    await confirmation!.audit({
      kind: "total-loss",
      owner: confirmation!.owner.trim(),
      reason: confirmation!.reason.trim(),
      confirmedAt: confirmation!.confirmedAt,
      uncoveredFrom: latest?.envelope.coverageAt ?? manifest.snapshotAt,
      uncoveredTo: toUtcTimestamp(endpoint),
      exception: failures.join("; "),
    })
    return {
      latestSequence: latest?.envelope.sequence ?? null,
      latestCoverageAt: latest?.envelope.coverageAt ?? null,
      residualWindowMs,
      totalLossException: true,
    }
  }
  return {
    latestSequence: latest?.envelope.sequence ?? null,
    latestCoverageAt: latest?.envelope.coverageAt ?? null,
    residualWindowMs,
    totalLossException: false,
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
}): Promise<ValidatedErasureBatch> => {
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
  existingBatches,
  clock,
}: {
  source: Extract<RestorationSource, { kind: "available" }>
  signingPublicKeys: SigningPublicKeys
  ageIdentity: string
  minimumSequence: bigint
  existingBatches: readonly ValidatedErasureBatch[]
  clock: Clock
}): Promise<ValidatedErasureBatch> => {
  let batch: ErasureBatch
  try {
    batch = await source.exportFinal()
  } catch (error) {
    throw new Error("final erasure export from the original database failed", { cause: error })
  }
  let parsed = await parseStoredBatch({
    stored: { envelope: batch.envelope, ciphertext: batch.ciphertext },
    signingPublicKeys,
    ageIdentity,
    label: "final erasure batch",
  })
  if (Date.parse(parsed.envelope.coverageAt) < source.stoppedAt.getTime()) {
    throw new Error("final erasure export coverage precedes the write stop")
  }
  if (BigInt(parsed.envelope.sequence) < minimumSequence) {
    if (!source.recomposeFinal || !source.auditRecomposition) {
      throw new Error("final erasure export sequence regressed")
    }
    // The regressed export final is still evidence from the accessible original database: union
    // it with every valid batch by the same stateVersion and sequence rules, never dropping an
    // entry that exists only in the regressed export.
    const union = mergeErasureRegistry(
      [],
      [
        ...existingBatches.map((existing) => ({
          entries: existing.entries,
          sequence: existing.envelope.sequence,
          coverageAt: existing.envelope.coverageAt,
        })),
        {
          entries: parsed.entries,
          sequence: parsed.envelope.sequence,
          coverageAt: parsed.envelope.coverageAt,
        },
      ]
    )
    if (BigInt(union.maxSequence) < minimumSequence) {
      throw new Error("final erasure export sequence regressed")
    }
    const exportedSequence = parsed.envelope.sequence
    const recomposed = await source.recomposeFinal({
      entries: union.entries,
      sequence: union.maxSequence,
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
      canonicalJson(parsed.entries) !== canonicalJson(union.entries) ||
      parsed.envelope.sequence !== union.maxSequence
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
  return persistFinalBatch({ source, signingPublicKeys, ageIdentity, batch })
}

// Validates the signed manifest, baseline, dump, historical config integrity, owner inventory,
// erasure batches, final export from an accessible original database, coverage and owner
// authorization. It does not touch the restore target (Spec 004, 8.1/8.2, T31/T41).
export const validateRestorationBundle = async (
  options: RestorationBundleOptions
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
  const batches = await loadExistingBatches({
    sources: options.erasureSources,
    signingPublicKeys: options.signingPublicKeys,
    ageIdentity: options.ageIdentity,
    ...(options.alert ? { alert: options.alert } : {}),
  })
  const residues = await listResidues(options.erasureSources, options.alert)
  if (options.source.kind === "available") {
    if (options.preserveCurrentState) await options.preserveCurrentState()
    const minimumSequence = batches.reduce((max, batch) => {
      const sequence = BigInt(batch.envelope.sequence)
      return sequence > max ? sequence : max
    }, BigInt(manifest.erasureSequence))
    batches.push(
      await persistFinalExport({
        source: options.source,
        signingPublicKeys: options.signingPublicKeys,
        ageIdentity: options.ageIdentity,
        minimumSequence,
        existingBatches: batches,
        clock: options.clock,
      })
    )
  }
  const coverage = await validateCoverage({
    manifest,
    clock: options.clock,
    maxCoverageGapMs: options.maxCoverageGapMs,
    source: options.source,
    batches,
    residues,
  })
  return { manifest, baseline, dumpCiphertext, batches, activeConfig, coverage }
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

export const readRegistryEntries = async (client: pg.Client): Promise<ErasureEntry[]> => {
  const { rows } = await client.query<{
    organization_id: string
    operation_id: string
    message_id: string
    occurred_at: Date | string
    state: string
    state_version: number | string
    reason: string | null
    sequence: string
  }>(
    `select organization_id::text as organization_id, operation_id::text as operation_id,
            message_id::text as message_id, occurred_at, state, state_version, reason,
            sequence::text as sequence
       from app.erasure_registry
      order by sequence, organization_id, operation_id`
  )
  return rows.map((row) =>
    erasureEntrySchema.parse({
      organizationId: row.organization_id,
      operationId: row.operation_id,
      messageId: row.message_id,
      occurredAt: toUtcTimestamp(new Date(row.occurred_at)),
      state: row.state,
      stateVersion: Number(row.state_version),
      reason: row.reason,
      sequence: row.sequence,
    })
  )
}

const applyRestorationMerge = async (
  client: pg.Client,
  bundle: ValidatedRestorationBundle,
  clock: Clock
): Promise<RestorationMergeReport> => {
  const now = await clock.now()
  await client.query("lock table app.erasure_registry in exclusive mode")
  const snapshotEntries = await readRegistryEntries(client)
  const merged = mergeErasureRegistry(
    snapshotEntries,
    bundle.batches.map((batch) => ({
      entries: batch.entries,
      sequence: batch.envelope.sequence,
      coverageAt: batch.envelope.coverageAt,
    }))
  )
  const externalMax = bundle.batches.reduce(
    (max, batch) => (BigInt(batch.envelope.sequence) > BigInt(max) ? batch.envelope.sequence : max),
    bundle.manifest.erasureSequence
  )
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

  // A sequence is never reused or reduced. Legacy batches carry placeholder 0; collisions are
  // reassigned above every observed maximum before the generator is advanced.
  let baseMax = BigInt(externalMax)
  let next = baseMax + 1n
  const used = new Set<string>()
  const rowsToInsert = merged.entries.map((entry) => {
    let sequence = BigInt(entry.sequence)
    if (baseMax < sequence) baseMax = sequence
    let text = sequence.toString()
    if (used.has(text)) {
      sequence = next
      next += 1n
      text = sequence.toString()
    }
    used.add(text)
    if (sequence > baseMax) baseMax = sequence
    return { ...entry, sequence: text }
  })
  let maxUsed = baseMax
  for (const row of rowsToInsert) {
    const sequence = BigInt(row.sequence)
    if (sequence > maxUsed) maxUsed = sequence
  }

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
  if (maxUsed > 0n) {
    await client.query("select setval('app.erasure_registry_sequence', $1::bigint, true)", [
      maxUsed.toString(),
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
    const erasesMessage = entry.state === "done" || entry.state === "pending"
    if (erasesMessage) {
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
    if (entry.state === "denied") {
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

    const decision = entry.state === "denied" ? "denied" : "allowed"
    const reason = entry.state === "denied" ? (entry.reason ?? "denied") : null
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
  return {
    mergedEntries: rowsToInsert.length,
    erasedMessages: erasedMessages.size,
    completedOperations,
    discardedJobs,
    failedRequests: merged.failedRequests,
    maxSequence: maxUsed.toString(),
  }
}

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

// One transaction: a restored database is never seen with the old erasures applied and the old
// access still valid, and an interruption leaves it as it was before.
const fuseAndSanitize = async (
  client: pg.Client,
  bundle: ValidatedRestorationBundle,
  clock: Clock
): Promise<{ merge: RestorationMergeReport; sanitized: SanitizedAuthResult }> => {
  await client.query("begin")
  try {
    const merge = await applyRestorationMerge(client, bundle, clock)
    const sanitized = await sanitizeRestoredAuth(client, await clock.now())
    await client.query("commit")
    return { merge, sanitized }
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
  { tempRoot, signal }: { tempRoot: string; signal?: AbortSignal },
  work: (operation: { signal: AbortSignal; abortIfRequested: () => void }) => Promise<T>
): Promise<T> => {
  const restoreLock = await acquireOperationLock(tempRoot)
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
    scanResiduals(tempRoot, "portfolio-restore-")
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
  source: RestorationSource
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
// anything changes.
export const loadBackup = async (
  target: RestorationTools & { tempRoot: string },
  bundle: ValidatedRestorationBundle,
  ageIdentity: string,
  { signal, abortIfRequested }: { signal: AbortSignal; abortIfRequested: () => void }
): Promise<void> => {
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
        await verifyDump({ path: clearDumpPath, binary: target.pgRestoreBinary, signal })
        abortIfRequested()
        await runPgRestore({
          connectionString: target.connectionString,
          inputPath: clearDumpPath,
          binary: target.pgRestoreBinary,
          signal,
        })
      } finally {
        rmSync(clearDumpPath, { force: true })
      }
    }
  )
  abortIfRequested()
  await withDatabase(target.connectionString, async (client) => {
    compareBaselineCounts(await readTableCounts(client), bundle.baseline.counts)
    if ((await readMigrationsHash(client)) !== bundle.baseline.migrationsHash) {
      throw new Error("restored migration hash differs from the backup baseline")
    }
    await checkRateLimitTable(client)
    if (bundle.baseline.counts["app.contact_rate_limit"] !== undefined) {
      throw new Error("the rate-limit table never enters the backup baseline")
    }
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
  clock: Clock
): Promise<{ merge: RestorationMergeReport; sanitized: SanitizedAuthResult }> =>
  withDatabase(target.connectionString, async (client) => {
    await assertMigrated(client, target.expectedMigrationsHash)
    return fuseAndSanitize(client, bundle, clock)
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
  return withRestorationLock({ tempRoot, signal: target.signal }, async (operation) => {
    if (target.sanitize === false) {
      throw new Error("restorations always sanitize restored authentication")
    }
    if (typeof target.bootstrapOwner !== "function") {
      throw new Error("restoration requires an explicit owner bootstrap")
    }
    assertIncident(options.incident, options.bundle.source)
    operation.abortIfRequested()
    const bundle = await validateRestorationBundle(options.bundle)
    operation.abortIfRequested()
    await loadBackup({ ...target, tempRoot }, bundle, options.bundle.ageIdentity, operation)
    operation.abortIfRequested()
    await target.migrate(target.connectionString)
    operation.abortIfRequested()
    const { merge, sanitized } = await mergeErasures(target, bundle, options.bundle.clock)
    operation.abortIfRequested()
    await target.bootstrapOwner()
    operation.abortIfRequested()
    return {
      manifestId: bundle.manifest.id,
      activeConfig: bundle.activeConfig,
      coverage: bundle.coverage,
      merge,
      sanitized,
      bootstrapRan: true,
    }
  })
}
