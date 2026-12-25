import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import type pg from "pg"
import { z } from "zod"

import { toUtcTimestamp } from "./clock.ts"
import { canonicalJson } from "./crypto.ts"
import { directoryIdentity } from "./filesystem-isolation.ts"
import { utcTimestampSchema } from "./formats.ts"
import {
  appendPrivateLine,
  assertPrivateFile,
  ensurePrivateDirectory,
  writePrivateJson,
} from "./private-files.ts"
import {
  assertIncident,
  assertMigrated,
  assertRestoreTargetIsEmpty,
  loadBackup,
  mergeErasures,
  readRegistryEntries,
  validateRestorationBundle,
  withDatabase,
  withRestorationLock,
  type GithubRevocationEvidence,
  type RestorationBundleOptions,
  type RestorationCoverage,
  type RestorationMergeReport,
  type SanitizedAuthResult,
  type ValidatedRestorationBundle,
} from "./restoration.ts"
import { fsDurability } from "./durability.ts"
import { type ErasureEntry } from "./formats.ts"
import { isMemoryBacked } from "./tmpfs.ts"

// The restoration runs in the operations image, while migrations and the owner bootstrap belong to
// the API image of the destination release. Each stage is a process of its own, and this state keeps
// them on one database: only what `load` restored may be merged, sanitized and released.
const STATE_FILE = "restoration.json"
const AUDIT_FILE = "audit.jsonl"
const MIGRATION_LOGIN = "portfolio_migration"

const targetSchema = z.strictObject({
  systemIdentifier: z.string().regex(/^[0-9]+$/),
  databaseOid: z.string().regex(/^[0-9]+$/),
  databaseName: z.string().min(1),
})

const stateSchema = z.strictObject({
  version: z.literal(1),
  phase: z.enum(["previewed", "loading", "loaded", "merging", "merged", "verified"]),
  backupId: z.string().min(1),
  target: targetSchema,
  // Start of the first preview or load: end of the coverage when the owner does not know when the
  // loss was. It stays fixed so that the simulation and the execution measure the same window.
  startedAt: utcTimestampSchema,
  updatedAt: utcTimestampSchema,
})

export type RestoreTarget = z.infer<typeof targetSchema>
export type StagedRestorationState = z.infer<typeof stateSchema>
export type RestorationStage = "load" | "merge" | "verify"

