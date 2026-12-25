import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import type pg from "pg"
import { z } from "zod"

import { toUtcTimestamp } from "./clock.ts"
import { fsDurability } from "./durability.ts"
import { mergeErasureRegistry, type FailedErasureRequest } from "./erasure-merge.ts"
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
  phase: z.enum(["loading", "loaded", "merging", "merged", "verified"]),
  backupId: z.string().min(1),
  target: targetSchema,
  // Start of the first load: end of the coverage when the owner does not know when the loss was.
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
  // Code printed by the simulation. Without it nothing changes.
  confirmationCode?: string
}

export type StagePreview = {
  stage: RestorationStage
  backupId: string
  target: RestoreTarget
  confirmationCode: string
  coverage: RestorationCoverage
  // Decisions of the union of every valid batch; `load` and `merge` announce them.
  erasures: { erase: number; keep: number }
}

export type RestorationProof = {
  registryEntries: number
  erasedMessages: number
  maxSequence: string
  failedRequests: FailedErasureRequest[]
}

export type StageResult = {
  executed: boolean
  preview: StagePreview
  merge?: RestorationMergeReport
  sanitized?: SanitizedAuthResult
  proof?: RestorationProof
}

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

const confirmationCodeFor = (
  stage: RestorationStage,
  backupId: string,
  target: RestoreTarget
): string =>
  createHash("sha256")
    .update(JSON.stringify([stage, backupId, target.systemIdentifier, target.databaseOid]))
    .digest("hex")
    .slice(0, 12)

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
  if (stage === "merge" && merged) throw new Error(FINISHED)
  if (stage === "verify" && !merged) {
    throw new Error("the erasures were not merged yet; run merge first")
  }
}

const count = async (client: pg.Client, query: string): Promise<number> => {
  const { rows } = await client.query<{ total: number }>(`select count(*)::int as total ${query}`)
  return rows[0]!.total
}

// Reads the database that is about to receive traffic instead of trusting the report of the merge.
const proveRestoredDatabase = async (
  client: pg.Client,
  bundle: ValidatedRestorationBundle
): Promise<RestorationProof> => {
  const registry = await readRegistryEntries(client)
  const union = mergeErasureRegistry(
    registry,
    bundle.batches.map(({ entries, envelope }) => ({
      entries,
      sequence: envelope.sequence,
      coverageAt: envelope.coverageAt,
    }))
  )
  const states = new Map(
    registry.map((entry) => [`${entry.organizationId}:${entry.operationId}`, entry] as const)
  )
  const applied = union.entries.every((entry) => {
    const current = states.get(`${entry.organizationId}:${entry.operationId}`)
    return current?.state === entry.state && current.state !== "pending"
  })
  if (!applied) throw new Error("the restored registry does not contain every known erasure")

  const erased = `from app.erasure_registry r
    join app.contact_message m on m.organization_id = r.organization_id and m.id = r.message_id
   where r.state = 'done'`
  const checks: ReadonlyArray<readonly [string, string]> = [
    [
      "an erased message still has its content",
      `${erased} and (m.erased_at is null or m.name is not null
                      or m.email is not null or m.message is not null)`,
    ],
    [
      "an erased message still has its submission record",
      `from app.erasure_registry r
         join app.operation o
           on o.organization_id = r.organization_id and o.resource_id = r.message_id
        where r.state = 'done' and o.action = 'contact-message.submit'`,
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
      "an old OAuth token is still stored",
      `from auth.account
        where access_token is not null or refresh_token is not null or id_token is not null`,
    ],
  ]
  for (const [failure, query] of checks) {
    if ((await count(client, query)) > 0) throw new Error(`restoration check failed: ${failure}`)
  }
  const { rows: grants } = await client.query<{ role: string }>(
    `select role from app.access_grant
      where revoked_at is null and (expires_at is null or expires_at > now())`
  )
  if (grants.length !== 1 || grants[0]!.role !== "owner") {
    throw new Error(
      "restoration check failed: exactly one active owner grant is required; run bootstrap-owner"
    )
  }
  const { rows: sequence } = await client.query<{ behind: boolean }>(
    "select last_value < $1::bigint as behind from app.erasure_registry_sequence",
    [union.maxSequence]
  )
  if (sequence[0]?.behind !== false) {
    throw new Error("restoration check failed: the erasure sequence went back")
  }
  return {
    registryEntries: registry.length,
    erasedMessages: await count(client, erased),
    maxSequence: union.maxSequence,
    failedRequests: union.failedRequests,
  }
}

