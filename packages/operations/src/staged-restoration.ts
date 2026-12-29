import { createHash } from "node:crypto"

import type pg from "pg"
import { z } from "zod"

import { requireComparedBatches } from "./batch-acquisition.ts"
import { toUtcTimestamp } from "./clock.ts"
import { ageRecipientOf, canonicalJson } from "./crypto.ts"
import { fsDurability } from "./durability.ts"
import {
  compareStates,
  erasesMessage,
  LAST_SEQUENCE,
  type ErasureConflict,
  type ErasureMergeResult,
} from "./erasure-merge.ts"
import { directoryIdentity } from "./filesystem-isolation.ts"
import { erasureEntrySchema, utcTimestampSchema, type ErasureEntry } from "./formats.ts"
import { readKnownErasures, readNextErasureSequence } from "./known-erasures.ts"
import { appendPrivateLine, ensurePrivateDirectory } from "./private-files.ts"
import { listRejectedBatches } from "./rejected-batches.ts"
import { restorationPaths } from "./restoration-files.ts"
import { createSealedState } from "./restoration-state.ts"
import {
  assertIncident,
  assertMigrated,
  assertRestoreTargetIsEmpty,
  closePending,
  expectedErasures,
  inspectRestorationBundle,
  loadBackup,
  mergeErasures,
  withDatabase,
  withRestorationLock,
  type ExpectedErasures,
  type GithubRevocationEvidence,
  type RestorationInspectionOptions,
  type RestorationCoverage,
  type RestorationMergeReport,
  type SanitizedAuthResult,
  type ValidatedRestorationBundle,
} from "./restoration.ts"
import { isMemoryBacked } from "./tmpfs.ts"

// The restoration runs in the operations image, while migrations and the owner bootstrap belong to
// the API image of the destination release. Each stage is a process of its own, and this state keeps
// them on one database: only what `load` restored may be merged, sanitized and released.
const STATE_FILE = "restoration.json"
// Written by the simulation of the load only, so it never replaces what a real stage recorded.
const PREVIEW_FILE = "restoration-preview.json"
const AUDIT_FILE = "audit.jsonl"
const MIGRATION_LOGIN = "portfolio_migration"

const targetSchema = z.strictObject({
  systemIdentifier: z.string().regex(/^[0-9]+$/),
  databaseOid: z.string().regex(/^[0-9]+$/),
  databaseName: z.string().min(1),
})

const erasedMessagesSchema = z.array(z.string().regex(/^[0-9a-f-]{36}:[0-9a-f-]{36}$/))
const conflictSchema = z.strictObject({
  kind: z.enum(["terminal-state", "regression", "organization"]),
  organizationId: z.string(),
  operationId: z.string(),
})

const stateSchema = z.strictObject({
  version: z.literal(1),
  phase: z.enum(["loading", "loaded", "merging", "merged", "verified"]),
  backupId: z.string().min(1),
  target: targetSchema,
  // Start of the first simulation or load: end of the coverage when the owner does not know when the
  // loss was. It stays fixed so that the simulation and the execution measure the same window.
  startedAt: utcTimestampSchema,
  updatedAt: utcTimestampSchema,
  // Erasures that the backup and the batches knew when it was loaded, and what the merge promised. The
  // proof before the traffic compares the database with them, never with its own registry.
  loaded: z
    .strictObject({
      entries: z.array(erasureEntrySchema),
      erasedMessages: erasedMessagesSchema,
      conflicts: z.array(conflictSchema),
    })
    .nullable(),
  expected: z
    .strictObject({ entries: z.array(erasureEntrySchema), erasedMessages: erasedMessagesSchema })
    .nullable(),
})

const previewSchema = stateSchema.pick({
  version: true,
  backupId: true,
  target: true,
  startedAt: true,
})

export type RestoreTarget = z.infer<typeof targetSchema>
export type StagedRestorationState = z.infer<typeof stateSchema>
export type RestorationStage = "load" | "merge" | "verify"