export type StagedRestorationOptions = {
  // Private directory with the state, the audit and the temporary files of this restoration.
  directory: string
  bundle: RestorationBundleOptions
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
  // Decisions of the union of every valid batch, and what the merge changes in this database.
  erasures: { erase: number; keep: number; failed: number; pendingOperations: number }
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

const readStagedState = (directory: string): StagedRestorationState | null => {
  const path = join(directory, STATE_FILE)
  if (!existsSync(path)) return null
  assertPrivateFile(path, "restoration state")
  const parsed = stateSchema.safeParse(JSON.parse(readFileSync(path, "utf8")))
  if (!parsed.success) throw new Error("restoration state is invalid")
  return parsed.data
}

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

const FINISHED = "this restoration was already merged; use a new working directory for another one"

// The state, never the operator, says which database may be merged.
const assertStage = (
  stage: RestorationStage,
  state: StagedRestorationState | null,
  backupId: string,
  target: RestoreTarget
): void => {
  if (stage === "load") {
    if (state?.phase === "merged" || state?.phase === "verified") throw new Error(FINISHED)
    return
  }
  if (state === null || state.phase === "previewed" || state.phase === "loading") {
    throw new Error("the backup was not completely loaded by this restoration; run load first")
  }
  if (state.backupId !== backupId) {
    throw new Error("the restoration state belongs to another backup")
  }
  if (!sameTarget(state.target, target)) {
    throw new Error("the connected database is not the one that this restoration loaded")
  }
  const merged = state.phase === "merged" || state.phase === "verified"
  if (stage === "merge" && merged) throw new Error(FINISHED)
  if (stage === "verify" && !merged) {
    throw new Error("the erasures were not merged yet; run merge first")
  }
}

const count = async (client: pg.Client, query: string): Promise<number> => {
  const { rows } = await client.query<{ total: number }>(`select count(*)::int as total ${query}`)
  return rows[0]!.total
}

// What the merge would do, read from the database that will receive it: the counters shown before
// the confirmation include the pending operations closed by each erasure status.
const previewEffect = async (
  client: pg.Client,
  bundle: ValidatedRestorationBundle,
  stage: RestorationStage
): Promise<{ erase: number; keep: number; failed: number; pendingOperations: number }> => {
  const { entries, failedRequests } = bundle.erasures
  const keep = entries.filter((entry) => entry.state === "denied").length
  let pendingOperations = 0
  if (stage !== "load" && entries.length > 0) {
    const closing = entries.filter((entry) => entry.state !== "denied")
    const { rows } = await client.query<{ pending: number }>(
      `select count(*)::int as pending
         from app.operation o
         join unnest($1::uuid[], $2::uuid[]) as u(organization_id, operation_id)
           on o.organization_id = u.organization_id and o.id = u.operation_id
        where o.action = 'contact-message.erase' and o.status = 'pending'`,
      [closing.map((entry) => entry.organizationId), closing.map((entry) => entry.operationId)]
    )
    pendingOperations = rows[0]?.pending ?? 0
  }
  return {
    erase: entries.length - keep,
    keep,
    failed: failedRequests.length,
    pendingOperations,
  }
}

// Reads the database that is about to receive traffic instead of trusting the report of the merge.
const proveRestoredDatabase = async (
  client: pg.Client,
  bundle: ValidatedRestorationBundle
): Promise<RestorationProof> => {
  const checks = (): ReadonlyArray<readonly [string, string]> => [
    [
      "an erased message still has its content",
      `from app.erasure_registry r
         join app.contact_message m on m.organization_id = r.organization_id and m.id = r.message_id
        where r.state = 'done' and (m.erased_at is null or m.name is not null
                      or m.email is not null or m.message is not null)`,
    ],
    [
      "an erased message still has its submission record",
      `from app.contact_message m
         join app.operation o
           on o.organization_id = m.organization_id and o.resource_id = m.id
        where m.erased_at is not null and o.action = 'contact-message.submit'`,
    ],
    [
      "an inherited erasure is still pending",
      "from app.operation where action = 'contact-message.erase' and status = 'pending'",
    ],
    [
      "an inherited erasure job is still queued",
      `from pgboss.job j join app.erasure_registry r
           on j.data->>'organizationId' = r.organization_id::text
          and j.data->>'operationId' = r.operation_id::text
        where j.name in ('contact.erase', 'contact.erase.dead')`,
    ],
    ["an old session is still valid", "from auth.session"],
    ["an old verification is still valid", "from auth.verification"],
    [
      "an old OAuth token or password is still stored",
      `from auth.account
        where access_token is not null or refresh_token is not null or id_token is not null
           or password is not null`,
    ],
  ]
  for (const [failure, query] of checks()) {
    if ((await count(client, query)) > 0) throw new Error(`restoration check failed: ${failure}`)
  }
  const { rows: grants } = await client.query<{ role: string; expires: boolean }>(
    `select role, (expires_at is not null and expires_at <= now()) as expires
       from app.access_grant where revoked_at is null`
  )
  if (grants.length !== 1 || grants[0]!.role !== "owner" || grants[0]!.expires) {
    throw new Error(
      "restoration check failed: exactly one active owner grant is required; run bootstrap-owner"
    )
  }
  const union = bundle.erasures
  const { rows: sequence } = await client.query<{ behind: boolean }>(
    "select last_value < $1::bigint as behind from app.erasure_registry_sequence",
    [union.maxSequence]
  )
  if (sequence[0]?.behind !== false) {
    throw new Error("restoration check failed: the erasure sequence went back")
  }
  const registry = await readRegistryEntries(client)
  const states = new Map(
    registry.map((entry) => [`${entry.organizationId}:${entry.operationId}`, entry] as const)
  )
  if (registry.length !== union.entries.length) {
    throw new Error("the restored registry does not contain every known erasure")
  }
  for (const entry of union.entries) {
    const current = states.get(`${entry.organizationId}:${entry.operationId}`)
    if (
      current === undefined ||
      current.state !== entry.state ||
      current.state === "pending" ||
      current.messageId !== entry.messageId ||
      BigInt(current.sequence) < BigInt(entry.sequence)
    ) {
      throw new Error("the restored registry does not contain every known erasure")
    }
  }

  // Every message whose union keeps it is erased; every message whose operations were all denied
  // stays intact. Other messages of the snapshot are not part of the erasure registry.
  const messageIds = [...new Set(union.entries.map((entry) => entry.messageId))]
  const { rows: messages } = await client.query<{ id: string; erased: boolean }>(
    `select id::text as id,
            (erased_at is not null and name is null and email is null and message is null) as erased
       from app.contact_message where id = any($1::uuid[])`,
    [messageIds]
  )
  const erasedById = new Map(messages.map((row) => [row.id, row.erased]))
  for (const messageId of messageIds) {
    const entries = union.entries.filter((entry) => entry.messageId === messageId)
    const mustErase = entries.some((entry) => entry.state === "done" || entry.state === "pending")
    const present = erasedById.get(messageId)
    if (present === undefined) continue
    if (mustErase && present !== true) {
      throw new Error("restoration check failed: an erased message is still intact")
    }
    if (!mustErase && present === true) {
      throw new Error("restoration check failed: a denied request erased its message")
    }
  }
  return {
    registryEntries: registry.length,
    erasedMessages: await count(
      client,
      `from app.erasure_registry r
         join app.contact_message m on m.organization_id = r.organization_id and m.id = r.message_id
        where r.state = 'done'`
    ),
    maxSequence: union.maxSequence,
    failedRequests: union.failedRequests,
  }
}

const sourceDescriptor = (bundle: RestorationBundleOptions) =>
  bundle.source.kind === "available"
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

// Everything that determines the effect of the stage, and everything the simulation shows. Its
// digest is the confirmation code: any change to a batch, the configuration, the authorization,
// the coverage window, the target, the directory or the summary invalidates the code.
const buildPlan = (
  stage: RestorationStage,
  bundle: ValidatedRestorationBundle,
  target: RestoreTarget,
  directory: string,
  startedAt: string,
  options: StagedRestorationOptions,
  effect: { erase: number; keep: number; failed: number; pendingOperations: number }
): { confirmationCode: string; summary: string[] } => {
  const { manifest, coverage } = bundle
  const summary = [
    `restoration ${stage}: backup=${manifest.id}`,
    `target: database=${target.databaseName} oid=${target.databaseOid} cluster=${target.systemIdentifier}`,
    `coverage: sequence=${coverage.latestSequence ?? "none"} at=${coverage.latestCoverageAt ?? "none"} residual_seconds=${Math.ceil(coverage.residualWindowMs / 1_000)} total_loss_exception=${coverage.totalLossException}`,
    `erasures: erase=${effect.erase} keep=${effect.keep} failed=${effect.failed} pending_operations=${effect.pendingOperations}`,
  ]
  const evidence = {
    version: 1,
    stage,
    directory: (({ dev, ino, birthtime }) => ({ path: directory, dev, ino, birthtime }))(
      directoryIdentity(directory)!
    ),
    target,
    migrationsHash: options.expectedMigrationsHash,
    maxCoverageGapMs: options.bundle.maxCoverageGapMs,
    signingPublicKeys: options.bundle.signingPublicKeys,
    authorization: {
      ownerConfirmation: options.bundle.authorization.ownerConfirmation,
      window: options.bundle.authorization.window,
    },
    source: sourceDescriptor(options.bundle),
    incident: options.incident ?? null,
    startedAt,
    manifest,
    baseline: bundle.baseline,
    config: {
      inventory: options.bundle.config.inventory,
      historical: {
        version: manifest.configVersion,
        sha256: manifest.configSha256,
        size: manifest.configSize,
      },
      active: {
        version: bundle.activeConfig.version,
        sha256: bundle.activeConfig.sha256,
        size: bundle.activeConfig.size,
        payload: bundle.activeConfig.payload,
      },
    },
    erasures: {
      digest: bundle.erasuresDigest,
      batches: bundle.batches,
      union: bundle.erasures,
      residues: bundle.residues,
      finalEntries:
        bundle.finalBatch === null
          ? null
          : {
              count: bundle.finalBatch.entries.length,
              sha256: sha256(canonicalJson(bundle.finalBatch.entries)),
            },
    },
    coverage,
    totalLossAudit: bundle.totalLossAudit,
    summary,
  }
  const digest = sha256(canonicalJson(evidence))
  return {
    confirmationCode: sha256(canonicalJson({ stage, digest, summary })).slice(0, 12),
    summary,
  }
}

const withKnownEnd = (
  bundle: RestorationBundleOptions,
  startedAt: string
): RestorationBundleOptions =>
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
  const { directory, connectionString, expectedMigrationsHash } = options
  ensurePrivateDirectory(directory)
  const tempRoot = options.tempRoot ?? join(directory, ".tmp")
  return withRestorationLock({ lockDirectory: directory, tempRoot }, async (operation) => {
    assertIncident(options.incident, options.bundle.source)
    const target = await readRestoreTarget(connectionString)
    const state = readStagedState(directory)
    const backupId = options.bundle.authorization.ownerConfirmation.backupId
    assertStage(stage, state, backupId, target)
    if (stage === "load") await assertRestoreTargetIsEmpty(connectionString)
    if (stage === "merge" || stage === "verify") {
      await withDatabase(connectionString, (client) =>
        assertMigrated(client, expectedMigrationsHash)
      )
    }
    const executed = stage === "verify" || options.confirmationCode !== undefined
    if (stage === "load" && !isMemoryBacked(tempRoot)) {
      throw new Error("restoration temporary directory must be in memory (tmpfs)")
    }
    const reusable =
      state !== null &&
      sameTarget(state.target, target) &&
      (stage !== "load" || state.backupId === backupId)
    const startedAt = reusable ? state.startedAt : toUtcTimestamp(await options.bundle.clock.now())
    const requested = withKnownEnd(options.bundle, startedAt)
    // Validação sem efeitos: a auditoria da exceção de perda total e a preservação do estado atual
    // só acontecem depois de o código conferir.
    const bundle = await validateRestorationBundle({ ...requested, performEffects: false })
    operation.abortIfRequested()
    operation.abortIfRequested()
    const effect =
      stage === "load"
        ? {
            erase:
              bundle.erasures.entries.length -
              bundle.erasures.entries.filter((entry) => entry.state === "denied").length,
            keep: bundle.erasures.entries.filter((entry) => entry.state === "denied").length,
            failed: bundle.erasures.failedRequests.length,
            pendingOperations: 0,
          }
        : await withDatabase(connectionString, (client) => previewEffect(client, bundle, stage))
    operation.abortIfRequested()
    const plan = buildPlan(stage, bundle, target, directory, startedAt, options, effect)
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
    const save = async (phase: StagedRestorationState["phase"]): Promise<void> => {
      writePrivateJson(
        directory,
        STATE_FILE,
        { version: 1, phase, backupId, target, startedAt, updatedAt: await now() },
        fsDurability
      )
    }
    if (!executed) {
      if (stage === "load" && !reusable) await save("previewed")
      return { executed, preview }
    }
    if (stage !== "verify" && options.confirmationCode !== plan.confirmationCode) {
      throw new Error(
        "the confirmation code does not match this backup, database and plan; run --dry-run again"
      )
    }
    // A auditoria da exceção de perda total está incluída no código conferido; agora vale.
    if (requested.source.kind === "total-loss" && bundle.totalLossAudit !== null) {
      await requested.source.confirmation!.audit(bundle.totalLossAudit)
    }
    if (requested.source.kind === "available" && requested.preserveCurrentState) {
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
      await save("loading")
      await loadBackup(
        { connectionString, tempRoot, pgRestoreBinary: options.pgRestoreBinary },
        bundle,
        options.bundle.ageIdentity,
        operation
      )
      await save("loaded")
      await audit("completed")
      return { executed, preview }
    }
    if (stage === "merge") {
      await save("merging")
      const { merge, sanitized } = await mergeErasures(
        { connectionString, expectedMigrationsHash },
        bundle,
        options.bundle.clock
      )
      await save("merged")
      await audit("completed")
      return { executed, preview, merge, sanitized }
    }
    const proof = await withDatabase(connectionString, async (client) => {
      await assertMigrated(client, expectedMigrationsHash)
      return proveRestoredDatabase(client, bundle)
    })
    await save("verified")
    await audit("completed")
    return { executed, preview, proof }
  })
}

export const appendRestorationAudit = (directory: string, record: Record<string, unknown>): void =>
  appendPrivateLine(directory, AUDIT_FILE, record, fsDurability)