const withKnownEnd = (
  bundle: RestorationBundleOptions,
  startedAt: string
): RestorationBundleOptions =>
  bundle.source.kind === "total-loss" && bundle.source.lossAt === undefined
    ? { ...bundle, source: { ...bundle.source, lossAt: new Date(startedAt) } }
    : bundle

const withoutRepeatedAudit = (bundle: RestorationBundleOptions): RestorationBundleOptions => {
  const { source } = bundle
  if (source.kind !== "total-loss" || !source.confirmation) return bundle
  return {
    ...bundle,
    source: { ...source, confirmation: { ...source.confirmation, audit: () => undefined } },
  }
}

// Runs one stage. Everything is validated again from the files every time, and without the code of
// the simulation the stage stops before its first change.
export const runRestorationStage = async (
  stage: RestorationStage,
  options: StagedRestorationOptions
): Promise<StageResult> => {
  const { directory, connectionString, expectedMigrationsHash } = options
  ensurePrivateDirectory(directory)
  const tempRoot = join(directory, ".tmp")
  return withRestorationLock({ tempRoot }, async (operation) => {
    assertIncident(options.incident, options.bundle.source)
    const target = await readRestoreTarget(connectionString)
    const state = readStagedState(directory)
    const backupId = options.bundle.authorization.ownerConfirmation.backupId
    assertStage(stage, state, backupId, target)
    if (stage === "load") await assertRestoreTargetIsEmpty(connectionString)
    if (stage === "merge") {
      await withDatabase(connectionString, (client) =>
        assertMigrated(client, expectedMigrationsHash)
      )
    }
    const confirmationCode = confirmationCodeFor(stage, backupId, target)
    const executed = stage === "verify" || options.confirmationCode !== undefined
    if (stage !== "verify" && executed && options.confirmationCode !== confirmationCode) {
      throw new Error("the confirmation code does not match this backup and database")
    }
    const startedAt = state?.startedAt ?? toUtcTimestamp(await options.bundle.clock.now())
    const requested = withKnownEnd(options.bundle, startedAt)
    const bundle = await validateRestorationBundle(
      executed && stage !== "verify" ? requested : withoutRepeatedAudit(requested)
    )
    operation.abortIfRequested()
    const { entries } = mergeErasureRegistry(
      [],
      bundle.batches.map((batch) => ({
        entries: batch.entries,
        sequence: batch.envelope.sequence,
        coverageAt: batch.envelope.coverageAt,
      }))
    )
    const keep = entries.filter((entry) => entry.state === "denied").length
    const preview: StagePreview = {
      stage,
      backupId,
      target,
      confirmationCode,
      coverage: bundle.coverage,
      erasures: { erase: entries.length - keep, keep },
    }
    if (!executed) return { executed, preview }

    const now = async () => toUtcTimestamp(await options.bundle.clock.now())
    const save = async (phase: StagedRestorationState["phase"]): Promise<void> => {
      const next: StagedRestorationState = {
        version: 1,
        phase,
        backupId,
        target,
        startedAt,
        updatedAt: await now(),
      }
      writePrivateJson(directory, STATE_FILE, next, fsDurability)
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

export const appendRestorationAudit = (directory: string, record: unknown): void =>
  appendPrivateLine(directory, AUDIT_FILE, record, fsDurability)