export type StagedRestorationOptions = {
  // Working directory. Only its state directory, with the lock and the audit, is written here.
  directory: string
  // What the owner set aside is not here: each stage reads it under the lock, like the batches.
  bundle: Omit<RestorationInspectionOptions, "rejectedBatches"> & {
    preserveCurrentState?: () => Promise<void>
  }
  incident: GithubRevocationEvidence
  connectionString: string
  expectedMigrationsHash: string
  pgRestoreBinary?: string
  // Memory-backed directory (tmpfs) where the clear dump lives while pg_restore reads it.
  tempRoot?: string
  // Code printed by the simulation. Without it nothing changes.
  confirmationCode?: string
}

export type StagePreview = {
  stage: RestorationStage
  backupId: string
  target: RestoreTarget
  confirmationCode: string
  coverage: RestorationCoverage
  // Decisions of the union of every source known so far, and what the merge changes.
  erasures: {
    erase: number
    keep: number
    failed: number
    conflicts: number
    pendingOperations: number
  }
  // Exactly what the simulation shows, line by line, before the code.
  summary: string[]
}

export type RestorationProof = {
  registryEntries: number
  erasedMessages: number
  maxSequence: string
  failedRequests: Array<{
    organizationId: string
    operationId: string
    messageId: string
    occurredAt: string
  }>
}

export type StageResult = {
  executed: boolean
  preview: StagePreview
  merge?: RestorationMergeReport
  sanitized?: SanitizedAuthResult
  proof?: RestorationProof
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex")

export const readRestoreTarget = (connectionString: string): Promise<RestoreTarget> =>
  withDatabase(connectionString, async (client) => {
    const { rows } = await client.query<{
      login: string
      superuser: boolean
      version: number
      services: number
      system: string
      oid: string
      name: string
    }>(
      `select current_user::text as login,
              (select rolsuper from pg_catalog.pg_roles where rolname = current_user) as superuser,
              current_setting('server_version_num')::int as version,
              (select count(*)::int from pg_catalog.pg_stat_activity
                where datname = current_database()
                  and usename in ('portfolio_api', 'portfolio_worker')) as services,
              (select system_identifier::text from pg_catalog.pg_control_system()) as system,
              (select oid::text from pg_catalog.pg_database
                where datname = current_database()) as oid,
              current_database()::text as name`
    )
    const row = rows[0]!
    if (row.login !== MIGRATION_LOGIN || row.superuser) {
      throw new Error(`restore target login must be ${MIGRATION_LOGIN}`)
    }
    if (Math.floor(row.version / 10_000) !== 18) {
      throw new Error("restore target must be PostgreSQL 18")
    }
    if (row.services > 0) {
      throw new Error("the API or the worker is connected to the restore target")
    }
    return { systemIdentifier: row.system, databaseOid: row.oid, databaseName: row.name }
  })

const sameTarget = (left: RestoreTarget, right: RestoreTarget): boolean =>
  left.systemIdentifier === right.systemIdentifier && left.databaseOid === right.databaseOid

export const ALREADY_MERGED =
  "this restoration was already merged, and nothing was changed now. Do not load or merge again: run bootstrap-owner and then verify, with the same working directory. Another restoration needs its own"

// The state, never the operator, says which database may be merged.
const assertStage = (
  stage: RestorationStage,
  state: StagedRestorationState | null,
  backupId: string,
  target: RestoreTarget
): void => {
  if (stage === "load") {
    if (state?.phase === "merged" || state?.phase === "verified") throw new Error(ALREADY_MERGED)
    return
  }
  if (state === null || state.phase === "loading") {
    throw new Error("the backup was not completely loaded by this restoration; run load first")
  }
  if (state.backupId !== backupId) {
    throw new Error("the restoration state belongs to another backup")
  }
  if (!sameTarget(state.target, target)) {
    throw new Error("the connected database is not the one that this restoration loaded")
  }
  const merged = state.phase === "merged" || state.phase === "verified"
  if (stage === "merge" && merged) throw new Error(ALREADY_MERGED)
  if (stage === "verify" && !merged) {
    throw new Error("the erasures were not merged yet; run merge first")
  }
}

const count = async (client: pg.Client, query: string, values: unknown[] = []): Promise<number> => {
  const { rows } = await client.query<{ total: number }>(
    `select count(*)::int as total ${query}`,
    values
  )
  return rows[0]!.total
}

type UnitedErasures = ErasureMergeResult & { erasedMessages: string[] }

const countEffect = async (
  client: pg.Client | null,
  { entries, failedRequests, conflicts }: UnitedErasures
): Promise<StagePreview["erasures"]> => {
  const erase = entries.filter(erasesMessage).length
  return {
    erase,
    keep: entries.length - erase,
    failed: failedRequests.length,
    conflicts: conflicts.length,
    // Before the load there is no database to read it from.
    pendingOperations:
      client === null
        ? 0
        : await count(
            client,
            `from app.operation o
               join unnest($1::uuid[], $2::uuid[]) as u(organization_id, operation_id)
                 on o.organization_id = u.organization_id and o.id = u.operation_id
              where o.action = 'contact-message.erase' and o.status = 'pending'`,
            [
              entries.map((entry) => entry.organizationId),
              entries.map((entry) => entry.operationId),
            ]
          ),
  }
}

const operationKey = (entry: { organizationId: string; operationId: string }): string =>
  `${entry.organizationId}:${entry.operationId}`
const messageKey = (entry: { organizationId: string; messageId: string }): string =>
  `${entry.organizationId}:${entry.messageId}`

const refuse = (failure: string, operationId?: string): never => {
  throw new Error(
    `restoration check failed: ${failure}${operationId === undefined ? "" : `: operation=${operationId}`}`
  )
}

// Compares the database that is about to receive traffic with everything that was promised, entry
// by entry. What the database says about itself is never the reference.
const proveErasures = async (client: pg.Client, expected: ExpectedErasures): Promise<string> => {
  const { registry } = await readKnownErasures(client)
  const registered = new Map(registry.map((entry) => [operationKey(entry), entry]))
  const alreadyErased = new Set(expected.erasedMessages)
  const doneBy = new Map<string, string>()
  const deniedBy = new Map<string, string>()
  for (const entry of expected.entries) {
    const found = registered.get(operationKey(entry))
    registered.delete(operationKey(entry))
    if (
      found === undefined ||
      compareStates(found, entry) !== 0 ||
      found.messageId !== entry.messageId ||
      BigInt(found.sequence) < BigInt(entry.sequence)
    ) {
      refuse("the registry does not contain a known erasure", entry.operationId)
    }
    ;(erasesMessage(entry) ? doneBy : deniedBy).set(messageKey(entry), entry.operationId)
  }
  for (const entry of registered.values()) {
    refuse("the registry has an operation that no source knows", entry.operationId)
  }

  const watched = [...new Set([...doneBy.keys(), ...deniedBy.keys(), ...alreadyErased])]
  const { rows: messages } = await client.query<{ key: string; clear: boolean }>(
    `select organization_id::text || ':' || id::text as key,
            erased_at is not null and name is null and email is null and message is null as clear
       from app.contact_message where organization_id::text || ':' || id::text = any($1::text[])`,
    [watched]
  )
  for (const { key, clear } of messages) {
    const done = doneBy.get(key)
    if (!clear && done !== undefined) refuse("an erased message has its content", done)
    if (!clear && alreadyErased.has(key)) {
      refuse(`a message erased before the backup has its content: message=${key.split(":")[1]}`)
    }
    if (clear && done === undefined && !alreadyErased.has(key)) {
      refuse("a denied request erased its message", deniedBy.get(key))
    }
  }
  const erased = [...new Set([...doneBy.keys(), ...alreadyErased])]
  const { rows: submissions } = await client.query<{ key: string }>(
    `select organization_id::text || ':' || resource_id::text as key from app.operation
      where action = 'contact-message.submit'
        and organization_id::text || ':' || resource_id::text = any($1::text[]) limit 1`,
    [erased]
  )
  for (const { key } of submissions) {
    refuse("an erased message has its submission record", doneBy.get(key))
  }
  const { rows: jobs } = await client.query<{ operation: string }>(
    `select data->>'operationId' as operation from pgboss.job
      where name in ('contact.erase', 'contact.erase.dead')
        and (data->>'organizationId') || ':' || (data->>'operationId') = any($1::text[]) limit 1`,
    [expected.entries.map(operationKey)]
  )
  for (const { operation } of jobs) refuse("an inherited erasure job is still queued", operation)
  const { rows: pending } = await client.query<{ operation: string }>(
    `select id::text as operation from app.operation
      where action = 'contact-message.erase' and status = 'pending' limit 1`
  )
  for (const { operation } of pending) refuse("an inherited erasure is still pending", operation)

  return registry.reduce(
    (max, { sequence }) => (BigInt(sequence) > BigInt(max) ? sequence : max),
    "0"
  )
}

const proveRestoredDatabase = async (
  client: pg.Client,
  bundle: ValidatedRestorationBundle,
  united: UnitedErasures
): Promise<RestorationProof> => {
  const expected = {
    entries: closePending(united.entries),
    erasedMessages: united.erasedMessages,
  }
  const registeredSequence = await proveErasures(client, expected)
  const access: ReadonlyArray<readonly [string, string]> = [
    ["an old session is still valid", "from auth.session"],
    ["an old verification is still valid", "from auth.verification"],
    [
      "an old OAuth token or password is still stored",
      `from auth.account
        where access_token is not null or refresh_token is not null or id_token is not null
           or password is not null`,
    ],
  ]
  for (const [failure, query] of access) if ((await count(client, query)) > 0) refuse(failure)
  const { rows: grants } = await client.query<{ role: string; expires: boolean }>(
    `select role, (expires_at is not null and expires_at <= now()) as expires
       from app.access_grant where revoked_at is null`
  )
  if (grants.length !== 1 || grants[0]!.role !== "owner" || grants[0]!.expires) {
    refuse("exactly one active owner grant is required; run bootstrap-owner")
  }
  const maxSequence = [
    bundle.manifest.erasureSequence,
    bundle.maxEnvelopeSequence,
    united.maxSequence,
    registeredSequence,
  ].reduce((max, value) => (BigInt(value) > BigInt(max) ? value : max))
  const next = await readNextErasureSequence(client)
  if (next <= BigInt(maxSequence)) refuse("the erasure sequence went back")
  if (next > LAST_SEQUENCE) refuse("the erasure sequence has no other number")
  return {
    registryEntries: expected.entries.length,
    erasedMessages: new Set(expected.entries.filter(erasesMessage).map(messageKey)).size,
    maxSequence,
    failedRequests: united.failedRequests,
  }
}

const sourceDescriptor = (bundle: StagedRestorationOptions["bundle"]) =>
  bundle.source.kind === "persisted"
    ? {
        kind: "available" as const,
        stoppedAt: toUtcTimestamp(bundle.source.stoppedAt),
      }
    : {
        kind: "total-loss" as const,
        lossAt: bundle.source.lossAt === undefined ? null : toUtcTimestamp(bundle.source.lossAt),
        acceptUncovered:
          bundle.source.confirmation === undefined
            ? null
            : {
                owner: bundle.source.confirmation.owner,
                reason: bundle.source.confirmation.reason,
                confirmedAt: bundle.source.confirmation.confirmedAt,
              },
      }

const SHOWN_CONFLICTS = 20

const describeConflicts = (conflicts: readonly ErasureConflict[]): string[] => [
  ...conflicts
    .slice(0, SHOWN_CONFLICTS)
    .map(({ kind, operationId }) => `conflict: ${kind} operation=${operationId}`),
  ...(conflicts.length > SHOWN_CONFLICTS
    ? [`conflict: ${conflicts.length - SHOWN_CONFLICTS} more`]
    : []),
]

// Everything that determines the effect of the stage, and everything the simulation shows. Its
// digest is the confirmation code, so any change requires a new simulation. The inputs of each
// command, and the reason of each one left out, are in testing/command-inputs.ts.
const buildPlan = (
  stage: RestorationStage,
  bundle: ValidatedRestorationBundle,
  united: UnitedErasures,
  target: RestoreTarget,
  ageRecipient: string,
  startedAt: string,
  options: StagedRestorationOptions,
  effect: StagePreview["erasures"]
): { confirmationCode: string; summary: string[] } => {
  const { manifest, coverage } = bundle
  const summary = [
    `restoration ${stage}: backup=${manifest.id}`,
    `target: database=${target.databaseName} oid=${target.databaseOid} cluster=${target.systemIdentifier}`,
    `owner key: ${ageRecipient}`,
    `coverage: sequence=${coverage.latestSequence ?? "none"} at=${coverage.latestCoverageAt ?? "none"} residual_seconds=${Math.ceil(coverage.residualWindowMs / 1_000)} total_loss_exception=${coverage.totalLossException}`,
    `erasures: erase=${effect.erase} keep=${effect.keep} failed=${effect.failed} conflicts=${effect.conflicts} pending_operations=${effect.pendingOperations}`,
    ...describeConflicts(united.conflicts),
  ]
  const state = restorationPaths(options.directory).state
  const { dev, ino, birthtime } = directoryIdentity(state)!
  const evidence = {
    version: 1,
    stage,
    directory: { path: state, dev, ino, birthtime },
    target,
    ageRecipient,
    migrationsHash: options.expectedMigrationsHash,
    maxCoverageGapMs: options.bundle.maxCoverageGapMs,
    signingPublicKeys: options.bundle.signingPublicKeys,
    authorization: options.bundle.authorization,
    source: sourceDescriptor(options.bundle),
    incident: options.incident ?? null,
    startedAt,
    manifest,
    baseline: bundle.baseline,
    config: { inventory: options.bundle.config.inventory, active: bundle.activeConfig },
    batches: { digest: bundle.erasuresDigest, final: bundle.finalBatch, residues: bundle.residues },
    erasures: united,
    coverage,
    totalLossAudit: bundle.totalLossAudit,
    summary,
  }
  return { confirmationCode: sha256(canonicalJson(evidence)).slice(0, 12), summary }
}

const withKnownEnd = (
  bundle: StagedRestorationOptions["bundle"],
  startedAt: string
): StagedRestorationOptions["bundle"] =>
  bundle.source.kind === "total-loss" && bundle.source.lossAt === undefined
    ? { ...bundle, source: { ...bundle.source, lossAt: new Date(startedAt) } }
    : bundle

// Runs one stage. Everything is validated again from the files, under the lock of the working
// directory, and the confirmation code is recomputed from what will be used immediately before
// acting; without it, the stage stops before its first change.
export const runRestorationStage = async (
  stage: RestorationStage,
  options: StagedRestorationOptions
): Promise<StageResult> => {
  const { connectionString, expectedMigrationsHash, tempRoot } = options
  const directory = restorationPaths(options.directory).state
  ensurePrivateDirectory(directory)
  if (stage === "load" && (tempRoot === undefined || !isMemoryBacked(tempRoot))) {
    throw new Error("restoration temporary directory must be in memory (tmpfs)")
  }
  return withRestorationLock({ lockDirectory: directory, tempRoot }, async (operation) => {
    // Under the lock that a download and --set-aside take too, so nothing here changes until the end.
    requireComparedBatches(options.directory)
    const rejectedBatches = listRejectedBatches(options.directory, options.bundle.signingPublicKeys)
    assertIncident(options.incident, options.bundle.source)
    const target = await readRestoreTarget(connectionString)
    const sealed = createSealedState(directory, options.bundle.ageIdentity)
    const state = sealed.read(STATE_FILE, stateSchema)
    const backupId = options.bundle.authorization.ownerConfirmation.backupId
    assertStage(stage, state, backupId, target)
    if (stage === "load") {
      await assertRestoreTargetIsEmpty(connectionString)
    } else {
      await withDatabase(connectionString, (client) =>
        assertMigrated(client, expectedMigrationsHash)
      )
    }
    const executed = stage === "verify" || options.confirmationCode !== undefined
    const sameRun = (record: Pick<StagedRestorationState, "backupId" | "target"> | null): boolean =>
      record !== null && record.backupId === backupId && sameTarget(record.target, target)
    const simulated = sealed.read(PREVIEW_FILE, previewSchema)
    const known = [state, simulated].find(sameRun)
    const startedAt = known?.startedAt ?? toUtcTimestamp(await options.bundle.clock.now())
    const requested = withKnownEnd(options.bundle, startedAt)
    // The audit of the total-loss exception and the preservation of the current state only happen
    // after the code is checked.
    const bundle = await inspectRestorationBundle({ ...requested, rejectedBatches })
    operation.abortIfRequested()
    const { united, effect } =
      stage === "load"
        ? await (async () => {
            const known = { ...bundle.erasures, erasedMessages: [] }
            return { united: known, effect: await countEffect(null, known) }
          })()
        : await withDatabase(connectionString, async (client) => {
            const { loaded, expected } = state!
            if (loaded === null || (stage === "verify" && expected === null)) {
              throw new Error("restoration state is incomplete")
            }
            const known = expectedErasures(
              bundle,
              stage === "merge"
                ? [loaded, await readKnownErasures(client)]
                : [loaded, { ...expected!, conflicts: [] }]
            )
            return { united: known, effect: await countEffect(client, known) }
          })
    operation.abortIfRequested()
    const plan = buildPlan(
      stage,
      bundle,
      united,
      target,
      await ageRecipientOf(options.bundle.ageIdentity),
      startedAt,
      options,
      effect
    )
    const preview: StagePreview = {
      stage,
      backupId,
      target,
      confirmationCode: plan.confirmationCode,
      coverage: bundle.coverage,
      erasures: effect,
      summary: plan.summary,
    }
    const now = async () => toUtcTimestamp(await options.bundle.clock.now())
    let saved: StagedRestorationState = {
      version: 1,
      phase: "loading",
      backupId,
      target,
      startedAt,
      updatedAt: startedAt,
      loaded: stage === "load" ? null : state!.loaded,
      expected: stage === "load" ? null : state!.expected,
    }
    const save = async (
      change: Partial<StagedRestorationState> & Pick<StagedRestorationState, "phase">
    ): Promise<void> => {
      saved = { ...saved, ...change, updatedAt: await now() }
      sealed.write(STATE_FILE, saved)
    }
    if (!executed) {
      if (known === undefined) {
        sealed.write(PREVIEW_FILE, { version: 1, backupId, target, startedAt })
      }
      return { executed, preview }
    }
    if (stage !== "verify" && options.confirmationCode !== plan.confirmationCode) {
      throw new Error(
        "the confirmation code does not match this backup, database and plan; run --dry-run again"
      )
    }
    if (requested.source.kind === "total-loss" && bundle.totalLossAudit !== null) {
      await requested.source.confirmation!.audit(bundle.totalLossAudit)
    }
    if (requested.source.kind === "persisted" && requested.preserveCurrentState) {
      await requested.preserveCurrentState()
    }
    const audit = async (result: "started" | "completed"): Promise<void> => {
      appendPrivateLine(
        directory,
        AUDIT_FILE,
        { action: `restoration.${stage}`, backupId, target, result, occurredAt: await now() },
        fsDurability
      )
    }
    await audit("started")
    if (stage === "load") {
      await save({ phase: "loading" })
      const loaded = await loadBackup(
        { connectionString, tempRoot: tempRoot!, pgRestoreBinary: options.pgRestoreBinary },
        bundle,
        options.bundle.ageIdentity,
        operation
      )
      // The batches count too: one that disappears before the merge still erased its messages.
      const { entries, erasedMessages, conflicts } = expectedErasures(bundle, [loaded])
      await save({ phase: "loaded", loaded: { entries, erasedMessages, conflicts } })
      await audit("completed")
      return { executed, preview }
    }
    if (stage === "merge") {
      await save({ phase: "merging" })
      const { merge, sanitized, expected } = await mergeErasures(
        { connectionString, expectedMigrationsHash },
        bundle,
        state!.loaded!,
        options.bundle.clock
      )
      await save({ phase: "merged", expected })
      await audit("completed")
      return { executed, preview, merge, sanitized }
    }
    const proof = await withDatabase(connectionString, async (client) => {
      await assertMigrated(client, expectedMigrationsHash)
      return proveRestoredDatabase(client, bundle, united)
    })
    await save({ phase: "verified" })
    await audit("completed")
    return { executed, preview, proof }
  })
}

export const appendRestorationAudit = (directory: string, record: Record<string, unknown>): void =>
  appendPrivateLine(restorationPaths(directory).state, AUDIT_FILE, record, fsDurability)
