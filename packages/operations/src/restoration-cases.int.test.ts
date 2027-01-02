import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import pg from "pg"
import { afterEach, describe, expect, inject, it } from "vitest"

import {
  bootstrapOwner,
  closePool,
  createContactErasureRecoveryUnitOfWork,
  createContactErasureUnitOfWork,
  createDatabase,
  listenPoolErrors,
  runMigrations,
} from "@portfolio/db"
import { eraseContactMessage, recoverStalledErasures } from "../../contact/src/index.ts"
import { createEmptyDatabase, dropDatabase, uniqueTestDatabaseName } from "@portfolio/db/testing"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { ManualClock } from "./clock.ts"
import { encryptAge, generateAgeIdentity, generateEd25519KeyPair, signJson } from "./crypto.ts"
import { createLocalErasureDestination } from "./erasure-destination.ts"
import { exportErasureBatch } from "./erasure-export.ts"
import { createLocalBackup } from "./local-backup.ts"
import { parseErasureEnvelope, type ErasureEntry } from "./formats.ts"
import { listRejectedBatches } from "./rejected-batches.ts"
import {
  inspectRestorationBundle,
  restoreIsolatedDatabase,
  validateRestorationBundle,
  type PersistedFinalExport,
  type RestorationBundleOptions,
  type RestorationInspectionOptions,
  type RestorationSource,
  type RestorationTargetOptions,
  type RestorationAlert,
  type TotalLossConfirmation,
  type TotalLossAuditRecord,
} from "./restoration.ts"
import { createLegacy042Database } from "./testing/legacy.ts"
import { createPgToolWrappers } from "./testing/pg-tools.ts"
import { testDatabaseUrlForRole } from "../../db/src/roles.ts"

const roots: string[] = []
const wrappers: Array<{ cleanup: () => void }> = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  for (const wrapper of wrappers.splice(0)) wrapper.cleanup()
})
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-restoration-cases-"))
  roots.push(root)
  return root
}
const getTools = () => {
  const tools = createPgToolWrappers()
  wrappers.push(tools)
  return tools
}
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

type World = Awaited<ReturnType<typeof createWorld>>

const createWorld = async (start = "2026-12-24T10:00:00.000Z") => {
  const root = makeRoot()
  const age = await generateAgeIdentity()
  const signing = generateEd25519KeyPair()
  const tools = getTools()
  const backups = join(root, "backups")
  const erasures = join(root, "erasures")
  const configs = join(root, "config")
  const destination = createLocalErasureDestination(erasures)
  const clock = new ManualClock(start)
  mkdirSync(configs, { recursive: true, mode: 0o700 })
  const configCiphertext = await encryptAge(
    new TextEncoder().encode(
      JSON.stringify({
        version: 4,
        secrets: { BETTER_AUTH_SECRET: "v4-secret-value-000000000000000000" },
        signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
      })
    ),
    age.recipient
  )
  writeFileSync(join(configs, "config-v4.json.enc"), configCiphertext, { mode: 0o600 })
  const v4 = {
    version: 4,
    sha256: sha256(configCiphertext),
    size: String(configCiphertext.byteLength),
  }
  return {
    root,
    age,
    signing,
    tools,
    backups,
    erasures,
    configs,
    destination,
    clock,
    v4,
    inventory: {
      activeVersion: 4,
      minimumVersion: 4,
      packages: { "4": { sha256: v4.sha256, size: v4.size } },
    },
  }
}

const addConfigVersion = async (
  world: World,
  version: number,
  secrets: Record<string, string>,
  signingPublicKeys: unknown = { "host-ed25519:test-1": world.signing.publicKey }
) => {
  const ciphertext = await encryptAge(
    new TextEncoder().encode(
      JSON.stringify({
        version,
        secrets,
        signingPublicKeys,
      })
    ),
    world.age.recipient
  )
  writeFileSync(join(world.configs, `config-v${version}.json.enc`), ciphertext, { mode: 0o600 })
  return {
    version,
    sha256: sha256(ciphertext),
    size: String(ciphertext.byteLength),
  }
}

const takeBackup = (
  world: World,
  connectionString: string,
  options: {
    directory?: string
    destination?: ReturnType<typeof createLocalErasureDestination>
    configVersion?: number
    config?: { sha256: string; size: string }
  } = {}
) => {
  const configVersion = options.configVersion ?? 4
  const config = options.config ?? world.v4
  return createLocalBackup({
    connectionString,
    directory: options.directory ?? world.backups,
    kind: "manual",
    configVersion,
    configSha256: config.sha256,
    configSize: config.size,
    ageRecipient: world.age.recipient,
    signingPrivateKey: world.signing.privateKey,
    keyRef: "host-ed25519:test-1",
    clock: world.clock,
    erasureDestination: options.destination ?? world.destination,
    pgDumpBinary: world.tools.pgDump,
    pgRestoreBinary: world.tools.pgRestore,
  })
}

const insertMessageAndOperation = async (
  pool: pg.Pool,
  organizationId: string,
  options: {
    messageId?: string
    operationId?: string
    status?: "pending" | "succeeded" | "denied" | "failed"
    exhausted?: boolean
    eraseMessage?: boolean
    job?: "none" | "live" | "dead" | "both"
    actors?: string[]
    result?: unknown
  } = {}
) => {
  const messageId = options.messageId ?? randomUUID()
  const operationIds = options.actors?.map(() => randomUUID()) ?? [
    options.operationId ?? randomUUID(),
  ]
  const statuses = options.actors
    ? options.actors.map((_, index) => (index === 0 ? (options.status ?? "pending") : "pending"))
    : [options.status ?? "pending"]
  const eraseMessage = options.eraseMessage ?? false
  await pool.query(
    `insert into app.contact_message
       (organization_id, id, locale, name, email, message, received_at, erased_at)
     values ($1, $2, 'en', $3, $4, $5, '2026-12-24T09:00:00Z', $6)`,
    [
      organizationId,
      messageId,
      eraseMessage ? null : "Synthetic Person",
      eraseMessage ? null : "person@example.com",
      eraseMessage ? null : "Synthetic message",
      eraseMessage ? new Date("2026-12-24T09:30:00Z") : null,
    ]
  )
  for (let index = 0; index < operationIds.length; index += 1) {
    const status = statuses[index]!
    await pool.query(
      `insert into app.operation
         (organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key,
          request_hash, status, response, result, created_at, completed_at, exhausted_at)
       values ($1, $2, $3, 'contact-message.erase', 'contact-message', $4, $5, 'hash', $6,
               '{"statusCode":202}'::jsonb, $7::jsonb, '2026-12-24T09:01:00Z', $8, $9)`,
      [
        organizationId,
        operationIds[index],
        options.actors?.[index] ?? "user:example-owner",
        messageId,
        randomUUID(),
        status,
        status === "pending" ? null : JSON.stringify(options.result ?? { reason: "previous" }),
        status === "pending" ? null : new Date("2026-12-24T09:02:00Z"),
        options.exhausted ? new Date("2026-12-24T09:03:00Z") : null,
      ]
    )
    const jobKind = options.job ?? "none"
    if (jobKind === "live" || jobKind === "both") {
      await pool.query(`insert into pgboss.job (name, data) values ('contact.erase', $1::jsonb)`, [
        JSON.stringify({ organizationId, operationId: operationIds[index], messageId }),
      ])
    }
    if (jobKind === "dead" || jobKind === "both") {
      await pool.query(
        `insert into pgboss.job (name, data) values ('contact.erase.dead', $1::jsonb)`,
        [JSON.stringify({ organizationId, operationId: operationIds[index], messageId })]
      )
    }
  }
  return { messageId, operationIds, operationId: operationIds[0]! }
}

const latestMigrationsHash = async (pool: pg.Pool): Promise<string> => {
  const { rows } = await pool.query<{ hash: string }>(
    "select md5(string_agg(hash, ',' order by id)) as hash from drizzle.__drizzle_migrations"
  )
  return rows[0]!.hash
}

const buildBundle = (
  world: World,
  database: { backupUrl: string },
  backup: { manifest: { id: string; snapshotAt: string }; backupDirectory: string },
  options: {
    source?: RestorationSource
    stoppedAt?: Date
    finalAt?: string
    sourceBackupUrl?: string
    destination?: ReturnType<typeof createLocalErasureDestination>
    erasureSources?: RestorationBundleOptions["erasureSources"]
    inventory?: RestorationBundleOptions["config"]["inventory"]
    maxCoverageGapMs?: number
    configVersion?: number
  } = {}
): RestorationBundleOptions => {
  const destination = options.destination ?? world.destination
  const stoppedAt = options.stoppedAt ?? new Date("2026-12-24T10:10:00.000Z")
  const source: RestorationSource =
    options.source ??
    ({
      kind: "available",
      stoppedAt,
      destination,
      exportFinal: async () => {
        if (options.finalAt) world.clock.set(options.finalAt)
        return exportErasureBatch({
          connectionString: options.sourceBackupUrl ?? database.backupUrl,
          clock: world.clock,
          ageRecipient: world.age.recipient,
          signingPrivateKey: world.signing.privateKey,
          keyRef: "host-ed25519:test-1",
          snapshotAt: new Date(backup.manifest.snapshotAt),
        })
      },
    } satisfies RestorationSource)
  return {
    backupDirectory: backup.backupDirectory,
    signingPublicKeys: { "host-ed25519:test-1": world.signing.publicKey },
    ageIdentity: world.age.identity,
    clock: world.clock,
    config: {
      directory: world.configs,
      inventory:
        options.inventory ??
        (options.configVersion === undefined || options.configVersion === 4
          ? world.inventory
          : {
              activeVersion: options.configVersion,
              minimumVersion: options.configVersion,
              packages: {
                "4": { sha256: world.v4.sha256, size: world.v4.size },
              },
            }),
    },
    erasureSources: options.erasureSources ?? [
      { kind: "erasures", destination: world.destination },
    ],
    maxCoverageGapMs: options.maxCoverageGapMs ?? 24 * 60 * 60 * 1000,
    source,
    authorization: {
      ownerConfirmation: {
        kind: "restoration",
        owner: "Synthetic Owner",
        backupId: backup.manifest.id,
        confirmedAt: "2026-12-24T09:00:00.000Z",
      },
      window: { from: "2026-12-23T00:00:00.000Z", to: "2026-12-27T00:00:00.000Z" },
    },
  }
}

const restoreIntoNewDatabase = async (
  world: World,
  database: { pool: pg.Pool; backupUrl: string },
  bundle: RestorationBundleOptions,
  options: { bootstrap?: boolean; bootstrapEmail?: string; sanitize?: boolean } = {}
) => {
  const adminUrl = inject("adminDatabaseUrl")
  const name = uniqueTestDatabaseName()
  const url = await createEmptyDatabase(adminUrl, name)
  const expectedMigrationsHash = await latestMigrationsHash(database.pool)
  const organizationId = (
    await database.pool.query<{ id: string }>("select id from app.organization limit 1")
  ).rows[0]?.id
  try {
    const result = await restoreIsolatedDatabase({
      bundle,
      incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
      target: {
        connectionString: url,
        expectedMigrationsHash,
        migrate: (connection) => runMigrations(connection),
        pgRestoreBinary: world.tools.pgRestore,
        tempRoot: join(world.root, `tmp-${name}`),
        ...(options.sanitize !== undefined ? { sanitize: options.sanitize } : {}),
        bootstrapOwner: async () => {
          if (options.bootstrap === false || !organizationId) return
          const pool = new pg.Pool({ connectionString: url, max: 1 })
          listenPoolErrors(pool, () => undefined)
          try {
            await bootstrapOwner(createDatabase({ client: pool }), {
              organizationId,
              organizationName: "Synthetic Organization",
              email: options.bootstrapEmail ?? "owner@example.com",
              name: "Synthetic Owner",
            })
          } finally {
            await closePool(pool).catch(() => false)
          }
        },
      },
    })
    return { result, adminUrl, name, url }
  } catch (error) {
    await dropDatabase(adminUrl, name)
    throw error
  }
}

const withTargetPool = async <T>(
  adminUrl: string,
  name: string,
  work: (pool: pg.Pool) => Promise<T>
) => {
  const url = (() => {
    const parsed = new URL(adminUrl)
    parsed.pathname = `/${name}`
    return parsed.toString()
  })()
  const pool = new pg.Pool({ connectionString: url, max: 2 })
  listenPoolErrors(pool, () => undefined)
  try {
    return await work(pool)
  } finally {
    await closePool(pool).catch(() => false)
  }
}

const makeCraftedBatch = async (
  world: World,
  entries: ErasureEntry[],
  sequence: string,
  coverageAt: string,
  keyRef = "host-ed25519:test-1"
) => {
  const ciphertext = await encryptAge(
    new TextEncoder().encode(JSON.stringify({ version: 1, entries })),
    world.age.recipient
  )
  const signed = signJson(
    {
      version: 1 as const,
      sequence,
      coverageAt,
      ciphertextSha256: sha256(ciphertext),
      ciphertextSize: String(ciphertext.byteLength),
      keyRef,
    },
    world.signing.privateKey
  )
  const envelope = parseErasureEnvelope(signed, world.signing.publicKey, ciphertext)
  return { envelope, ciphertext }
}

const writeCraftedBatch = async (
  world: World,
  destination: ReturnType<typeof createLocalErasureDestination>,
  entries: ErasureEntry[],
  sequence: string,
  coverageAt: string,
  keyRef = "host-ed25519:test-1"
) => destination.write(await makeCraftedBatch(world, entries, sequence, coverageAt, keyRef))

describe("restoration cases (b) to (g) and union precedence", () => {
  const database = setupTestDatabase()

  it("applies a done batch over a pending snapshot (case b)", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    const target = await insertMessageAndOperation(database.pool, organizationId, { job: "both" })
    const backup = await takeBackup(world, database.backupUrl)
    world.clock.set("2026-12-24T10:05:00.000Z")
    await database.pool.query(
      `update app.contact_message set name = null, email = null, message = null,
              erased_at = clock_timestamp() where id = $1`,
      [target.messageId]
    )
    await database.pool.query(
      `update app.operation set status = 'succeeded', result = '{"outcome":"erased"}'::jsonb,
              completed_at = clock_timestamp() where id = $1`,
      [target.operationId]
    )
    const restored = await restoreIntoNewDatabase(
      world,
      database,
      buildBundle(world, database, backup, { finalAt: "2026-12-24T10:11:00.000Z" }),
      { bootstrap: false }
    )
    try {
      expect(restored.result.merge.failedRequests).toEqual([])
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows } = await pool.query(
          `select
             (select name from app.contact_message where id = $2) as name,
             (select erased_at is not null from app.contact_message where id = $2) as erased,
             (select status from app.operation where id = $1) as status,
             (select state from app.erasure_registry where operation_id = $1) as registered,
             (select count(*)::int from pgboss.job where data->>'operationId' = $1::text) as jobs,
             (select json_agg(json_build_array(decision, reason)) from app.audit_entry
                where operation_id = $1 and action = 'contact-message.erase') as audit`,
          [target.operationId, target.messageId]
        )
        expect(rows).toEqual([
          {
            name: null,
            erased: true,
            status: "succeeded",
            registered: "done",
            jobs: 0,
            audit: [["allowed", null]],
          },
        ])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }
  })

  it("erases a message with one done and one denied pending operation (case c)", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    const target = await insertMessageAndOperation(database.pool, organizationId, {
      actors: ["user:first-owner", "user:second-owner"],
      job: "both",
    })
    const backup = await takeBackup(world, database.backupUrl)
    world.clock.set("2026-12-24T10:05:00.000Z")
    await database.pool.query(
      `update app.contact_message set name = null, email = null, message = null,
              erased_at = clock_timestamp() where id = $1`,
      [target.messageId]
    )
    await database.pool.query(
      `update app.operation set status = 'succeeded', result = '{"outcome":"erased"}'::jsonb,
              completed_at = clock_timestamp() where id = $1`,
      [target.operationIds[0]]
    )
    await database.pool.query(
      `update app.operation set status = 'denied', result = '{"reason":"grant_revoked"}'::jsonb,
              completed_at = clock_timestamp() where id = $1`,
      [target.operationIds[1]]
    )
    const restored = await restoreIntoNewDatabase(
      world,
      database,
      buildBundle(world, database, backup, { finalAt: "2026-12-24T10:11:00.000Z" }),
      { bootstrap: false }
    )
    try {
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows } = await pool.query(
          `select
             (select erased_at is not null from app.contact_message where id = $3) as erased,
             (select status from app.operation where id = $1) as first_status,
             (select status from app.operation where id = $2) as second_status,
             (select state from app.erasure_registry where operation_id = $1) as first_registered,
             (select state from app.erasure_registry where operation_id = $2) as second_registered,
             (select count(*)::int from pgboss.job where data->>'operationId'
                in ($1::text, $2::text)) as jobs`,
          [target.operationIds[0], target.operationIds[1], target.messageId]
        )
        expect(rows).toEqual([
          {
            erased: true,
            first_status: "succeeded",
            second_status: "denied",
            first_registered: "done",
            second_registered: "denied",
            jobs: 0,
          },
        ])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }
  })

  it("applies and audits a post-snapshot request without creating an operation (case d)", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    const messageId = randomUUID()
    await database.pool.query(
      `insert into app.contact_message
         (organization_id, id, locale, name, email, message, received_at)
       values ($1, $2, 'en', 'Post Snapshot', 'post@example.com', 'After snapshot',
               '2026-12-24T09:00:00Z')`,
      [organizationId, messageId]
    )
    const backup = await takeBackup(world, database.backupUrl)
    const operationId = randomUUID()
    await database.pool.query(
      `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
          idempotency_key, request_hash, status, response, created_at)
       values ($1, $2, 'user:example-owner', 'contact-message.erase', 'contact-message', $3,
               $4, 'hash', 'pending', '{"statusCode":202}'::jsonb, now())`,
      [organizationId, operationId, messageId, randomUUID()]
    )
    await database.pool.query(
      `insert into pgboss.job (name, data) values ('contact.erase', $1::jsonb)`,
      [JSON.stringify({ organizationId, operationId, messageId })]
    )
    const restored = await restoreIntoNewDatabase(
      world,
      database,
      buildBundle(world, database, backup, { finalAt: "2026-12-24T10:11:00.000Z" }),
      { bootstrap: false }
    )
    try {
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows } = await pool.query(
          `select
             (select erased_at is not null from app.contact_message where id = $2) as erased,
             (select count(*)::int from app.operation where id = $1) as operations,
             (select state from app.erasure_registry where operation_id = $1) as registered,
             (select count(*)::int from app.audit_entry
                where operation_id = $1 and action = 'contact-message.erase' and decision = 'allowed') as audits,
             (select count(*)::int from pgboss.job where data->>'operationId' = $1::text) as jobs`,
          [operationId, messageId]
        )
        expect(rows).toEqual([
          { erased: true, operations: 0, registered: "done", audits: 1, jobs: 0 },
        ])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }
  })

  it("keeps failed requests intact and reports them separately (case e)", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    const failed = await insertMessageAndOperation(database.pool, organizationId, {
      status: "failed",
      result: { reason: "failed" },
    })
    const denied = await insertMessageAndOperation(database.pool, organizationId, {
      status: "denied",
      result: { reason: "grant_revoked" },
    })
    const backup = await takeBackup(world, database.backupUrl)
    const restored = await restoreIntoNewDatabase(
      world,
      database,
      buildBundle(world, database, backup, { finalAt: "2026-12-24T10:11:00.000Z" }),
      { bootstrap: false }
    )
    try {
      expect(restored.result.merge.failedRequests).toEqual([
        expect.objectContaining({
          organizationId,
          operationId: failed.operationId,
          messageId: failed.messageId,
        }),
      ])
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows } = await pool.query(
          `select
             (select name from app.contact_message where id = $3) as failed_name,
             (select name from app.contact_message where id = $4) as denied_name,
             (select status from app.operation where id = $1) as failed_status,
             (select state::text from app.erasure_registry
                where operation_id = $1) as failed_registered,
             (select reason::text from app.erasure_registry
                where operation_id = $1) as failed_reason,
             (select status from app.operation where id = $2) as denied_status`,
          [failed.operationId, denied.operationId, failed.messageId, denied.messageId]
        )
        expect(rows).toEqual([
          {
            failed_name: "Synthetic Person",
            denied_name: "Synthetic Person",
            failed_status: "failed",
            failed_registered: "denied",
            failed_reason: "failed",
            denied_status: "denied",
          },
        ])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }
  })

  it("moves a pending operation to failed from a failed batch and keeps the message intact", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    const target = await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const failedSequence = (BigInt(backup.manifest.erasureSequence) + 1n).toString()
    const failedDestination = createLocalErasureDestination(join(world.root, "failed-batch"))
    await writeCraftedBatch(
      world,
      failedDestination,
      [
        {
          organizationId,
          operationId: target.operationId,
          messageId: target.messageId,
          occurredAt: "2026-12-24T10:06:00.000Z",
          state: "denied",
          stateVersion: 2,
          reason: "failed",
          sequence: failedSequence,
        },
      ],
      failedSequence,
      "2026-12-24T10:06:00.000Z"
    )
    world.clock.set("2026-12-24T10:10:00.000Z")
    const restored = await restoreIntoNewDatabase(
      world,
      database,
      buildBundle(world, database, backup, {
        source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
        erasureSources: [{ kind: "erasures", destination: failedDestination }],
      }),
      { bootstrap: false }
    )
    try {
      expect(restored.result.merge.failedRequests).toContainEqual(
        expect.objectContaining({
          organizationId,
          operationId: target.operationId,
          messageId: target.messageId,
        })
      )
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows } = await pool.query(
          `select
             (select name from app.contact_message where id = $2) as name,
             (select email from app.contact_message where id = $2) as email,
             (select message from app.contact_message where id = $2) as message,
             (select status from app.operation where id = $1) as status,
             (select state from app.erasure_registry where operation_id = $1) as registered,
             (select reason from app.erasure_registry where operation_id = $1) as reason,
             (select json_agg(json_build_array(decision, reason)) from app.audit_entry
                where operation_id = $1 and action = 'contact-message.erase') as audit`,
          [target.operationId, target.messageId]
        )
        expect(rows).toEqual([
          {
            name: "Synthetic Person",
            email: "person@example.com",
            message: "Synthetic message",
            status: "failed",
            registered: "denied",
            reason: "failed",
            audit: [["denied", "failed"]],
          },
        ])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }
  })

  it("keeps an already erased message erased and removes its submission record (case f)", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    const target = await insertMessageAndOperation(database.pool, organizationId, {
      status: "succeeded",
      eraseMessage: true,
      result: { outcome: "erased" },
    })
    await database.pool.query(
      `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
          idempotency_key, request_hash, status, response, result, created_at, completed_at)
       values ($1, $2, 'anonymous', 'contact-message.submit', 'contact-message', $3, $4, 'hash',
               'succeeded', '{}'::jsonb, '{}'::jsonb, now(), now())`,
      [organizationId, randomUUID(), target.messageId, randomUUID()]
    )
    const backup = await takeBackup(world, database.backupUrl)
    const restored = await restoreIntoNewDatabase(
      world,
      database,
      buildBundle(world, database, backup, { finalAt: "2026-12-24T10:11:00.000Z" }),
      { bootstrap: false }
    )
    try {
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows } = await pool.query(
          `select
             (select erased_at is not null from app.contact_message where id = $2) as erased,
             (select status from app.operation where id = $1) as status,
             (select state from app.erasure_registry where operation_id = $1) as registered,
             (select count(*)::int from app.operation where action = 'contact-message.submit'
                and resource_id = $2) as submissions`,
          [target.operationId, target.messageId]
        )
        expect(rows).toEqual([
          { erased: true, status: "succeeded", registered: "done", submissions: 0 },
        ])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }
  })

  it("applies an exhausted pending request and discards its dead letter (case g)", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    const target = await insertMessageAndOperation(database.pool, organizationId, {
      exhausted: true,
      job: "dead",
    })
    const backup = await takeBackup(world, database.backupUrl)
    const restored = await restoreIntoNewDatabase(
      world,
      database,
      buildBundle(world, database, backup, { finalAt: "2026-12-24T10:11:00.000Z" }),
      { bootstrap: false }
    )
    try {
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows } = await pool.query(
          `select
             (select erased_at is not null from app.contact_message where id = $2) as erased,
             (select status from app.operation where id = $1) as status,
             (select exhausted_at is not null from app.operation where id = $1) as exhausted,
             (select state from app.erasure_registry where operation_id = $1) as registered,
             (select count(*)::int from pgboss.job where name = 'contact.erase.dead'
                and data->>'operationId' = $1::text) as dead_letters`,
          [target.operationId, target.messageId]
        )
        expect(rows).toEqual([
          {
            erased: true,
            status: "succeeded",
            exhausted: true,
            registered: "done",
            dead_letters: 0,
          },
        ])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }
  })

  it("resolves stateVersion and batch ties while the final sequence never regresses", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    const entryFor = (
      operationId: string,
      messageId: string,
      state: "pending" | "done" | "denied",
      stateVersion: 1 | 2,
      reason: "denied" | "failed" | null,
      sequence: string,
      occurredAt: string
    ): ErasureEntry => ({
      organizationId,
      operationId,
      messageId,
      occurredAt,
      state,
      stateVersion,
      reason,
      sequence,
    })
    const strong = await insertMessageAndOperation(database.pool, organizationId, {
      status: "succeeded",
      eraseMessage: true,
      result: { outcome: "erased" },
    })
    const tied = await insertMessageAndOperation(database.pool, organizationId, {
      status: "denied",
      result: { reason: "denied" },
    })
    const backup = await takeBackup(world, database.backupUrl)
    const craftedSequence = BigInt(backup.manifest.erasureSequence) + 2n
    const craftedStrongSequence = (craftedSequence - 1n).toString()
    const craftedTiedSequence = craftedSequence.toString()
    const craftedDestination = createLocalErasureDestination(join(world.root, "crafted"))
    await writeCraftedBatch(
      world,
      craftedDestination,
      [
        // Lower stateVersion loses even with a newer/higher sequence.
        entryFor(
          strong.operationId,
          strong.messageId,
          "pending",
          1,
          null,
          craftedStrongSequence,
          "2026-12-24T10:06:00.000Z"
        ),
        // Equal terminal stateVersion: the batch wins even with an older occurrence instant.
        entryFor(
          tied.operationId,
          tied.messageId,
          "done",
          2,
          null,
          craftedTiedSequence,
          "2026-12-24T08:00:00.000Z"
        ),
      ],
      craftedTiedSequence,
      "2026-12-24T10:06:00.000Z"
    )
    world.clock.set("2026-12-24T10:10:00.000Z")
    const bundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
      erasureSources: [{ kind: "erasures", destination: craftedDestination }],
    })
    const restored = await restoreIntoNewDatabase(world, database, bundle, { bootstrap: false })
    try {
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows } = await pool.query(
          `select operation_id::text as operation_id, state, state_version, sequence::text as sequence
             from app.erasure_registry where operation_id = any($1::uuid[]) order by operation_id`,
          [[strong.operationId, tied.operationId]]
        )
        expect(Object.fromEntries(rows.map((row) => [row.operation_id, row]))).toEqual({
          [strong.operationId]: {
            operation_id: strong.operationId,
            state: "done",
            state_version: 2,
            sequence: craftedStrongSequence,
          },
          [tied.operationId]: {
            operation_id: tied.operationId,
            state: "done",
            state_version: 2,
            sequence: craftedTiedSequence,
          },
        })
        const tiedMessage = await pool.query(
          "select erased_at is not null as erased from app.contact_message where id = $1",
          [tied.messageId]
        )
        expect(tiedMessage.rows).toEqual([{ erased: true }])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }
  })

  it("applies a valid hold batch into the union and changes state and message", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    const target = await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const holdSequence = (BigInt(backup.manifest.erasureSequence) + 1n).toString()
    const holdDestination = createLocalErasureDestination(join(world.root, "hold-valid"))
    await writeCraftedBatch(
      world,
      holdDestination,
      [
        {
          organizationId,
          operationId: target.operationId,
          messageId: target.messageId,
          occurredAt: "2026-12-24T10:06:00.000Z",
          state: "done",
          stateVersion: 2,
          reason: null,
          sequence: holdSequence,
        },
      ],
      holdSequence,
      "2026-12-24T10:06:00.000Z"
    )
    world.clock.set("2026-12-24T10:10:00.000Z")
    const bundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
      erasureSources: [{ kind: "hold", destination: holdDestination }],
    })
    const restored = await restoreIntoNewDatabase(world, database, bundle, { bootstrap: false })
    try {
      expect(restored.result.merge.erasedMessages).toBeGreaterThanOrEqual(1)
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows } = await pool.query(
          `select
             (select erased_at is not null from app.contact_message where id = $2) as erased,
             (select name is null and email is null and message is null
                from app.contact_message where id = $2) as cleared,
             (select status from app.operation where id = $1) as status,
             (select state from app.erasure_registry where operation_id = $1) as registered,
             (select state_version from app.erasure_registry where operation_id = $1) as version,
             (select sequence::text from app.erasure_registry where operation_id = $1) as sequence,
             (select count(*)::int from app.audit_entry
                where operation_id = $1 and decision = 'allowed') as audits`,
          [target.operationId, target.messageId]
        )
        expect(rows).toEqual([
          {
            erased: true,
            cleared: true,
            status: "succeeded",
            registered: "done",
            version: 2,
            sequence: holdSequence,
            audits: 1,
          },
        ])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }
  })
})

describe("erasure fusion and job discard keep organization in the key (P3r)", () => {
  const database = setupTestDatabase()

  it("preserves the same operationId in two organizations with distinct states and discards only their jobs", async () => {
    const world = await createWorld()
    const orgA = await database.createOrganization()
    const orgB = await database.createOrganization()
    const orgC = await database.createOrganization()
    const sharedOperationId = randomUUID()
    const msgA = randomUUID()
    const msgB = randomUUID()
    await database.pool.query(
      `insert into app.contact_message (organization_id, id, locale, name, email, message, received_at)
       values ($1, $2, 'en', 'Person A', 'a@example.com', 'Message A', '2026-12-24T09:00:00Z'),
              ($3, $4, 'en', 'Person B', 'b@example.com', 'Message B', '2026-12-24T09:00:00Z')`,
      [orgA, msgA, orgB, msgB]
    )
    for (const [org, msg] of [
      [orgA, msgA],
      [orgB, msgB],
    ] as const) {
      await database.pool.query(
        `insert into app.operation
           (organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key,
            request_hash, status, response, created_at)
         values ($1, $2, 'user:owner', 'contact-message.erase', 'contact-message', $3, $4,
                 'hash', 'pending', '{"statusCode":202}'::jsonb, '2026-12-24T09:01:00Z')`,
        [org, sharedOperationId, msg, randomUUID()]
      )
      await database.pool.query(
        `insert into pgboss.job (name, data) values ('contact.erase', $1::jsonb)`,
        [JSON.stringify({ organizationId: org, operationId: sharedOperationId, messageId: msg })]
      )
    }
    const otherMessageId = randomUUID()
    await database.pool.query(
      `insert into pgboss.job (name, data) values ('contact.erase', $1::jsonb)`,
      [
        JSON.stringify({
          organizationId: orgC,
          operationId: sharedOperationId,
          messageId: otherMessageId,
        }),
      ]
    )
    const backup = await takeBackup(world, database.backupUrl)
    world.clock.set("2026-12-24T10:05:00.000Z")
    await database.pool.query(
      `update app.contact_message set name = null, email = null, message = null,
              erased_at = clock_timestamp() where organization_id = $1 and id = $2`,
      [orgA, msgA]
    )
    await database.pool.query(
      `update app.operation set status = 'succeeded', result = '{"outcome":"erased"}'::jsonb,
              completed_at = clock_timestamp() where organization_id = $1 and id = $2`,
      [orgA, sharedOperationId]
    )
    await database.pool.query(
      `update app.operation set status = 'denied', result = '{"reason":"grant_revoked"}'::jsonb,
              completed_at = clock_timestamp() where organization_id = $1 and id = $2`,
      [orgB, sharedOperationId]
    )
    const restored = await restoreIntoNewDatabase(
      world,
      database,
      buildBundle(world, database, backup, { finalAt: "2026-12-24T10:11:00.000Z" }),
      { bootstrap: false }
    )
    try {
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows: registry } = await pool.query<{
          organization_id: string
          operation_id: string
          state: string
        }>(
          `select organization_id::text as organization_id, operation_id::text as operation_id,
                  state
             from app.erasure_registry
            where operation_id = $1
            order by organization_id`,
          [sharedOperationId]
        )
        expect(Object.fromEntries(registry.map((row) => [row.organization_id, row.state]))).toEqual(
          {
            [orgA]: "done",
            [orgB]: "denied",
          }
        )
        expect(registry).toHaveLength(2)
        const state = await pool.query(
          `select
             (select erased_at is not null from app.contact_message
                where organization_id = $1 and id = $2) as a_erased,
             (select name from app.contact_message
                where organization_id = $3 and id = $4) as b_name,
             (select count(*)::int from pgboss.job
                where data->>'operationId' = $5::text and data->>'organizationId' = $1::text) as a_jobs,
             (select count(*)::int from pgboss.job
                where data->>'operationId' = $5::text and data->>'organizationId' = $3::text) as b_jobs,
             (select count(*)::int from pgboss.job
                where data->>'operationId' = $5::text and data->>'organizationId' = $6::text) as c_jobs`,
          [orgA, msgA, orgB, msgB, sharedOperationId, orgC]
        )
        expect(state.rows).toEqual([
          { a_erased: true, b_name: "Person B", a_jobs: 0, b_jobs: 0, c_jobs: 1 },
        ])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }
  })
})

describe("restoration reconciles pending registry entries over terminal operations (Spec 004, 8.1, P3r)", () => {
  const database = setupTestDatabase()

  it("turns pending over a succeeded operation into done and fails closed over a terminal denial", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    const succeeded = await insertMessageAndOperation(database.pool, organizationId, {
      status: "succeeded",
      result: { outcome: "erased" },
    })
    await database.pool.query(
      `update app.erasure_registry
          set state = 'pending', state_version = 1, reason = null
        where organization_id = $1 and operation_id = $2`,
      [organizationId, succeeded.operationId]
    )
    const backup = await takeBackup(world, database.backupUrl)
    const restored = await restoreIntoNewDatabase(
      world,
      database,
      buildBundle(world, database, backup, {
        source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
      }),
      { bootstrap: false }
    )
    try {
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows } = await pool.query(
          `select
             (select erased_at is not null from app.contact_message where id = $2) as erased,
             (select status from app.operation where id = $1) as status,
             (select state from app.erasure_registry where operation_id = $1) as registered,
             (select state_version from app.erasure_registry where operation_id = $1) as version,
             (select count(*)::int from app.audit_entry
                where operation_id = $1 and decision = 'allowed') as audits`,
          [succeeded.operationId, succeeded.messageId]
        )
        expect(rows).toEqual([
          { erased: true, status: "succeeded", registered: "done", version: 2, audits: 1 },
        ])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }

    const denied = await insertMessageAndOperation(database.pool, organizationId, {
      status: "denied",
      result: { reason: "denied" },
    })
    await database.pool.query(
      `update app.erasure_registry
          set state = 'pending', state_version = 1, reason = null
        where organization_id = $1 and operation_id = $2`,
      [organizationId, denied.operationId]
    )
    const conflictWorld = await createWorld("2026-12-24T10:20:00.000Z")
    const conflictBackup = await takeBackup(conflictWorld, database.backupUrl)
    await expect(
      restoreIntoNewDatabase(
        conflictWorld,
        database,
        buildBundle(conflictWorld, database, conflictBackup, {
          source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:30:00.000Z") },
        }),
        { bootstrap: false }
      )
    ).rejects.toThrow(/pending erasure registry entry conflicts/)
  })
})

describe("restoration configuration rotation (Spec 004, 8.1, T31)", () => {
  const database = setupTestDatabase()

  it("restores only the current v5 after rotation and fails closed on tamper, absence or pending publication", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const v5 = await addConfigVersion(world, 5, {
      BETTER_AUTH_SECRET: "v5-secret-value-000000000000000000",
    })
    const inventory = {
      activeVersion: 5,
      minimumVersion: 5,
      packages: {
        "4": { sha256: world.v4.sha256, size: world.v4.size },
        "5": { sha256: v5.sha256, size: v5.size },
      },
    }
    const bundle = buildBundle(world, database, backup, {
      inventory,
      configVersion: 5,
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
    })
    const restored = await restoreIntoNewDatabase(world, database, bundle, { bootstrap: false })
    try {
      expect(restored.result.activeConfig.version).toBe(5)
      expect(restored.result.activeConfig.payload.secrets.BETTER_AUTH_SECRET).toBe(
        "v5-secret-value-000000000000000000"
      )
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }

    const v5Path = join(world.configs, "config-v5.json.enc")
    const v5Bytes = readFileSync(v5Path)
    const v4Path = join(world.configs, "config-v4.json.enc")
    const v4Bytes = readFileSync(v4Path)

    // Tampered historical v4 ciphertext: manifest.configSha256 historical integrity must still hold.
    writeFileSync(v4Path, Buffer.concat([v4Bytes, Buffer.from("tampered")]), { mode: 0o600 })
    await expect(validateRestorationBundle(bundle)).rejects.toThrow(/v4 integrity/)
    writeFileSync(v4Path, v4Bytes, { mode: 0o600 })

    // Tampered current v5 ciphertext never falls back to v4.
    writeFileSync(v5Path, Buffer.from("tampered v5"), { mode: 0o600 })
    await expect(validateRestorationBundle(bundle)).rejects.toThrow(/v5 integrity/)
    // Missing v5 with an inventory that already expects it: fail closed, no fallback.
    rmSync(v5Path)
    await expect(
      validateRestorationBundle({ ...bundle, config: { ...bundle.config, inventory } })
    ).rejects.toThrow(/v5 is missing/)
    writeFileSync(v5Path, v5Bytes, { mode: 0o600 })

    // A pending rotation or a minimum version above the active one blocks execution.
    await expect(
      validateRestorationBundle({
        ...bundle,
        config: { ...bundle.config, inventory: { ...inventory, pendingPublication: true } },
      })
    ).rejects.toThrow(/pending publication/)
    await expect(
      validateRestorationBundle({
        ...bundle,
        config: {
          ...bundle.config,
          inventory: { ...inventory, activeVersion: 4, minimumVersion: 5 },
        },
      })
    ).rejects.toThrow(/rotation or revocation/)
  })
})

const totalLossConfirmation = (
  audit: TotalLossAuditRecord[],
  reason = "owner accepted the uncovered interval after total loss"
): TotalLossConfirmation => ({
  kind: "total-loss",
  owner: "Synthetic Owner",
  reason,
  confirmedAt: "2026-12-24T09:00:00.000Z",
  audit: (record) => {
    audit.push(record)
  },
})

const copyBackupSet = (sourceDirectory: string, targetDirectory: string): void => {
  mkdirSync(targetDirectory, { recursive: true, mode: 0o700 })
  chmodSync(targetDirectory, 0o700)
  for (const entry of readdirSync(sourceDirectory)) {
    const source = join(sourceDirectory, entry)
    const target = join(targetDirectory, entry)
    copyFileSync(source, target)
    chmodSync(target, 0o600)
  }
}

describe("restoration signing key validity history (Spec 004, 8.1, P3r)", () => {
  const database = setupTestDatabase()

  it("accepts emissions before key expiry and rejects manifests or batches after expiry or revocation", async () => {
    const world = await createWorld("2026-12-24T09:30:00.000Z")
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const keyHistory = {
      "host-ed25519:test-1": {
        publicKey: world.signing.publicKey,
        validFrom: "2026-12-24T09:00:00.000Z",
        validUntil: "2026-12-24T10:00:00.000Z",
      },
    }
    const acceptedBundle = {
      ...buildBundle(world, database, backup, {
        source: { kind: "total-loss", lossAt: new Date("2026-12-24T09:40:00.000Z") },
      }),
      signingPublicKeys: keyHistory,
    }
    const accepted = await validateRestorationBundle(acceptedBundle)
    expect(accepted.manifest.id).toBe(backup.manifest.id)
    expect(accepted.batches.length).toBeGreaterThan(0)

    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_key_expired")
    const targetUrl = await createEmptyDatabase(adminUrl, name)
    try {
      world.clock.set("2026-12-24T10:30:00.000Z")
      const afterDestination = createLocalErasureDestination(join(world.root, "erasures-expired"))
      const afterBackup = await takeBackup(world, database.backupUrl, {
        directory: join(world.root, "backups-expired"),
        destination: afterDestination,
      })
      const afterBundle = {
        ...buildBundle(world, database, afterBackup, {
          destination: afterDestination,
          erasureSources: [{ kind: "erasures", destination: afterDestination }],
          source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:40:00.000Z") },
        }),
        signingPublicKeys: keyHistory,
      }
      await expect(
        restoreIsolatedDatabase({
          bundle: afterBundle,
          incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
          target: {
            connectionString: targetUrl,
            expectedMigrationsHash: await latestMigrationsHash(database.pool),
            migrate: (connection) => runMigrations(connection),
            pgRestoreBinary: world.tools.pgRestore,
            tempRoot: join(world.root, "tmp-key-expired"),
            bootstrapOwner: async () => undefined,
          },
        })
      ).rejects.toThrow(/signing key is expired|validity period/)
      const pool = new pg.Pool({ connectionString: targetUrl, max: 1 })
      listenPoolErrors(pool, () => undefined)
      try {
        const { rows } = await pool.query<{ app: string | null }>(
          "select to_regnamespace('app')::text as app"
        )
        expect(rows).toEqual([{ app: null }])
      } finally {
        await closePool(pool).catch(() => false)
      }
    } finally {
      await dropDatabase(adminUrl, name)
    }

    const revokedWorld = await createWorld("2026-12-24T09:30:00.000Z")
    const revokedBackup = await takeBackup(revokedWorld, database.backupUrl)
    const revokedBundle = {
      ...buildBundle(revokedWorld, database, revokedBackup, {
        source: { kind: "total-loss", lossAt: new Date("2026-12-24T09:40:00.000Z") },
      }),
      signingPublicKeys: {
        "host-ed25519:test-1": {
          publicKey: revokedWorld.signing.publicKey,
          validFrom: "2026-12-24T09:00:00.000Z",
          validUntil: "2026-12-24T10:00:00.000Z",
          revokedAt: "2026-12-24T09:20:00.000Z",
        },
      },
    }
    await expect(validateRestorationBundle(revokedBundle)).rejects.toThrow(/revoked/)

    const finalSource: RestorationSource = {
      kind: "available",
      stoppedAt: new Date("2026-12-24T10:05:00.000Z"),
      destination: world.destination,
      exportFinal: async () => {
        world.clock.set("2026-12-24T10:30:00.000Z")
        return exportErasureBatch({
          connectionString: database.backupUrl,
          clock: world.clock,
          ageRecipient: world.age.recipient,
          signingPrivateKey: world.signing.privateKey,
          keyRef: "host-ed25519:test-1",
          snapshotAt: new Date(backup.manifest.snapshotAt),
        })
      },
    }
    await expect(
      validateRestorationBundle({
        ...buildBundle(world, database, backup, { source: finalSource }),
        signingPublicKeys: keyHistory,
      })
    ).rejects.toThrow(/erasure envelope signing key is expired|validity period/)
  })

  it("accepts a config package whose signing public keys carry validity intervals", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const keyHistory = {
      "host-ed25519:test-1": {
        publicKey: world.signing.publicKey,
        validFrom: "2026-12-24T00:00:00.000Z",
        validUntil: "2026-12-25T00:00:00.000Z",
        revokedAt: null,
      },
    }
    const v5 = await addConfigVersion(
      world,
      5,
      { BETTER_AUTH_SECRET: "v5-secret-value-000000000000000000" },
      keyHistory
    )
    const inventory = {
      activeVersion: 5,
      minimumVersion: 5,
      packages: {
        "4": { sha256: world.v4.sha256, size: world.v4.size },
        "5": { sha256: v5.sha256, size: v5.size },
      },
    }
    const validated = await validateRestorationBundle(
      buildBundle(world, database, backup, {
        inventory,
        configVersion: 5,
        source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
      })
    )
    expect(validated.activeConfig.version).toBe(5)
    expect(validated.activeConfig.payload.signingPublicKeys).toEqual(keyHistory)
  })

  it("rejects malformed key formats in manifests and batches without touching the target", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const publicKey = world.signing.publicKey
    const variants: [string, unknown][] = [
      [
        "outer revokedAt with periods",
        {
          publicKey,
          revokedAt: "2026-12-24T09:00:00.000Z",
          periods: [{ publicKey, validFrom: "2026-12-24T08:00:00.000Z" }],
        },
      ],
      [
        "outer revoked flag with periods",
        {
          publicKey,
          revoked: true,
          periods: [{ publicKey, validFrom: "2026-12-24T08:00:00.000Z" }],
        },
      ],
      [
        "outer validUntil with periods",
        {
          publicKey,
          validUntil: "2026-12-24T09:00:00.000Z",
          periods: [{ publicKey, validFrom: "2026-12-24T08:00:00.000Z" }],
        },
      ],
      [
        "active and revoked list",
        [
          { publicKey, validFrom: "2026-12-24T08:00:00.000Z" },
          { publicKey, revokedAt: "2026-12-24T09:00:00.000Z" },
        ],
      ],
      ["revocations object", { publicKey, revocations: { from: "2026-12-24T09:00:00.000Z" } }],
      [
        "revocations with revokedFrom",
        { publicKey, revocations: [{ revokedFrom: "2026-12-24T09:00:00.000Z" }] },
      ],
      ["unknown validTo", { publicKey, validTo: "2026-12-24T09:00:00.000Z" }],
      ["unknown revoked_at", { publicKey, revoked_at: "2026-12-24T09:00:00.000Z" }],
    ]
    const baseBundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
    })
    const badDestination = createLocalErasureDestination(join(world.root, "bad-key-batches"))
    await writeCraftedBatch(
      world,
      badDestination,
      [],
      "0",
      "2026-12-24T10:05:00.000Z",
      "host-ed25519:batch-1"
    )
    const batchBundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
      erasureSources: [{ kind: "erasures", destination: badDestination }],
    })
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_bad_key")
    const targetUrl = await createEmptyDatabase(adminUrl, name)
    const targetBase = {
      connectionString: targetUrl,
      expectedMigrationsHash: await latestMigrationsHash(database.pool),
      migrate: (connection: string) => runMigrations(connection),
      pgRestoreBinary: world.tools.pgRestore,
      tempRoot: join(world.root, "tmp-bad-key"),
      bootstrapOwner: async () => undefined,
    }
    try {
      for (const [label, entry] of variants) {
        await expect(
          restoreIsolatedDatabase({
            bundle: {
              ...baseBundle,
              signingPublicKeys: { "host-ed25519:test-1": entry as never },
            },
            incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
            target: targetBase,
          }),
          `manifest ${label}`
        ).rejects.toThrow(/signing key/)
        await expect(
          restoreIsolatedDatabase({
            bundle: {
              ...batchBundle,
              signingPublicKeys: {
                "host-ed25519:test-1": publicKey,
                "host-ed25519:batch-1": entry as never,
              },
            },
            incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
            target: targetBase,
          }),
          `batch ${label}`
        ).rejects.toThrow(/signing key/)
      }
      const pool = new pg.Pool({ connectionString: targetUrl, max: 1 })
      listenPoolErrors(pool, () => undefined)
      try {
        const { rows } = await pool.query<{ app: string | null }>(
          "select to_regnamespace('app')::text as app"
        )
        expect(rows).toEqual([{ app: null }])
      } finally {
        await closePool(pool).catch(() => false)
      }
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })
})

describe("restoration fail-closed validation (Spec 004, 8.1, T31/T41)", () => {
  const database = setupTestDatabase()

  it("distinguishes a missing batch from a valid empty batch and exceptions need total loss", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    rmSync(world.erasures, { recursive: true, force: true })
    const missingSource: RestorationSource = {
      kind: "total-loss",
      lossAt: new Date("2026-12-24T10:10:00.000Z"),
    }
    await expect(
      validateRestorationBundle(buildBundle(world, database, backup, { source: missingSource }))
    ).rejects.toThrow(/erasure batch is missing/)
    const audit: TotalLossAuditRecord[] = []
    const exceptionSource: RestorationSource = {
      ...missingSource,
      confirmation: totalLossConfirmation(audit),
    }
    const accepted = await validateRestorationBundle(
      buildBundle(world, database, backup, { source: exceptionSource })
    )
    expect(accepted.coverage.totalLossException).toBe(true)
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      kind: "total-loss",
      owner: "Synthetic Owner",
      uncoveredFrom: backup.manifest.snapshotAt,
      uncoveredTo: "2026-12-24T10:10:00.000Z",
    })
    expect(audit[0]!.exception).toContain("erasure batch is missing")

    // A valid empty batch (entries: [], sequence 0) is distinct from an absent one.
    const adminUrl = inject("adminDatabaseUrl")
    const emptyName = uniqueTestDatabaseName("portfolio_test_empty_restore")
    const emptyUrl = await createEmptyDatabase(adminUrl, emptyName)
    try {
      await runMigrations(emptyUrl)
      const emptyWorld = await createWorld()
      const emptyBackup = await takeBackup(emptyWorld, emptyUrl)
      expect(emptyBackup.manifest.erasureSequence).toBe("0")
      const emptyAudit: TotalLossAuditRecord[] = []
      const emptySource: RestorationSource = {
        kind: "total-loss",
        lossAt: new Date("2026-12-24T10:10:00.000Z"),
      }
      const emptyValid = await validateRestorationBundle(
        buildBundle(
          emptyWorld,
          {
            backupUrl: emptyUrl,
          },
          emptyBackup,
          { source: emptySource }
        )
      )
      expect(emptyValid.coverage.latestSequence).toBe("0")
      expect(emptyValid.coverage.totalLossException).toBe(false)
      for (const key of await emptyWorld.destination.list!()) {
        rmSync(join(emptyWorld.erasures, key), { recursive: true, force: true })
      }
      await expect(
        validateRestorationBundle(
          buildBundle(emptyWorld, { backupUrl: emptyUrl }, emptyBackup, {
            source: emptySource,
          })
        )
      ).rejects.toThrow(/erasure batch is missing/)
      const emptyWithConfirmation = await validateRestorationBundle(
        buildBundle(emptyWorld, { backupUrl: emptyUrl }, emptyBackup, {
          source: {
            ...emptySource,
            confirmation: totalLossConfirmation(emptyAudit),
          },
        })
      )
      expect(emptyWithConfirmation.coverage.totalLossException).toBe(true)
      expect(emptyAudit).toHaveLength(1)
    } finally {
      await dropDatabase(adminUrl, emptyName)
    }
  })

  it("fails closed on older sequence, coverage before snapshot, gap above limit and old hold", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    const target = await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const manifestSequence = BigInt(backup.manifest.erasureSequence)
    const entry = (
      sequence: string,
      state: "pending" | "done" | "denied" = "pending",
      stateVersion: 1 | 2 = 1,
      reason: "denied" | "failed" | null = null
    ): ErasureEntry => ({
      organizationId,
      operationId: target.operationId,
      messageId: target.messageId,
      occurredAt: "2026-12-24T10:00:00.000Z",
      state,
      stateVersion,
      reason,
      sequence,
    })
    const lossAt = new Date("2026-12-24T10:10:00.000Z")

    const olderDestination = createLocalErasureDestination(join(world.root, "older"))
    await writeCraftedBatch(world, olderDestination, [entry("0")], "0", "2026-12-24T10:05:00.000Z")
    const olderBundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt },
      erasureSources: [{ kind: "erasures", destination: olderDestination }],
    })
    await expect(validateRestorationBundle(olderBundle)).rejects.toThrow(/older than the backup/)
    const olderAudit: TotalLossAuditRecord[] = []
    const olderAccepted = await validateRestorationBundle({
      ...olderBundle,
      source: { kind: "total-loss", lossAt, confirmation: totalLossConfirmation(olderAudit) },
    })
    expect(olderAccepted.coverage.totalLossException).toBe(true)
    expect(olderAudit[0]!.exception).toContain("older than the backup")

    const beforeDestination = createLocalErasureDestination(join(world.root, "before-snapshot"))
    const beforeSequence = manifestSequence.toString()
    await writeCraftedBatch(
      world,
      beforeDestination,
      [entry(beforeSequence)],
      beforeSequence,
      "2026-12-24T09:00:00.000Z"
    )
    const beforeBundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt },
      erasureSources: [{ kind: "erasures", destination: beforeDestination }],
    })
    await expect(validateRestorationBundle(beforeBundle)).rejects.toThrow(
      /coverage precedes the backup snapshot/
    )
    const beforeAudit: TotalLossAuditRecord[] = []
    const beforeAccepted = await validateRestorationBundle({
      ...beforeBundle,
      source: { kind: "total-loss", lossAt, confirmation: totalLossConfirmation(beforeAudit) },
    })
    expect(beforeAccepted.coverage.totalLossException).toBe(true)
    expect(beforeAudit[0]!.exception).toContain("coverage precedes the backup snapshot")

    const gapBundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T12:00:00.000Z") },
      maxCoverageGapMs: 60 * 60 * 1000,
    })
    await expect(validateRestorationBundle(gapBundle)).rejects.toThrow(/gap exceeds/)
    const gapAudit: TotalLossAuditRecord[] = []
    const gapAccepted = await validateRestorationBundle({
      ...gapBundle,
      source: {
        kind: "total-loss",
        lossAt: new Date("2026-12-24T12:00:00.000Z"),
        confirmation: totalLossConfirmation(gapAudit),
      },
    })
    expect(gapAccepted.coverage.totalLossException).toBe(true)
    expect(gapAudit[0]).toMatchObject({
      uncoveredFrom: backup.manifest.snapshotAt,
      uncoveredTo: "2026-12-24T12:00:00.000Z",
    })

    const holdDestination = createLocalErasureDestination(join(world.root, "hold-old"))
    await writeCraftedBatch(
      world,
      holdDestination,
      [entry(beforeSequence)],
      beforeSequence,
      "2026-12-24T08:00:00.000Z"
    )
    const holdBundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt },
      erasureSources: [{ kind: "hold", destination: holdDestination }],
    })
    await expect(validateRestorationBundle(holdBundle)).rejects.toThrow(
      /coverage precedes the backup snapshot/
    )
    const holdAudit: TotalLossAuditRecord[] = []
    const holdAccepted = await validateRestorationBundle({
      ...holdBundle,
      source: { kind: "total-loss", lossAt, confirmation: totalLossConfirmation(holdAudit) },
    })
    expect(holdAccepted.coverage.totalLossException).toBe(true)
  })

  it("rejects a total-loss confirmation whose instant is in the future", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const audit: TotalLossAuditRecord[] = []
    const gapBundle = buildBundle(world, database, backup, {
      maxCoverageGapMs: 60 * 60 * 1000,
      source: {
        kind: "total-loss",
        lossAt: new Date("2026-12-24T12:00:00.000Z"),
        confirmation: {
          ...totalLossConfirmation(audit),
          confirmedAt: "2026-12-24T11:00:00.000Z",
        },
      },
    })
    await expect(validateRestorationBundle(gapBundle)).rejects.toThrow(/future/)
    expect(audit).toEqual([])
  })

  it("refuses a final export whose coverage precedes the write stop", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const stoppedAt = new Date("2026-12-24T10:10:00.000Z")
    const earlySource: RestorationSource = {
      kind: "available",
      stoppedAt,
      destination: world.destination,
      exportFinal: async () => {
        world.clock.set("2026-12-24T10:05:00.000Z")
        return exportErasureBatch({
          connectionString: database.backupUrl,
          clock: world.clock,
          ageRecipient: world.age.recipient,
          signingPrivateKey: world.signing.privateKey,
          keyRef: "host-ed25519:test-1",
          snapshotAt: new Date(backup.manifest.snapshotAt),
        })
      },
    }
    await expect(
      validateRestorationBundle(buildBundle(world, database, backup, { source: earlySource }))
    ).rejects.toThrow(/final erasure export coverage precedes the write stop/)
  })

  it("refuses a final export whose sequence regressed behind the manifest or largest batch", async () => {
    const world = await createWorld("2026-12-24T09:00:00.000Z")
    const organizationId = await database.createOrganization()
    const target = await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const stoppedAt = new Date("2026-12-24T10:00:00.000Z")
    const baseBundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
    })
    const sourceBelowManifest: RestorationSource = {
      kind: "available",
      stoppedAt,
      destination: world.destination,
      exportFinal: async () => makeCraftedBatch(world, [], "0", "2026-12-24T10:05:00.000Z"),
    }
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_regressed_export")
    const targetUrl = await createEmptyDatabase(adminUrl, name)
    try {
      await expect(
        restoreIsolatedDatabase({
          bundle: {
            ...baseBundle,
            source: sourceBelowManifest,
            erasureSources: [{ kind: "erasures", destination: world.destination }],
          },
          incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
          target: {
            connectionString: targetUrl,
            expectedMigrationsHash: await latestMigrationsHash(database.pool),
            migrate: (connection) => runMigrations(connection),
            pgRestoreBinary: world.tools.pgRestore,
            tempRoot: join(world.root, "tmp-regressed-export"),
            bootstrapOwner: async () => undefined,
          },
        })
      ).rejects.toThrow(/final erasure export sequence regressed/)
      const check = new pg.Pool({ connectionString: targetUrl, max: 1 })
      listenPoolErrors(check, () => undefined)
      try {
        const { rows } = await check.query<{ app: string | null }>(
          "select to_regnamespace('app')::text as app"
        )
        expect(rows).toEqual([{ app: null }])
      } finally {
        await closePool(check).catch(() => false)
      }

      const higherBatchDestination = createLocalErasureDestination(join(world.root, "higher-batch"))
      await writeCraftedBatch(
        world,
        higherBatchDestination,
        [
          {
            organizationId,
            operationId: target.operationId,
            messageId: target.messageId,
            occurredAt: "2026-12-24T09:50:00.000Z",
            state: "done",
            stateVersion: 2,
            reason: null,
            sequence: "5",
          },
        ],
        "5",
        "2026-12-24T09:50:00.000Z"
      )
      const sourceRegressedBehindBatch: RestorationSource = {
        kind: "available",
        stoppedAt,
        destination: world.destination,
        exportFinal: async () =>
          makeCraftedBatch(
            world,
            [
              {
                organizationId,
                operationId: target.operationId,
                messageId: target.messageId,
                occurredAt: "2026-12-24T10:00:00.000Z",
                state: "done",
                stateVersion: 2,
                reason: null,
                sequence: "3",
              },
            ],
            "3",
            "2026-12-24T10:05:00.000Z"
          ),
      }
      await expect(
        validateRestorationBundle(
          buildBundle(world, database, backup, {
            source: sourceRegressedBehindBatch,
            erasureSources: [{ kind: "erasures", destination: higherBatchDestination }],
          })
        )
      ).rejects.toThrow(/final erasure export sequence regressed/)

      const normalSource: RestorationSource = {
        kind: "available",
        stoppedAt,
        destination: world.destination,
        exportFinal: async () => {
          world.clock.set("2026-12-24T10:05:00.000Z")
          return exportErasureBatch({
            connectionString: database.backupUrl,
            clock: world.clock,
            ageRecipient: world.age.recipient,
            signingPrivateKey: world.signing.privateKey,
            keyRef: "host-ed25519:test-1",
            snapshotAt: new Date(backup.manifest.snapshotAt),
          })
        },
      }
      const validated = await validateRestorationBundle(
        buildBundle(world, database, backup, {
          source: normalSource,
          erasureSources: [{ kind: "erasures", destination: world.destination }],
        })
      )
      expect(validated.finalBatch?.source).toBe("final")
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })

  it("offers audited recomposition from the union of valid batches when the final export regressed", async () => {
    const world = await createWorld("2026-12-24T09:00:00.000Z")
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const opA = randomUUID()
    const opB = randomUUID()
    const entryA: ErasureEntry = {
      organizationId,
      operationId: opA,
      messageId: randomUUID(),
      occurredAt: "2026-12-24T09:50:00.000Z",
      state: "done",
      stateVersion: 2,
      reason: null,
      sequence: "5",
    }
    const entryB: ErasureEntry = {
      organizationId,
      operationId: opB,
      messageId: randomUUID(),
      occurredAt: "2026-12-24T09:55:00.000Z",
      state: "pending",
      stateVersion: 1,
      reason: null,
      sequence: "6",
    }
    const unionDestination = createLocalErasureDestination(join(world.root, "union-batches"))
    await writeCraftedBatch(world, unionDestination, [entryA], "5", "2026-12-24T09:50:00.000Z")
    await writeCraftedBatch(world, unionDestination, [entryB], "6", "2026-12-24T09:55:00.000Z")
    let recompositionInput: unknown
    const audit: unknown[] = []
    const regressedEntry: ErasureEntry = {
      organizationId,
      operationId: randomUUID(),
      messageId: randomUUID(),
      occurredAt: "2026-12-24T10:04:00.000Z",
      state: "pending",
      stateVersion: 1,
      reason: null,
      sequence: "3",
    }
    const source: RestorationSource = {
      kind: "available",
      stoppedAt: new Date("2026-12-24T10:10:00.000Z"),
      destination: world.destination,
      exportFinal: async () =>
        makeCraftedBatch(world, [regressedEntry], "3", "2026-12-24T10:11:00.000Z"),
      recomposeFinal: async (input) => {
        recompositionInput = input
        return makeCraftedBatch(world, input.entries, input.sequence, input.coverageAt)
      },
      auditRecomposition: async (record) => {
        audit.push(record)
      },
    }
    const bundle = buildBundle(world, database, backup, {
      source,
      erasureSources: [{ kind: "erasures", destination: unionDestination }],
    })
    const validated = await validateRestorationBundle(bundle)
    const finalBatch = validated.finalBatch
    expect(finalBatch).not.toBeNull()
    expect(finalBatch!.source).toBe("final")
    expect(finalBatch!.envelope.sequence).toBe("6")
    expect(finalBatch!.entries.map((entry) => entry.operationId).sort()).toEqual(
      [opA, opB, regressedEntry.operationId].sort()
    )
    expect(recompositionInput).toMatchObject({
      sequence: "6",
      exportedSequence: "3",
      minimumSequence: "6",
      coverageAt: "2026-12-24T10:11:00.000Z",
    })
    expect(audit).toEqual([
      expect.objectContaining({
        kind: "final-export-recomposition",
        minimumSequence: "6",
        exportedSequence: "3",
        recomposedSequence: "6",
        entries: 3,
      }),
    ])
    const omittedSource: RestorationSource = {
      ...source,
      recomposeFinal: async (input) =>
        makeCraftedBatch(world, [entryB, regressedEntry], input.sequence, input.coverageAt),
    }
    await expect(
      validateRestorationBundle({
        ...bundle,
        source: omittedSource,
      })
    ).rejects.toThrow(/does not match the valid batch union/)
    const changedSequenceSource: RestorationSource = {
      ...source,
      recomposeFinal: async (input) =>
        makeCraftedBatch(
          world,
          [{ ...entryA, sequence: "4" }, entryB, regressedEntry],
          input.sequence,
          input.coverageAt
        ),
    }
    await expect(
      validateRestorationBundle({
        ...bundle,
        source: changedSequenceSource,
      })
    ).rejects.toThrow(/does not match the valid batch union/)
    // The audited path requires the audit callback; removing it still fails closed.
    await expect(
      validateRestorationBundle({
        ...bundle,
        source: { ...source, auditRecomposition: undefined },
      })
    ).rejects.toThrow(/final erasure export sequence regressed/)
  })

  it("keeps an erasure present only in the regressed final export after audited recomposition restore", async () => {
    const world = await createWorld("2026-12-24T09:00:00.000Z")
    const organizationId = await database.createOrganization()
    const targetA = await insertMessageAndOperation(database.pool, organizationId)
    const targetB = await insertMessageAndOperation(database.pool, organizationId)
    const targetC = { messageId: randomUUID(), operationId: randomUUID() }
    await database.pool.query(
      `insert into app.contact_message
         (organization_id, id, locale, name, email, message, received_at)
       values ($1, $2, 'en', 'Synthetic Person', 'person@example.com', 'Synthetic message',
               '2026-12-24T09:00:00Z')`,
      [organizationId, targetC.messageId]
    )
    const backup = await takeBackup(world, database.backupUrl)
    const baseSequence = BigInt(backup.manifest.erasureSequence)
    const seqA = (baseSequence + 1n).toString()
    const seqB = (baseSequence + 2n).toString()
    const seqC = baseSequence.toString()
    const unionDestination = createLocalErasureDestination(join(world.root, "union-restore"))
    await writeCraftedBatch(
      world,
      unionDestination,
      [
        {
          organizationId,
          operationId: targetA.operationId,
          messageId: targetA.messageId,
          occurredAt: "2026-12-24T09:50:00.000Z",
          state: "done",
          stateVersion: 2,
          reason: null,
          sequence: seqA,
        },
      ],
      seqA,
      "2026-12-24T09:50:00.000Z"
    )
    await writeCraftedBatch(
      world,
      unionDestination,
      [
        {
          organizationId,
          operationId: targetB.operationId,
          messageId: targetB.messageId,
          occurredAt: "2026-12-24T09:55:00.000Z",
          state: "done",
          stateVersion: 2,
          reason: null,
          sequence: seqB,
        },
      ],
      seqB,
      "2026-12-24T09:55:00.000Z"
    )
    const audit: unknown[] = []
    const source: RestorationSource = {
      kind: "available",
      stoppedAt: new Date("2026-12-24T10:10:00.000Z"),
      destination: world.destination,
      exportFinal: async () =>
        makeCraftedBatch(
          world,
          [
            {
              organizationId,
              operationId: targetC.operationId,
              messageId: targetC.messageId,
              occurredAt: "2026-12-24T10:04:00.000Z",
              state: "done",
              stateVersion: 2,
              reason: null,
              sequence: seqC,
            },
          ],
          seqC,
          "2026-12-24T10:11:00.000Z"
        ),
      recomposeFinal: async (input) =>
        makeCraftedBatch(world, input.entries, input.sequence, input.coverageAt),
      auditRecomposition: async (record) => {
        audit.push(record)
      },
    }
    const restored = await restoreIntoNewDatabase(
      world,
      database,
      buildBundle(world, database, backup, {
        source,
        erasureSources: [{ kind: "erasures", destination: unionDestination }],
      }),
      { bootstrap: false }
    )
    try {
      expect(audit).toHaveLength(1)
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows } = await pool.query(
          `select
             (select name is null and email is null and message is null
                from app.contact_message where organization_id = $1 and id = $2) as cleared,
             (select erased_at is not null from app.contact_message
                where organization_id = $1 and id = $2) as erased,
             (select state from app.erasure_registry
                where organization_id = $1 and operation_id = $3) as registered`,
          [organizationId, targetC.messageId, targetC.operationId]
        )
        expect(rows).toEqual([{ cleared: true, erased: true, registered: "done" }])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }
  })

  it("restores with a ciphertext-only residue in erasures/ and still refuses an envelope without ciphertext", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const [batchKey] = await world.destination.list!()
    const copyInto = (name: string, file: string): void => {
      mkdirSync(join(world.erasures, name), { mode: 0o700 })
      copyFileSync(join(world.erasures, batchKey!, file), join(world.erasures, name, file))
    }
    // An interrupted upload to R2 leaves this residue, copied to the disk with the rest.
    copyInto("20261224T095000000Z-residue", "ciphertext.age")
    const alerts: RestorationAlert[] = []
    const bundle = () => ({
      ...buildBundle(world, database, backup, { finalAt: "2026-12-24T10:11:00.000Z" }),
      alert: (alert: RestorationAlert) => alerts.push(alert),
    })
    const restored = await restoreIntoNewDatabase(world, database, bundle(), { bootstrap: false })
    await dropDatabase(restored.adminUrl, restored.name)
    expect(alerts).toEqual([
      {
        code: "erasure-batch-incomplete",
        source: "erasures",
        key: "20261224T095000000Z-residue",
      },
    ])
    alerts.length = 0
    rmSync(join(world.erasures, "20261224T095000000Z-residue"), { recursive: true })

    copyInto("20261224T095500000Z-envelope", "envelope.json")
    await expect(validateRestorationBundle(bundle())).rejects.toThrow()
    expect(alerts).toEqual([
      {
        code: "erasure-batch-rejected",
        source: "erasures",
        key: "20261224T095500000Z-envelope",
      },
    ])
  })

  it("refuses a ciphertext-only batch newer than the last valid one and names it", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    world.clock.set("2026-12-24T10:05:00.000Z")
    const valid = await world.destination.write(
      await exportErasureBatch({
        connectionString: database.backupUrl,
        clock: world.clock,
        ageRecipient: world.age.recipient,
        signingPrivateKey: world.signing.privateKey,
        keyRef: "host-ed25519:test-1",
      })
    )
    const residue = (name: string): void => {
      mkdirSync(join(world.erasures, name), { mode: 0o700 })
      copyFileSync(
        join(world.erasures, valid.key, "ciphertext.age"),
        join(world.erasures, name, "ciphertext.age")
      )
    }
    const alerts: RestorationAlert[] = []
    const lossAt = new Date("2026-12-24T10:10:00.000Z")
    const validate = (source: RestorationSource) => {
      alerts.length = 0
      return validateRestorationBundle({
        ...buildBundle(world, database, backup, { source }),
        alert: (alert) => alerts.push(alert),
      })
    }
    const incomplete = (key: string) => ({
      code: "erasure-batch-incomplete",
      source: "erasures",
      key,
    })

    residue("20261224T100459999Z-older")
    const accepted = await validate({ kind: "total-loss", lossAt })
    expect(accepted.coverage.totalLossException).toBe(false)
    expect(alerts).toEqual([incomplete("20261224T100459999Z-older")])

    for (const newer of ["20261224T100500000Z-same", "20261224T100700000Z-newer", "unknown-age"]) {
      residue(newer)
      await expect(validate({ kind: "total-loss", lossAt }), newer).rejects.toThrow(
        `newer than the last valid one: ${newer}`
      )
      expect(alerts).toContainEqual(incomplete(newer))
      rmSync(join(world.erasures, newer), { recursive: true })
    }

    // Only the audited total-loss exception of the owner accepts the interval it leaves uncovered.
    residue("20261224T100700000Z-newer")
    const audit: TotalLossAuditRecord[] = []
    const excepted = await validate({
      kind: "total-loss",
      lossAt,
      confirmation: totalLossConfirmation(audit),
    })
    expect(excepted.coverage.totalLossException).toBe(true)
    expect(audit[0]!.exception).toContain("20261224T100700000Z-newer")
    expect(audit[0]!.uncoveredFrom).toBe("2026-12-24T10:05:00.000Z")
  })

  it("covers a batch set aside only by its signed sequence, the final export or the owner after a total loss", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    world.clock.set("2026-12-24T10:05:00.000Z")
    const valid = await world.destination.write(
      await exportErasureBatch({
        connectionString: database.backupUrl,
        clock: world.clock,
        ageRecipient: world.age.recipient,
        signingPrivateKey: world.signing.privateKey,
        keyRef: "host-ed25519:test-1",
      })
    )
    const { signature, ...known } = JSON.parse(
      readFileSync(join(world.erasures, valid.key, "envelope.json"), "utf8")
    ) as { signature: string; sequence: string }
    // Its name is older than the valid batch, and only its envelope says what it knew.
    const key = "20260101T000000000Z-damaged"
    const directory = join(world.root, "rejected", "erasures", key)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(join(directory, "ciphertext.age"), "partial")
    const claims = { ...known, coverageAt: "2026-01-01T00:00:00.000Z" }
    const signed = (sequence: string): string =>
      JSON.stringify(signJson({ ...claims, sequence }, world.signing.privateKey))
    const above = String(BigInt(known.sequence) + 1n)
    const validate = (envelope: string | null, source?: RestorationSource) => {
      rmSync(join(directory, "envelope.json"), { force: true })
      if (envelope !== null) writeFileSync(join(directory, "envelope.json"), envelope)
      const bundle = buildBundle(world, database, backup, {
        ...(source ? { source } : { finalAt: "2026-12-24T10:11:00.000Z" }),
      })
      return validateRestorationBundle({
        ...bundle,
        rejectedBatches: listRejectedBatches(world.root, bundle.signingPublicKeys),
      })
    }
    const loss = { kind: "total-loss" as const, lossAt: new Date("2026-12-24T10:10:00.000Z") }
    const refusal = `covers one that was set aside: erasures/${key}`
    const unproven = [null, "", "{", JSON.stringify({ ...claims, signature })]

    expect((await validate(signed(known.sequence), loss)).coverage.totalLossException).toBe(false)
    for (const envelope of [...unproven, signed(above)]) {
      await expect(validate(envelope, loss), String(envelope)).rejects.toThrow(refusal)
      const audit: TotalLossAuditRecord[] = []
      const accepted = await validate(envelope, {
        ...loss,
        confirmation: totalLossConfirmation(audit),
      })
      expect(accepted.coverage.totalLossException).toBe(true)
      expect(audit[0]!.exception).toContain(refusal)
    }
    // The original database answers for what nobody can read, but not for a sequence that it lost.
    for (const envelope of unproven) {
      expect((await validate(envelope)).coverage.totalLossException).toBe(false)
    }
    await expect(validate(signed(above))).rejects.toThrow(refusal)
  })

  it("refuses the same key with two envelopes in two sources, and accepts the same batch twice", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const [key] = await world.destination.list!()
    const local = createLocalErasureDestination(join(world.root, "local"))
    const other = await writeCraftedBatch(world, local, [], "0", "2026-12-24T10:05:00.000Z")
    const target = join(world.root, "local", key!)
    const alerts: RestorationAlert[] = []
    const validate = () =>
      validateRestorationBundle({
        ...buildBundle(world, database, backup, {
          source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
          erasureSources: [
            { kind: "erasures", destination: world.destination },
            { kind: "local", destination: local },
          ],
        }),
        alert: (alert) => alerts.push(alert),
      })
    renameSync(join(world.root, "local", other.key), target)
    await expect(validate()).rejects.toThrow(`erasure batch ${key} has two signed versions`)
    expect(alerts).toContainEqual({ code: "erasure-batch-rejected", source: "local", key })
    for (const file of ["envelope.json", "ciphertext.age"]) {
      copyFileSync(join(world.erasures, key!, file), join(target, file))
    }
    expect((await validate()).batches.map(({ source }) => source)).toEqual(["erasures", "local"])
  })

  it("alerts and blocks the whole union when one batch is rejected despite another valid batch", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const invalid = await writeCraftedBatch(
      world,
      world.destination,
      [],
      "0",
      "2026-12-24T10:05:00.000Z",
      "host-ed25519:unknown"
    )
    const alerts: RestorationAlert[] = []
    const bundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
    })
    bundle.alert = (alert) => alerts.push(alert)
    await expect(validateRestorationBundle(bundle)).rejects.toThrow(/is invalid/)
    expect(alerts).toEqual([
      { code: "erasure-batch-rejected", source: "erasures", key: invalid.key },
    ])
    expect(await world.destination.list!()).toContain(invalid.key)
  })

  it("requires revocation evidence or an explicit no-incident declaration for a total-loss restore", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const bundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
    })
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_incident_required")
    const targetUrl = await createEmptyDatabase(adminUrl, name)
    const target = {
      connectionString: targetUrl,
      expectedMigrationsHash: await latestMigrationsHash(database.pool),
      migrate: (connection: string) => runMigrations(connection),
      pgRestoreBinary: world.tools.pgRestore,
      tempRoot: join(world.root, "tmp-incident-required"),
      bootstrapOwner: async () => undefined,
    }
    try {
      await expect(restoreIsolatedDatabase({ bundle, target })).rejects.toThrow(
        /no-incident declaration|revocation evidence/
      )
      const check = new pg.Pool({ connectionString: targetUrl, max: 1 })
      listenPoolErrors(check, () => undefined)
      try {
        const { rows } = await check.query<{ app: string | null }>(
          "select to_regnamespace('app')::text as app"
        )
        expect(rows).toEqual([{ app: null }])
      } finally {
        await closePool(check).catch(() => false)
      }
      const restored = await restoreIsolatedDatabase({
        bundle,
        incident: { confirmed: false, noIncident: true },
        target,
      })
      expect(restored.bootstrapRan).toBe(true)
      expect(restored.manifestId).toBe(backup.manifest.id)
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })

  it("refuses a divergent migrations hash after restoring migrations", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_hash")
    const targetUrl = await createEmptyDatabase(adminUrl, name)
    try {
      await expect(
        restoreIsolatedDatabase({
          bundle: buildBundle(world, database, backup, {
            source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
          }),
          incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
          target: {
            connectionString: targetUrl,
            expectedMigrationsHash: "0".repeat(32),
            migrate: (connection) => runMigrations(connection),
            pgRestoreBinary: world.tools.pgRestore,
            tempRoot: join(world.root, "tmp-hash"),
            bootstrapOwner: async () => undefined,
          },
        })
      ).rejects.toThrow(/migrations did not reach the expected hash/)
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })

  it("refuses a restored rate-limit table that is not UNLOGGED", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    await database.pool.query("alter table app.contact_rate_limit set logged")
    let backup
    try {
      backup = await takeBackup(world, database.backupUrl)
    } finally {
      await database.pool.query("alter table app.contact_rate_limit set unlogged")
    }
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_logged_rate_limit")
    const targetUrl = await createEmptyDatabase(adminUrl, name)
    try {
      await expect(
        restoreIsolatedDatabase({
          bundle: buildBundle(world, database, backup, {
            source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
          }),
          incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
          target: {
            connectionString: targetUrl,
            expectedMigrationsHash: await latestMigrationsHash(database.pool),
            migrate: (connection) => runMigrations(connection),
            pgRestoreBinary: world.tools.pgRestore,
            tempRoot: join(world.root, "tmp-logged-rate-limit"),
            bootstrapOwner: async () => undefined,
          },
        })
      ).rejects.toThrow(/rate-limit table must be unlogged and empty/)
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })

  it("refuses wrong erasure function owner or ACL after migrations", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const adminUrl = inject("adminDatabaseUrl")
    const bundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
    })
    const attempt = async (
      label: string,
      tamper: (adminTargetUrl: string) => Promise<void>,
      pattern: RegExp
    ) => {
      const name = uniqueTestDatabaseName(`portfolio_test_${label}`)
      const targetUrl = await createEmptyDatabase(adminUrl, name)
      const adminTargetUrl = (() => {
        const url = new URL(adminUrl)
        url.pathname = `/${name}`
        return url.toString()
      })()
      try {
        await expect(
          restoreIsolatedDatabase({
            bundle,
            incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
            target: {
              connectionString: targetUrl,
              expectedMigrationsHash: await latestMigrationsHash(database.pool),
              migrate: async (connection) => {
                await runMigrations(connection)
                await tamper(adminTargetUrl)
              },
              pgRestoreBinary: world.tools.pgRestore,
              tempRoot: join(world.root, `tmp-${label}`),
              bootstrapOwner: async () => undefined,
            },
          }),
          label
        ).rejects.toThrow(pattern)
      } finally {
        await dropDatabase(adminUrl, name)
      }
    }
    const adminQuery = async (adminTargetUrl: string, statement: string) => {
      const client = new pg.Client({ connectionString: adminTargetUrl })
      client.on("error", () => undefined)
      await client.connect()
      try {
        await client.query(statement)
      } finally {
        await client.end().catch(() => undefined)
      }
    }
    await attempt(
      "wrong_owner",
      (adminTargetUrl) =>
        adminQuery(
          adminTargetUrl,
          "alter function app.register_erasure() owner to portfolio_migration"
        ),
      /restored erasure functions have the wrong owner/
    )
    await attempt(
      "wrong_acl",
      (adminTargetUrl) =>
        adminQuery(
          adminTargetUrl,
          "revoke execute on function app.erasure_registry_state(uuid, uuid) from portfolio_worker"
        ),
      /restored erasure function privileges are invalid/
    )
  })

  it("refuses a restored migrations hash that differs from the backup baseline", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const tamperedDirectory = join(world.root, "tampered-baseline-hash")
    copyBackupSet(backup.backupDirectory, tamperedDirectory)
    const manifestRaw = JSON.parse(
      readFileSync(join(tamperedDirectory, "backup-manifest.json"), "utf8")
    ) as Record<string, unknown>
    const baselinePath = join(tamperedDirectory, "baseline.json.age")
    const { decryptAge } = await import("./crypto.ts")
    const clearBaseline = JSON.parse(
      new TextDecoder().decode(
        await decryptAge(new Uint8Array(readFileSync(baselinePath)), world.age.identity)
      )
    ) as { migrationsHash: string }
    clearBaseline.migrationsHash =
      clearBaseline.migrationsHash === "0".repeat(32) ? "1".repeat(32) : "0".repeat(32)
    const baselineCiphertext = await encryptAge(
      new TextEncoder().encode(JSON.stringify(clearBaseline)),
      world.age.recipient
    )
    writeFileSync(baselinePath, baselineCiphertext, { mode: 0o600 })
    const unsigned = { ...manifestRaw }
    delete unsigned.signature
    const files = unsigned.files as { baseline: { sha256: string; size: string } }
    files.baseline.sha256 = sha256(baselineCiphertext)
    files.baseline.size = String(baselineCiphertext.byteLength)
    writeFileSync(
      join(tamperedDirectory, "backup-manifest.json"),
      JSON.stringify(signJson(unsigned, world.signing.privateKey)),
      { mode: 0o600 }
    )
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_baseline_hash")
    const targetUrl = await createEmptyDatabase(adminUrl, name)
    try {
      await expect(
        restoreIsolatedDatabase({
          bundle: buildBundle(
            world,
            database,
            { ...backup, backupDirectory: tamperedDirectory },
            {
              source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
            }
          ),
          incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
          target: {
            connectionString: targetUrl,
            expectedMigrationsHash: await latestMigrationsHash(database.pool),
            migrate: (connection) => runMigrations(connection),
            pgRestoreBinary: world.tools.pgRestore,
            tempRoot: join(world.root, "tmp-baseline-hash"),
            bootstrapOwner: async () => undefined,
          },
        })
      ).rejects.toThrow(/restored migration hash differs from the backup baseline/)
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })

  it("refuses invalid authorization and incident evidence without touching the target", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const baseBundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
    })
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_auth")
    const targetUrl = await createEmptyDatabase(adminUrl, name)
    const validIncident = { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" }
    const authorization = baseBundle.authorization
    const cases = [
      {
        label: "missing confirmation",
        bundle: {
          ...baseBundle,
          authorization: { ...authorization, ownerConfirmation: undefined as never },
        },
        incident: validIncident,
        pattern: /explicit owner confirmation/,
      },
      {
        label: "confirmation for another backup",
        bundle: {
          ...baseBundle,
          authorization: {
            ...authorization,
            ownerConfirmation: {
              ...authorization.ownerConfirmation,
              backupId: "another-backup",
            },
          },
        },
        incident: validIncident,
        pattern: /does not name the backup/,
      },
      {
        label: "confirmation in the future",
        bundle: {
          ...baseBundle,
          authorization: {
            ...authorization,
            ownerConfirmation: {
              ...authorization.ownerConfirmation,
              confirmedAt: "2026-12-24T10:05:00.000Z",
            },
          },
        },
        incident: validIncident,
        pattern: /future/,
      },
      {
        label: "expired authorization window",
        bundle: {
          ...baseBundle,
          authorization: {
            ...authorization,
            window: {
              from: "2026-12-24T08:00:00.000Z",
              to: "2026-12-24T09:00:00.000Z",
            },
          },
        },
        incident: validIncident,
        pattern: /authorized window/,
      },
      {
        label: "incident without evidence",
        bundle: baseBundle,
        incident: { confirmed: true, evidence: "   " },
        pattern: /revocation evidence/,
      },
      {
        label: "unconfirmed incident",
        bundle: baseBundle,
        incident: { confirmed: false, evidence: "" },
        pattern: /revocation evidence/,
      },
    ]
    try {
      for (const item of cases) {
        await expect(
          restoreIsolatedDatabase({
            bundle: item.bundle,
            incident: item.incident,
            target: {
              connectionString: targetUrl,
              expectedMigrationsHash: await latestMigrationsHash(database.pool),
              migrate: (connection) => runMigrations(connection),
              pgRestoreBinary: world.tools.pgRestore,
              tempRoot: join(world.root, "tmp-auth"),
              bootstrapOwner: async () => undefined,
            },
          }),
          item.label
        ).rejects.toThrow(item.pattern)
      }
      const pool = new pg.Pool({ connectionString: targetUrl, max: 1 })
      listenPoolErrors(pool, () => undefined)
      try {
        const { rows } = await pool.query<{ app: string | null }>(
          "select to_regnamespace('app')::text as app"
        )
        expect(rows).toEqual([{ app: null }])
      } finally {
        await closePool(pool).catch(() => false)
      }
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })

  it("fails closed on invalid batch signatures and on a failed final export even with confirmation", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const keys = (await world.destination.list!()).filter((key) => !key.startsWith("."))
    expect(keys.length).toBeGreaterThan(0)
    const envelopePath = join(world.erasures, keys[0]!, "envelope.json")
    const envelope = JSON.parse(readFileSync(envelopePath, "utf8")) as { signature: string }
    envelope.signature = `${envelope.signature.slice(0, -2)}AA`
    writeFileSync(envelopePath, JSON.stringify(envelope), { mode: 0o600 })
    chmodSync(envelopePath, 0o600)
    const invalidAudit: TotalLossAuditRecord[] = []
    await expect(
      validateRestorationBundle(
        buildBundle(world, database, backup, {
          source: {
            kind: "total-loss",
            lossAt: new Date("2026-12-24T10:10:00.000Z"),
            confirmation: totalLossConfirmation(invalidAudit),
          },
        })
      )
    ).rejects.toThrow(/is invalid/)
    expect(invalidAudit).toEqual([])

    const secondWorld = await createWorld()
    const secondOrg = await database.createOrganization()
    await insertMessageAndOperation(database.pool, secondOrg)
    const secondBackup = await takeBackup(secondWorld, database.backupUrl)
    const finalConfirmation = totalLossConfirmation([])
    const failingSource = {
      kind: "available" as const,
      stoppedAt: new Date("2026-12-24T10:10:00.000Z"),
      destination: secondWorld.destination,
      exportFinal: async () => {
        throw new Error("original database unavailable")
      },
      confirmation: finalConfirmation,
    } as unknown as RestorationSource
    const failingBundle = buildBundle(secondWorld, database, secondBackup, {
      source: failingSource,
    })
    await expect(validateRestorationBundle(failingBundle)).rejects.toThrow(
      /final erasure export from the original database failed/
    )
  })

  it("refuses tampered manifest, dump, baseline, wrong keys and non-empty restore targets", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    const target = await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const lossSource: RestorationSource = {
      kind: "total-loss",
      lossAt: new Date("2026-12-24T10:10:00.000Z"),
    }
    const baseBundle = buildBundle(world, database, backup, { source: lossSource })

    const tamperedManifest = join(world.root, "tampered-manifest")
    copyBackupSet(backup.backupDirectory, tamperedManifest)
    const manifestPath = join(tamperedManifest, "backup-manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
    manifest.configVersion = 9
    writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 })
    await expect(
      validateRestorationBundle({ ...baseBundle, backupDirectory: tamperedManifest })
    ).rejects.toThrow(/signature/)

    const tamperedDump = join(world.root, "tampered-dump")
    copyBackupSet(backup.backupDirectory, tamperedDump)
    const dumpPath = join(tamperedDump, "database.dump.age")
    writeFileSync(dumpPath, readFileSync(dumpPath), { mode: 0o600 })
    writeFileSync(dumpPath, Buffer.concat([readFileSync(dumpPath), Buffer.from("x")]), {
      mode: 0o600,
    })
    await expect(
      validateRestorationBundle({ ...baseBundle, backupDirectory: tamperedDump })
    ).rejects.toThrow(/backup file (size|hash) mismatch/)

    const truncatedDump = join(world.root, "truncated-dump")
    copyBackupSet(backup.backupDirectory, truncatedDump)
    const truncatedPath = join(truncatedDump, "database.dump.age")
    writeFileSync(truncatedPath, readFileSync(truncatedPath).subarray(0, 10), { mode: 0o600 })
    await expect(
      validateRestorationBundle({ ...baseBundle, backupDirectory: truncatedDump })
    ).rejects.toThrow(/backup file (size|hash) mismatch/)

    await expect(
      validateRestorationBundle({
        ...baseBundle,
        signingPublicKeys: { "host-ed25519:test-1": generateEd25519KeyPair().publicKey },
      })
    ).rejects.toThrow(/signature|unknown/)

    await expect(
      validateRestorationBundle({
        ...baseBundle,
        ageIdentity: (await generateAgeIdentity()).identity,
      })
    ).rejects.toThrow(/baseline/)

    // A correctly signed manifest with a baseline whose counts do not match the dump fails after
    // restoring the dump but before any fusion, sanitization or bootstrap.
    const tamperedBaseline = join(world.root, "tampered-baseline")
    copyBackupSet(backup.backupDirectory, tamperedBaseline)
    const baselineEnvelope = JSON.parse(
      readFileSync(join(tamperedBaseline, "backup-manifest.json"), "utf8")
    ) as Record<string, unknown>
    const baselinePath = join(tamperedBaseline, "baseline.json.age")
    const { decryptAge } = await import("./crypto.ts")
    const clearBaseline = JSON.parse(
      new TextDecoder().decode(
        await decryptAge(new Uint8Array(readFileSync(baselinePath)), world.age.identity)
      )
    ) as { counts: Record<string, string> }
    clearBaseline.counts["app.organization"] = "999"
    const baselineCiphertext = await encryptAge(
      new TextEncoder().encode(JSON.stringify(clearBaseline)),
      world.age.recipient
    )
    writeFileSync(baselinePath, baselineCiphertext, { mode: 0o600 })
    const unsigned = { ...baselineEnvelope }
    delete unsigned.signature
    const files = unsigned.files as { baseline: { sha256: string; size: string } }
    files.baseline.sha256 = sha256(baselineCiphertext)
    files.baseline.size = String(baselineCiphertext.byteLength)
    const signed = signJson(unsigned, world.signing.privateKey)
    writeFileSync(join(tamperedBaseline, "backup-manifest.json"), JSON.stringify(signed), {
      mode: 0o600,
    })

    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_restore_bad")
    const emptyUrl = await createEmptyDatabase(adminUrl, name)
    try {
      const expectedMigrationsHash = await latestMigrationsHash(database.pool)
      const bundleWithTamperedBaseline = {
        ...baseBundle,
        backupDirectory: tamperedBaseline,
      }
      await expect(
        restoreIsolatedDatabase({
          bundle: bundleWithTamperedBaseline,
          incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
          target: {
            connectionString: emptyUrl,
            expectedMigrationsHash,
            migrate: (connection) => runMigrations(connection),
            pgRestoreBinary: world.tools.pgRestore,
            tempRoot: join(world.root, "tmp-baseline"),
            bootstrapOwner: async () => undefined,
          },
        })
      ).rejects.toThrow(/baseline/)
    } finally {
      await dropDatabase(adminUrl, name)
    }

    const nonEmptyName = uniqueTestDatabaseName("portfolio_test_nonempty")
    const nonEmptyUrl = await createEmptyDatabase(adminUrl, nonEmptyName)
    const nonEmptyPool = new pg.Pool({ connectionString: nonEmptyUrl, max: 1 })
    listenPoolErrors(nonEmptyPool, () => undefined)
    try {
      await nonEmptyPool.query("create schema app; create table app.existing (id integer)")
      await expect(
        restoreIsolatedDatabase({
          bundle: baseBundle,
          incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
          target: {
            connectionString: nonEmptyUrl,
            expectedMigrationsHash: await latestMigrationsHash(database.pool),
            migrate: (connection) => runMigrations(connection),
            pgRestoreBinary: world.tools.pgRestore,
            tempRoot: join(world.root, "tmp-nonempty"),
            bootstrapOwner: async () => undefined,
          },
        })
      ).rejects.toThrow(/target database is not empty/)
      const { rows } = await nonEmptyPool.query<{ exists: boolean }>(
        "select to_regclass('app.existing') is not null as exists"
      )
      expect(rows).toEqual([{ exists: true }])
    } finally {
      await closePool(nonEmptyPool).catch(() => false)
      await dropDatabase(adminUrl, nonEmptyName)
    }
    expect(target.messageId).toBeTruthy()
  })
})

describe("effects of a restoration belong to its execution (Spec 004, 8.1/8.2, T31/T41)", () => {
  const database = setupTestDatabase()

  // An original database that is still there, and everything that somebody asks of it.
  const observed = async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId, { status: "succeeded" })
    const backup = await takeBackup(world, database.backupUrl)
    world.clock.set("2026-12-24T10:11:00.000Z")
    const batch = await exportErasureBatch({
      connectionString: database.backupUrl,
      clock: world.clock,
      ageRecipient: world.age.recipient,
      signingPrivateKey: world.signing.privateKey,
      keyRef: "host-ed25519:test-1",
    })
    const events: string[] = []
    const note = <T>(name: string, value: T): T => {
      events.push(name)
      return value
    }
    const source: Extract<RestorationSource, { kind: "available" }> = {
      kind: "available",
      stoppedAt: new Date("2026-12-24T10:10:00.000Z"),
      exportFinal: async () => note("export", batch),
      recomposeFinal: async () => note("recompose", batch),
      auditRecomposition: () => note("audit recomposition", undefined),
      destination: {
        ...world.destination,
        write: (one) => note("write", world.destination.write(one)),
        read: (key) => note("read back", world.destination.read(key)),
      },
    }
    const bundle: RestorationBundleOptions = {
      ...buildBundle(world, database, backup, { source }),
      preserveCurrentState: async () => note("preserve", undefined),
    }
    return { world, bundle, source, batch, events, backup }
  }
  const target = (world: World, connectionString: string, events: string[]) => ({
    connectionString,
    expectedMigrationsHash: "0".repeat(32),
    migrate: async () => void events.push("migrate"),
    bootstrapOwner: async () => void events.push("bootstrap"),
    pgRestoreBinary: world.tools.pgRestore,
    tempRoot: join(world.root, "tmp-effects"),
  })
  const incident = { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" }
  // A database that nobody may ask anything.
  const listening = async () => {
    let connections = 0
    const server = createServer((socket) => {
      connections += 1
      socket.destroy()
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    return {
      url: `postgres://nobody@127.0.0.1:${port}/none`,
      connections: () => connections,
      close: () => new Promise((resolve) => server.close(resolve)),
    }
  }

  it("still exports, writes and reads back the final batch when it runs for real", async () => {
    const { bundle, events, batch } = await observed()
    const validated = await validateRestorationBundle(bundle)
    expect(events).toEqual(["preserve", "export", "write", "read back"])
    expect(validated.finalBatch!.envelope).toEqual(batch.envelope)
  })

  it("reads a final batch that is already persisted, and asks nothing of anybody", async () => {
    const { world, bundle, source, batch, events } = await observed()
    const { key } = await world.destination.write(batch)
    const { source: _source, preserveCurrentState: _preserve, ...rest } = bundle
    const before = await world.destination.list!()
    const reads: string[] = []
    const inspect = (change: Partial<PersistedFinalExport> = {}) =>
      inspectRestorationBundle({
        ...rest,
        erasureSources: [
          {
            kind: "erasures",
            destination: {
              ...source.destination,
              read: (one) => {
                reads.push(one)
                return world.destination.read(one)
              },
            },
          },
        ],
        source: { kind: "persisted", stoppedAt: source.stoppedAt, key, ...change },
      })
    const inspected = await inspect()
    expect(inspected.finalBatch).toMatchObject({ source: "final", key, envelope: batch.envelope })
    expect(inspected.coverage.totalLossException).toBe(false)
    expect(reads).toContain(key)
    // The same as the execution finds, once the batch is where it belongs.
    const executed = await validateRestorationBundle({
      ...bundle,
      source: { ...source, destination: { ...source.destination, write: async () => ({ key }) } },
    })
    expect(inspected.erasures).toEqual(executed.erasures)
    expect(inspected.coverage).toEqual(executed.coverage)
    events.length = 0

    // Every refusal of the final export stays, and none of them leaves anything behind.
    await expect(inspect({ key: "20261224T101100000Z-unknown" })).rejects.toThrow(
      "final erasure export from the original database failed"
    )
    await expect(inspect({ stoppedAt: new Date("2026-12-24T10:12:00.000Z") })).rejects.toThrow(
      "final erasure export coverage precedes the write stop"
    )
    // Another batch under the same key, between the union and the export, is not the same evidence.
    const other = await makeCraftedBatch(world, [], "0", "2026-12-24T10:13:00.000Z")
    let times = 0
    const { erasureSources: _sources, ...unchanged } = rest
    await expect(
      inspectRestorationBundle({
        ...unchanged,
        erasureSources: [
          {
            kind: "erasures",
            destination: {
              ...world.destination,
              read: async (one) =>
                one === key && (times += 1) > 1 ? other : world.destination.read(one),
            },
          },
        ],
        source: { kind: "persisted", stoppedAt: source.stoppedAt, key },
      })
    ).rejects.toThrow("persisted final erasure batch differs from the one of the union")
    const ahead = await writeCraftedBatch(
      world,
      world.destination,
      [
        {
          ...{ organizationId: randomUUID(), operationId: randomUUID(), messageId: randomUUID() },
          ...{ occurredAt: "2026-12-24T09:00:00.000Z", state: "done", stateVersion: 2 },
          ...{ reason: null, sequence: "999999" },
        },
      ],
      "999999",
      "2026-12-24T10:05:00.000Z"
    )
    await expect(inspect()).rejects.toThrow("final erasure export sequence regressed")
    rmSync(join(world.erasures, ahead.key), { recursive: true })
    expect(await world.destination.list!()).toEqual(before)
    expect(events).toEqual([])
  })

  it("does not simulate with a source that has effects", async () => {
    const { bundle, events, world } = await observed()
    const before = await world.destination.list!()
    const simulated = { ...bundle, performEffects: false } as RestorationBundleOptions
    await expect(validateRestorationBundle(simulated)).rejects.toThrow(
      "restoration effects cannot be left out of its execution"
    )
    await expect(
      inspectRestorationBundle(bundle as unknown as RestorationInspectionOptions)
    ).rejects.toThrow("restoration inspection needs a final export that is already persisted")
    expect(events).toEqual([])
    expect(await world.destination.list!()).toEqual(before)
  })

  // Without the batches, only the audited exception of the owner accepts the loss.
  const uncoveredLoss = (
    world: World,
    backup: Awaited<ReturnType<typeof takeBackup>>,
    confirmation: TotalLossConfirmation
  ) => ({
    ...buildBundle(world, database, backup, {
      erasureSources: [
        {
          kind: "erasures",
          destination: createLocalErasureDestination(join(world.root, "no-batches")),
        },
      ],
    }),
    source: {
      kind: "total-loss" as const,
      lossAt: new Date("2026-12-24T10:10:00.000Z"),
      confirmation,
    },
  })
  // Refused with nothing done and nobody asked, but without the dump that a dead restoration left.
  const refusesToRun = async (
    { world, events }: Awaited<ReturnType<typeof observed>>,
    bundle: object,
    reason: string
  ): Promise<void> => {
    const nobody = await listening()
    const planted = join(world.root, "tmp-effects", "portfolio-restore-planted")
    mkdirSync(planted, { recursive: true, mode: 0o700 })
    writeFileSync(join(planted, "database.dump"), "PGDMP PLAINTEXT PII", { mode: 0o600 })
    const before = await world.destination.list!()
    try {
      await expect(
        restoreIsolatedDatabase({
          bundle: bundle as RestorationBundleOptions,
          incident,
          target: target(world, nobody.url, events),
        })
      ).rejects.toThrow(reason)
      expect([events, nobody.connections()]).toEqual([[], 0])
      expect(await world.destination.list!()).toEqual(before)
      expect(readdirSync(join(world.root, "tmp-effects"))).toEqual([])
    } finally {
      await nobody.close()
    }
  }

  it("does not run without its effects", async () => {
    const all = await observed()
    const { world, bundle, events, backup } = all
    const audit: TotalLossAuditRecord[] = []
    const uncovered = uncoveredLoss(world, backup, totalLossConfirmation(audit))
    const reason = "restoration effects cannot be left out of its execution"
    for (const one of [uncovered, bundle]) {
      await refusesToRun(all, { ...one, performEffects: false }, reason)
    }
    expect(audit).toEqual([])
    // When nobody can write the audit it does not get to the database either.
    const failing = {
      ...totalLossConfirmation(audit),
      audit: () => Promise.reject(new Error("the audit was not written")),
    }
    await refusesToRun(all, uncoveredLoss(world, backup, failing), "the audit was not written")
    // The same exception, with its audit, does.
    const nobody = await listening()
    try {
      await expect(
        restoreIsolatedDatabase({
          bundle: uncovered,
          incident,
          target: target(world, nobody.url, events),
        })
      ).rejects.toThrow()
      expect(audit).toHaveLength(1)
      expect(nobody.connections()).toBeGreaterThan(0)
      expect(events).toEqual([])
    } finally {
      await nobody.close()
    }
  })

  it("does not run with an export that is only read", async () => {
    const all = await observed()
    const { key } = await all.world.destination.write(all.batch)
    const source: PersistedFinalExport = { kind: "persisted", key, stoppedAt: all.source.stoppedAt }
    await refusesToRun(
      all,
      { ...all.bundle, source },
      "restoration source must be the accessible original database or its total loss"
    )
  })

  it("shows the exception of a total loss, and leaves its audit to the execution", async () => {
    const { world, backup } = await observed()
    const audit: TotalLossAuditRecord[] = []
    const uncovered = uncoveredLoss(world, backup, totalLossConfirmation(audit))
    const { totalLossAudit, coverage } = await inspectRestorationBundle(uncovered)
    expect(totalLossAudit).toMatchObject({ kind: "total-loss", owner: "Synthetic Owner" })
    expect(coverage.totalLossException).toBe(true)
    expect(audit).toEqual([])
  })
})

describe("legacy 0.4.2 backup restoration (Spec 004, 8.1/8.2, T31)", () => {
  const database = setupTestDatabase()

  it("restores a backup without app.erasure_registry with sequence 0 after migrations", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const legacyName = uniqueTestDatabaseName("portfolio_test_legacy_restore")
    const legacy = await createLegacy042Database(adminUrl, legacyName)
    const legacyPool = new pg.Pool({ connectionString: legacy.migrationUrl, max: 1 })
    listenPoolErrors(legacyPool, () => undefined)
    try {
      const organizationId = randomUUID()
      const messageId = randomUUID()
      const operationId = randomUUID()
      await legacyPool.query("insert into app.organization (id, name) values ($1, 'Legacy')", [
        organizationId,
      ])
      await legacyPool.query(
        `insert into app.contact_message (organization_id, id, locale, name, email, message, received_at)
         values ($1, $2, 'en', 'Legacy Person', 'legacy@example.com', 'Legacy message',
                 '2026-12-24T09:00:00Z')`,
        [organizationId, messageId]
      )
      await legacyPool.query(
        `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
            idempotency_key, request_hash, status, response, created_at)
         values ($1, $2, 'user:example-owner', 'contact-message.erase', 'contact-message', $3,
                 $4, 'hash', 'pending', '{"statusCode":202}'::jsonb, '2026-12-24T09:01:00Z')`,
        [organizationId, operationId, messageId, randomUUID()]
      )
      const world = await createWorld()
      const backup = await takeBackup(world, legacy.backupUrl)
      expect(backup.manifest.erasureSequence).toBe("0")
      world.clock.set("2026-12-24T10:10:00.000Z")
      const bundle = buildBundle(world, database, backup, {
        source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
      })
      const restored = await restoreIntoNewDatabase(world, database, bundle, { bootstrap: false })
      try {
        await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
          const { rows } = await pool.query(
            `select
               (select name from app.contact_message where id = $2) as name,
               (select erased_at is not null from app.contact_message where id = $2) as erased,
               (select status from app.operation where id = $1) as status,
               (select state from app.erasure_registry where operation_id = $1) as registered,
               (select max(sequence)::text from app.erasure_registry) as max_sequence`,
            [operationId, messageId]
          )
          expect(rows).toEqual([
            {
              name: null,
              erased: true,
              status: "succeeded",
              registered: "done",
              max_sequence: expect.any(String),
            },
          ])
          expect(BigInt(rows[0]!.max_sequence)).toBeGreaterThan(0n)
        })
      } finally {
        await dropDatabase(restored.adminUrl, restored.name)
      }
    } finally {
      await closePool(legacyPool).catch(() => false)
      await dropDatabase(adminUrl, legacyName)
    }
  })

  it("assigns distinct sequences to two legacy post-snapshot requests both at sequence 0 and applies both", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const legacyName = uniqueTestDatabaseName("portfolio_test_legacy_two_ops")
    const legacy = await createLegacy042Database(adminUrl, legacyName)
    const legacyPool = new pg.Pool({ connectionString: legacy.migrationUrl, max: 1 })
    listenPoolErrors(legacyPool, () => undefined)
    try {
      const organizationId = randomUUID()
      await legacyPool.query("insert into app.organization (id, name) values ($1, 'Legacy')", [
        organizationId,
      ])
      const messages = [randomUUID(), randomUUID()]
      for (const messageId of messages) {
        await legacyPool.query(
          `insert into app.contact_message (organization_id, id, locale, name, email, message, received_at)
           values ($1, $2, 'en', 'Legacy Person', 'legacy@example.com', 'Legacy message',
                   '2026-12-24T09:00:00Z')`,
          [organizationId, messageId]
        )
      }
      const world = await createWorld()
      const backup = await takeBackup(world, legacy.backupUrl)
      expect(backup.manifest.erasureSequence).toBe("0")
      const operations = [randomUUID(), randomUUID()]
      for (let index = 0; index < operations.length; index += 1) {
        await legacyPool.query(
          `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
              idempotency_key, request_hash, status, response, created_at)
           values ($1, $2, 'user:example-owner', 'contact-message.erase', 'contact-message', $3,
                   $4, 'hash', 'pending', '{"statusCode":202}'::jsonb, '2026-12-24T09:30:00Z')`,
          [organizationId, operations[index], messages[index], randomUUID()]
        )
      }
      world.clock.set("2026-12-24T10:10:00.000Z")
      const bundle = buildBundle(world, database, backup, {
        sourceBackupUrl: legacy.backupUrl,
        finalAt: "2026-12-24T10:11:00.000Z",
      })
      const restored = await restoreIntoNewDatabase(world, database, bundle, { bootstrap: false })
      try {
        await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
          const { rows } = await pool.query<{
            operation_id: string
            state: string
            sequence: string
          }>(
            `select operation_id::text as operation_id, state, sequence::text as sequence
               from app.erasure_registry
              where organization_id = $1
              order by operation_id`,
            [organizationId]
          )
          expect(rows).toHaveLength(2)
          expect(rows.map((row) => row.operation_id).sort()).toEqual([...operations].sort())
          expect(rows.every((row) => row.state === "done")).toBe(true)
          const sequences = rows.map((row) => row.sequence)
          expect(new Set(sequences).size).toBe(2)
          expect(sequences.every((sequence) => BigInt(sequence) > 0n)).toBe(true)
          const messageState = await pool.query(
            `select count(*)::int as total,
                    count(*) filter (where erased_at is not null and name is null
                      and email is null and message is null)::int as erased
               from app.contact_message where organization_id = $1 and id = any($2::uuid[])`,
            [organizationId, messages]
          )
          expect(messageState.rows).toEqual([{ total: 2, erased: 2 }])
          const opCount = await pool.query(
            "select count(*)::int as total from app.operation where organization_id = $1",
            [organizationId]
          )
          expect(opCount.rows).toEqual([{ total: 0 }])
        })
      } finally {
        await dropDatabase(restored.adminUrl, restored.name)
      }
    } finally {
      await closePool(legacyPool).catch(() => false)
      await dropDatabase(adminUrl, legacyName)
    }
  })
})

describe("two consecutive restorations (Spec 004, 8.1, T31/T41)", () => {
  const database = setupTestDatabase()

  it("keeps history and sequence across two restorations, with no erased record returning", async () => {
    const world = await createWorld("2026-12-24T10:00:00.000Z")
    const organizationId = await database.createOrganization()
    const eraseTarget = await insertMessageAndOperation(database.pool, organizationId, {
      job: "both",
    })
    const denyTarget = await insertMessageAndOperation(database.pool, organizationId, {
      job: "both",
    })
    const failTarget = await insertMessageAndOperation(database.pool, organizationId, {
      status: "failed",
      result: { reason: "failed" },
    })
    const pendingMessageId = randomUUID()
    await database.pool.query(
      `insert into app.contact_message (organization_id, id, locale, name, email, message, received_at)
       values ($1, $2, 'en', 'Pendente Pessoa', 'pending@example.com', 'Pending message',
               '2026-12-24T09:00:00Z')`,
      [organizationId, pendingMessageId]
    )
    const backup1 = await takeBackup(world, database.backupUrl)

    world.clock.set("2026-12-24T10:05:00.000Z")
    await database.pool.query(
      `update app.contact_message set name = null, email = null, message = null,
              erased_at = clock_timestamp() where id = $1`,
      [eraseTarget.messageId]
    )
    await database.pool.query(
      `update app.operation set status = 'succeeded', result = '{"outcome":"erased"}'::jsonb,
              completed_at = clock_timestamp() where id = $1`,
      [eraseTarget.operationId]
    )
    await database.pool.query(
      `update app.operation set status = 'denied', result = '{"reason":"grant_revoked"}'::jsonb,
              completed_at = clock_timestamp() where id = $1`,
      [denyTarget.operationId]
    )
    const pendingOperationId = randomUUID()
    await database.pool.query(
      `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
          idempotency_key, request_hash, status, response, created_at)
       values ($1, $2, 'user:example-owner', 'contact-message.erase', 'contact-message', $3,
               $4, 'hash', 'pending', '{"statusCode":202}'::jsonb, now())`,
      [organizationId, pendingOperationId, pendingMessageId, randomUUID()]
    )
    await database.pool.query(
      `insert into pgboss.job (name, data) values ('contact.erase.dead', $1::jsonb)`,
      [
        JSON.stringify({
          organizationId,
          operationId: pendingOperationId,
          messageId: pendingMessageId,
        }),
      ]
    )

    const first = await restoreIntoNewDatabase(
      world,
      database,
      buildBundle(world, database, backup1, { finalAt: "2026-12-24T10:11:00.000Z" }),
      { bootstrap: false }
    )
    let firstRegistry: Record<string, { state: string; sequence: string }> = {}
    try {
      expect(first.result.merge.failedRequests).toEqual([
        expect.objectContaining({ operationId: failTarget.operationId }),
      ])
      await withTargetPool(first.adminUrl, first.name, async (pool) => {
        const { rows } = await pool.query<{
          operation_id: string
          state: string
          sequence: string
        }>(
          `select operation_id::text as operation_id, state, sequence::text as sequence
             from app.erasure_registry where organization_id = $1`,
          [organizationId]
        )
        firstRegistry = Object.fromEntries(
          rows.map((row) => [row.operation_id, { state: row.state, sequence: row.sequence }])
        )
        expect(
          Object.fromEntries(
            Object.entries(firstRegistry).map(([operationId, entry]) => [operationId, entry.state])
          )
        ).toEqual({
          [eraseTarget.operationId]: "done",
          [denyTarget.operationId]: "denied",
          [failTarget.operationId]: "denied",
          [pendingOperationId]: "done",
        })
        const state = await pool.query(
          `select
             (select erased_at is not null from app.contact_message where id = $1) as erased_message,
             (select erased_at is not null from app.contact_message where id = $2) as denied_message,
             (select erased_at is not null from app.contact_message where id = $3) as failed_message,
             (select erased_at is not null from app.contact_message where id = $4) as pending_message,
             (select count(*)::int from app.operation where id = $5) as pending_operations,
             (select count(*)::int from pgboss.job where data->>'operationId' = $5::text) as pending_jobs,
             (select count(*)::int from app.audit_entry where operation_id = $5 and decision = 'allowed')
               as pending_audits`,
          [
            eraseTarget.messageId,
            denyTarget.messageId,
            failTarget.messageId,
            pendingMessageId,
            pendingOperationId,
          ]
        )
        expect(state.rows).toEqual([
          {
            erased_message: true,
            denied_message: false,
            failed_message: false,
            pending_message: true,
            pending_operations: 0,
            pending_jobs: 0,
            pending_audits: 1,
          },
        ])
      })

      // New backup and new export on the next UTC day, from the first restored database. The
      // second restoration reads only a fresh prefix without the old batch.
      const adminUrl = inject("adminDatabaseUrl")
      const target1BackupUrl = testDatabaseUrlForRole(adminUrl, first.name, "backup")
      const backup2Directory = join(world.root, "backups-2")
      const erasures2Directory = join(world.root, "erasures-2")
      const destination2 = createLocalErasureDestination(erasures2Directory)
      world.clock.set("2026-12-25T03:00:00.000Z")
      const backup2 = await takeBackup(world, target1BackupUrl, {
        directory: backup2Directory,
        destination: destination2,
      })
      const second = await restoreIntoNewDatabase(
        world,
        database,
        buildBundle(world, database, backup2, {
          destination: destination2,
          erasureSources: [{ kind: "erasures", destination: destination2 }],
          sourceBackupUrl: target1BackupUrl,
          stoppedAt: new Date("2026-12-25T03:05:00.000Z"),
          finalAt: "2026-12-25T03:11:00.000Z",
        }),
        { bootstrap: false }
      )
      try {
        expect(second.result.merge.failedRequests).toEqual([
          expect.objectContaining({ operationId: failTarget.operationId }),
        ])
        await withTargetPool(second.adminUrl, second.name, async (pool) => {
          const all = await pool.query<{
            operation_id: string
            state: string
            sequence: string
          }>(
            `select operation_id::text as operation_id, state, sequence::text as sequence
               from app.erasure_registry where organization_id = $1`,
            [organizationId]
          )
          expect(Object.keys(firstRegistry).length).toBeGreaterThan(0)
          const secondRegistry = Object.fromEntries(
            all.rows.map((row) => [row.operation_id, { state: row.state, sequence: row.sequence }])
          )
          expect(secondRegistry).toEqual(firstRegistry)
          const state = await pool.query(
            `select
               (select erased_at is not null from app.contact_message where id = $1) as erased_message,
               (select erased_at is not null from app.contact_message where id = $2) as denied_message,
               (select erased_at is not null from app.contact_message where id = $3) as failed_message,
               (select erased_at is not null from app.contact_message where id = $4) as pending_message,
               (select count(*)::int from app.operation where id = $5) as pending_operations,
               (select status from app.operation where id = $6) as denied_status,
               (select status from app.operation where id = $7) as failed_status`,
            [
              eraseTarget.messageId,
              denyTarget.messageId,
              failTarget.messageId,
              pendingMessageId,
              pendingOperationId,
              denyTarget.operationId,
              failTarget.operationId,
            ]
          )
          expect(state.rows).toEqual([
            {
              erased_message: true,
              denied_message: false,
              failed_message: false,
              pending_message: true,
              pending_operations: 0,
              denied_status: "denied",
              failed_status: "failed",
            },
          ])
        })
      } finally {
        await dropDatabase(second.adminUrl, second.name)
      }
    } finally {
      await dropDatabase(first.adminUrl, first.name)
    }
  })
})

describe("restoration interruption hygiene (Spec 004, 8.2, T31/T41)", () => {
  const database = setupTestDatabase()

  it("removes the clear dump when the restore is interrupted", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const marker = join(world.root, "restore-started")
    const hangingRestore = join(world.root, "pg_restore-hanging.sh")
    writeFileSync(
      hangingRestore,
      `#!/bin/sh
if [ "$1" = "--list" ]; then
  exec "${world.tools.pgRestore}" "$@"
fi
touch "${marker}"
sleep 30
`,
      { mode: 0o700 }
    )
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_interrupted")
    const targetUrl = await createEmptyDatabase(adminUrl, name)
    const expectedMigrationsHash = await latestMigrationsHash(database.pool)
    try {
      const controller = new AbortController()
      const tempRoot = join(world.root, "tmp-interrupted")
      const restoring = restoreIsolatedDatabase({
        bundle: buildBundle(world, database, backup, {
          source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
        }),
        incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
        target: {
          connectionString: targetUrl,
          expectedMigrationsHash,
          migrate: (connection) => runMigrations(connection),
          pgRestoreBinary: hangingRestore,
          tempRoot,
          signal: controller.signal,
          bootstrapOwner: async () => undefined,
        },
      }).catch((error: Error) => error)
      const deadline = Date.now() + 10_000
      while (!existsSync(marker)) {
        if (Date.now() > deadline) throw new Error("restore did not start")
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      controller.abort()
      const error = await restoring
      expect(String(error)).toMatch(/aborted|pg_restore/)
      const leftovers = existsSync(tempRoot)
        ? readdirSync(tempRoot).flatMap((entry) => {
            const path = join(tempRoot, entry)
            return readdirSync(path).map((child) => join(path, child))
          })
        : []
      expect(leftovers).toEqual([])
      expect(existsSync(tempRoot) ? readdirSync(tempRoot) : []).toEqual([])
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })

  it("removes residual clear dumps before refusing an expired authorization or a non-empty target", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_residual")
    const targetUrl = await createEmptyDatabase(adminUrl, name)
    const tempRoot = join(world.root, "tmp-residual")
    const planted = join(tempRoot, "portfolio-restore-planted")
    const plant = () => {
      mkdirSync(planted, { recursive: true, mode: 0o700 })
      writeFileSync(join(planted, "database.dump"), "PGDMP PLAINTEXT PII", { mode: 0o600 })
    }
    const bundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
    })
    const expectedMigrationsHash = await latestMigrationsHash(database.pool)
    try {
      plant()
      await expect(
        restoreIsolatedDatabase({
          bundle: {
            ...bundle,
            authorization: {
              ...bundle.authorization,
              window: { from: "2026-12-23T00:00:00.000Z", to: "2026-12-24T09:00:00.000Z" },
            },
          },
          incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
          target: {
            connectionString: targetUrl,
            expectedMigrationsHash,
            migrate: (connection) => runMigrations(connection),
            pgRestoreBinary: world.tools.pgRestore,
            tempRoot,
            bootstrapOwner: async () => undefined,
          },
        })
      ).rejects.toThrow(/authorized window/)
      expect(existsSync(planted)).toBe(false)
      expect(existsSync(tempRoot) ? readdirSync(tempRoot) : []).toEqual([])

      plant()
      const pool = new pg.Pool({ connectionString: targetUrl, max: 1 })
      listenPoolErrors(pool, () => undefined)
      try {
        await pool.query("create schema app; create table app.existing (id integer)")
      } finally {
        await closePool(pool).catch(() => false)
      }
      await expect(
        restoreIsolatedDatabase({
          bundle,
          incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
          target: {
            connectionString: targetUrl,
            expectedMigrationsHash,
            migrate: (connection) => runMigrations(connection),
            pgRestoreBinary: world.tools.pgRestore,
            tempRoot,
            bootstrapOwner: async () => undefined,
          },
        })
      ).rejects.toThrow(/target database is not empty/)
      expect(existsSync(planted)).toBe(false)
      expect(existsSync(tempRoot) ? readdirSync(tempRoot) : []).toEqual([])
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })

  it("refuses a concurrent restore on the same temp root without sweeping the active dump", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const marker = join(world.root, "concurrent-started")
    const hangingRestore = join(world.root, "pg_restore-concurrent.sh")
    writeFileSync(
      hangingRestore,
      `#!/bin/sh
if [ "$1" = "--list" ]; then
  exec "${world.tools.pgRestore}" "$@"
fi
touch "${marker}"
sleep 30
`,
      { mode: 0o700 }
    )
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_concurrent")
    const targetUrl = await createEmptyDatabase(adminUrl, name)
    const tempRoot = join(world.root, "tmp-concurrent")
    const expectedMigrationsHash = await latestMigrationsHash(database.pool)
    const controller = new AbortController()
    const bundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
    })
    const target = {
      connectionString: targetUrl,
      expectedMigrationsHash,
      migrate: (connection: string) => runMigrations(connection),
      pgRestoreBinary: hangingRestore,
      tempRoot,
      signal: controller.signal,
      bootstrapOwner: async () => undefined,
    }
    let first: Promise<unknown> | undefined
    try {
      first = restoreIsolatedDatabase({
        bundle,
        incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
        target,
      }).catch((error: Error) => error)
      const deadline = Date.now() + 10_000
      const activeDump = () => {
        if (!existsSync(tempRoot)) return undefined
        const entry = readdirSync(tempRoot).find((candidate) =>
          existsSync(join(tempRoot, candidate, "database.dump"))
        )
        return entry ? join(tempRoot, entry, "database.dump") : undefined
      }
      let activeDumpPath: string | undefined
      while (!existsSync(marker) || (activeDumpPath = activeDump()) === undefined) {
        if (Date.now() > deadline) throw new Error("first restore did not start")
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await expect(
        restoreIsolatedDatabase({
          bundle: {
            ...bundle,
            authorization: {
              ...bundle.authorization,
              window: { from: "2026-12-23T00:00:00.000Z", to: "2026-12-24T09:00:00.000Z" },
            },
          },
          incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
          target,
        })
      ).rejects.toThrow(/already running|operation lock/)
      expect(existsSync(activeDumpPath)).toBe(true)
      // Nor by one that is refused for what it asks.
      await expect(
        restoreIsolatedDatabase({
          bundle: { ...bundle, performEffects: false } as RestorationBundleOptions,
          incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
          target,
        })
      ).rejects.toThrow(/already running|operation lock/)
      expect(existsSync(activeDumpPath)).toBe(true)
      controller.abort()
      const error = await first
      expect(String(error)).toMatch(/aborted|pg_restore/)
      expect(existsSync(tempRoot) ? readdirSync(tempRoot) : []).toEqual([])
    } finally {
      controller.abort()
      if (first) await first.catch(() => undefined)
      await dropDatabase(adminUrl, name)
    }
  })

  it.each([
    ["SIGHUP", 129],
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const)(
    "removes the clear dump and exits on a real %s during pg_restore",
    { timeout: 60_000 },
    async (signal, expectedCode) => {
      const world = await createWorld()
      const organizationId = await database.createOrganization()
      await insertMessageAndOperation(database.pool, organizationId)
      const backup = await takeBackup(world, database.backupUrl)
      const marker = join(world.root, "restore-started")
      const pidFile = join(world.root, "restore-pid")
      const hangingRestore = join(world.root, "pg_restore-hanging.sh")
      writeFileSync(
        hangingRestore,
        `#!/bin/sh
if [ "$1" = "--list" ]; then
  exec "${world.tools.pgRestore}" "$@"
fi
echo $$ > "${pidFile}"
touch "${marker}"
sleep 30
`,
        { mode: 0o700 }
      )
      const adminUrl = inject("adminDatabaseUrl")
      const name = uniqueTestDatabaseName(`portfolio_test_signal_${signal.toLowerCase()}`)
      const targetUrl = await createEmptyDatabase(adminUrl, name)
      const tempRoot = join(world.root, `tmp-signal-${signal.toLowerCase()}`)
      const bundle = buildBundle(world, database, backup, {
        source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
      })
      const fixturePath = join(world.root, `restore-fixture-${signal}.json`)
      writeFileSync(
        fixturePath,
        JSON.stringify({
          now: "2026-12-24T10:10:00.000Z",
          bundle: {
            backupDirectory: bundle.backupDirectory,
            signingPublicKeys: bundle.signingPublicKeys,
            ageIdentity: bundle.ageIdentity,
            config: bundle.config,
            erasureSources: [{ kind: "erasures", directory: world.erasures }],
            maxCoverageGapMs: bundle.maxCoverageGapMs,
            source: { kind: "total-loss", lossAt: "2026-12-24T10:10:00.000Z" },
            authorization: bundle.authorization,
          },
          target: {
            connectionString: targetUrl,
            expectedMigrationsHash: await latestMigrationsHash(database.pool),
            pgRestoreBinary: hangingRestore,
            tempRoot,
          },
        })
      )
      const childScript = fileURLToPath(new URL("./testing/restore-child.ts", import.meta.url))
      const child = spawn(process.execPath, [childScript, fixturePath], {
        env: {
          ...process.env,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=development`.trim(),
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      let pid = 0
      try {
        const deadline = Date.now() + 10_000
        const clearDumpPresent = () =>
          existsSync(tempRoot) &&
          readdirSync(tempRoot).some((entry) => existsSync(join(tempRoot, entry, "database.dump")))
        while (!existsSync(marker) || !clearDumpPresent()) {
          if (Date.now() > deadline) {
            throw new Error(`restore child did not reach pg_restore (${stderr})`)
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        pid = Number(readFileSync(pidFile, "utf8"))
        const started = Date.now()
        child.kill(signal)
        const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>
        const [code, childSignal] = await Promise.race([
          closed,
          new Promise<never>((_, reject) => {
            const timer = setTimeout(
              () => reject(new Error("restore child did not exit after signal")),
              8_000
            )
            timer.unref()
          }),
        ])
        expect({ code, signal: childSignal }).toEqual({ code: expectedCode, signal: null })
        expect(Date.now() - started).toBeLessThan(8_000)
        expect(stdout).toBe("")
        const leftovers = existsSync(tempRoot)
          ? readdirSync(tempRoot).flatMap((entry) => {
              const path = join(tempRoot, entry)
              return [path]
            })
          : []
        expect(leftovers).toEqual([])
        expect(stdout).not.toContain("completed")
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
        if (pid > 0) {
          try {
            process.kill(-pid, "SIGKILL")
          } catch {
            try {
              process.kill(pid, "SIGKILL")
            } catch {
              // already gone
            }
          }
        }
        await dropDatabase(adminUrl, name)
      }
    }
  )

  it.each([
    ["SIGHUP", 129],
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const)(
    "kills a hanging pg_restore --list and exits on a real %s during verifyDump",
    { timeout: 60_000 },
    async (signal, expectedCode) => {
      const world = await createWorld()
      const organizationId = await database.createOrganization()
      await insertMessageAndOperation(database.pool, organizationId)
      const backup = await takeBackup(world, database.backupUrl)
      const marker = join(world.root, "list-started")
      const pidFile = join(world.root, "list-pid")
      const hangingList = join(world.root, "pg_restore-list-hanging.sh")
      writeFileSync(
        hangingList,
        `#!/bin/sh
echo $$ > "${pidFile}"
touch "${marker}"
sleep 30
`,
        { mode: 0o700 }
      )
      const adminUrl = inject("adminDatabaseUrl")
      const name = uniqueTestDatabaseName(`portfolio_test_list_${signal.toLowerCase()}`)
      const targetUrl = await createEmptyDatabase(adminUrl, name)
      const tempRoot = join(world.root, `tmp-list-${signal.toLowerCase()}`)
      const bundle = buildBundle(world, database, backup, {
        source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
      })
      const fixturePath = join(world.root, `list-fixture-${signal}.json`)
      writeFileSync(
        fixturePath,
        JSON.stringify({
          now: "2026-12-24T10:10:00.000Z",
          bundle: {
            backupDirectory: bundle.backupDirectory,
            signingPublicKeys: bundle.signingPublicKeys,
            ageIdentity: bundle.ageIdentity,
            config: bundle.config,
            erasureSources: [{ kind: "erasures", directory: world.erasures }],
            maxCoverageGapMs: bundle.maxCoverageGapMs,
            source: { kind: "total-loss", lossAt: "2026-12-24T10:10:00.000Z" },
            authorization: bundle.authorization,
          },
          target: {
            connectionString: targetUrl,
            expectedMigrationsHash: await latestMigrationsHash(database.pool),
            pgRestoreBinary: hangingList,
            tempRoot,
          },
        })
      )
      const childScript = fileURLToPath(new URL("./testing/restore-child.ts", import.meta.url))
      const child = spawn(process.execPath, [childScript, fixturePath], {
        env: {
          ...process.env,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=development`.trim(),
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      let pid = 0
      try {
        const deadline = Date.now() + 10_000
        const clearDumpDirectory = () => {
          if (!existsSync(tempRoot)) return undefined
          const entry = readdirSync(tempRoot).find((candidate) =>
            existsSync(join(tempRoot, candidate, "database.dump"))
          )
          return entry ? join(tempRoot, entry) : undefined
        }
        let dumpDirectory: string | undefined
        while (!existsSync(marker) || (dumpDirectory = clearDumpDirectory()) === undefined) {
          if (Date.now() > deadline) {
            throw new Error(`restore child did not reach pg_restore --list (${stderr})`)
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        const clearDumpPath = join(dumpDirectory, "database.dump")
        expect(existsSync(clearDumpPath)).toBe(true)
        pid = Number(readFileSync(pidFile, "utf8"))
        const started = Date.now()
        child.kill(signal)
        const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>
        const [code, childSignal] = await Promise.race([
          closed,
          new Promise<never>((_, reject) => {
            const timer = setTimeout(
              () => reject(new Error("restore child did not exit after signal")),
              8_000
            )
            timer.unref()
          }),
        ])
        expect({ code, signal: childSignal }).toEqual({ code: expectedCode, signal: null })
        expect(Date.now() - started).toBeLessThan(8_000)
        expect(stdout).toBe("")
        expect(() => process.kill(pid, 0)).toThrow()
        expect(existsSync(`/proc/${pid}`)).toBe(false)
        expect(existsSync(clearDumpPath)).toBe(false)
        expect(existsSync(tempRoot) ? readdirSync(tempRoot) : []).toEqual([])
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
        if (pid > 0) {
          try {
            process.kill(-pid, "SIGKILL")
          } catch {
            try {
              process.kill(pid, "SIGKILL")
            } catch {
              // already gone
            }
          }
        }
        await dropDatabase(adminUrl, name)
      }
    }
  )
})

describe("restoration requires an explicit owner bootstrap (Spec 004, 8.2, P3r)", () => {
  const database = setupTestDatabase()

  it("refuses to conclude without bootstrapOwner before touching the target", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    const backup = await takeBackup(world, database.backupUrl)
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_no_bootstrap")
    const targetUrl = await createEmptyDatabase(adminUrl, name)
    try {
      const target = {
        connectionString: targetUrl,
        expectedMigrationsHash: await latestMigrationsHash(database.pool),
        migrate: (connection: string) => runMigrations(connection),
        pgRestoreBinary: world.tools.pgRestore,
        tempRoot: join(world.root, "tmp-no-bootstrap"),
      } as unknown as RestorationTargetOptions
      await expect(
        restoreIsolatedDatabase({
          bundle: buildBundle(world, database, backup, {
            source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
          }),
          incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
          target,
        })
      ).rejects.toThrow(/explicit owner bootstrap/i)
      const targetCheck = new pg.Pool({ connectionString: targetUrl, max: 1 })
      listenPoolErrors(targetCheck, () => undefined)
      try {
        const empty = await targetCheck.query<{ app: string | null }>(
          "select to_regnamespace('app')::text as app"
        )
        expect(empty.rows).toEqual([{ app: null }])
      } finally {
        await closePool(targetCheck).catch(() => false)
      }
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })
})

describe("restoration owner and ACL adoption (Spec 004, 6.4/8.2, P3r)", () => {
  const database = setupTestDatabase()

  it("adopts both SECURITY DEFINER erasure functions and lets the worker refuse a closed registry", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId, { job: "both" })
    const backup = await takeBackup(world, database.backupUrl)
    const restored = await restoreIntoNewDatabase(
      world,
      database,
      buildBundle(world, database, backup, { finalAt: "2026-12-24T10:11:00.000Z" }),
      { bootstrap: false }
    )
    const adminUrl = inject("adminDatabaseUrl")
    try {
      const messageId = randomUUID()
      const operationId = randomUUID()
      await withTargetPool(adminUrl, restored.name, async (pool) => {
        const { rows: owners } = await pool.query<{ name: string; owner: string }>(
          `select p.proname as name, pg_catalog.pg_get_userbyid(p.proowner) as owner
             from pg_catalog.pg_proc p
            where p.oid in (
              'app.register_erasure()'::regprocedure,
              'app.erasure_registry_state(uuid,uuid)'::regprocedure
            )
            order by p.proname`
        )
        expect(owners).toEqual([
          { name: "erasure_registry_state", owner: "portfolio_erasure_trigger" },
          { name: "register_erasure", owner: "portfolio_erasure_trigger" },
        ])
        const { rows: acl } = await pool.query<{
          worker: boolean
          api: boolean
          backup: boolean
          public_grants: number
        }>(
          `select
             pg_catalog.has_function_privilege(
               'portfolio_worker', 'app.erasure_registry_state(uuid,uuid)', 'EXECUTE'
             ) as worker,
             pg_catalog.has_function_privilege(
               'portfolio_api', 'app.erasure_registry_state(uuid,uuid)', 'EXECUTE'
             ) as api,
             pg_catalog.has_function_privilege(
               'portfolio_backup', 'app.erasure_registry_state(uuid,uuid)', 'EXECUTE'
             ) as backup,
             (select count(*)::int
                from pg_catalog.pg_proc p,
                     lateral pg_catalog.aclexplode(
                       coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
                     ) a
               where p.oid = 'app.erasure_registry_state(uuid,uuid)'::regprocedure
                 and a.grantee = 0) as public_grants`
        )
        expect(acl).toEqual([{ worker: true, api: false, backup: false, public_grants: 0 }])

        await pool.query(
          `insert into app.contact_message
             (organization_id, id, locale, name, email, message, received_at)
           values ($1, $2, 'en', 'Restored worker person', 'worker@example.com',
                   'Must stay intact', '2026-12-24T10:20:00Z')`,
          [organizationId, messageId]
        )
        await pool.query(
          `insert into app.operation
             (organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key,
              request_hash, status, response, created_at)
           values ($1, $2, 'user:example-owner', 'contact-message.erase', 'contact-message', $3,
                   $4, 'hash', 'pending', '{"statusCode":202}'::jsonb,
                   '2026-12-24T10:21:00Z')`,
          [organizationId, operationId, messageId, randomUUID()]
        )
        await pool.query(
          `update app.erasure_registry
              set state = 'denied', state_version = 2, reason = 'denied',
                  sequence = nextval('app.erasure_registry_sequence')
            where organization_id = $1 and operation_id = $2`,
          [organizationId, operationId]
        )
      })

      const workerPool = new pg.Pool({
        connectionString: testDatabaseUrlForRole(adminUrl, restored.name, "worker"),
        max: 2,
      })
      listenPoolErrors(workerPool, () => undefined)
      try {
        const workerDb = createDatabase({ client: workerPool })
        const workerClock = { now: () => new Date("2026-12-24T10:22:00.000Z") }
        const refused = await eraseContactMessage({
          unitOfWork: createContactErasureUnitOfWork(workerDb, {} as never, workerClock),
          clock: workerClock,
        })({
          organizationId,
          operationId,
          messageId,
          traceparent: null,
          traceId: null,
        })
        expect(refused).toEqual({
          outcome: "refused",
          operationId,
          reason: "registry_closed",
        })
        const recovered = await recoverStalledErasures({
          unitOfWork: createContactErasureRecoveryUnitOfWork(workerDb, {} as never),
        })()
        expect(recovered).toMatchObject({ requeued: 0, exhausted: 0 })
      } finally {
        await closePool(workerPool).catch(() => false)
      }
      await withTargetPool(adminUrl, restored.name, async (pool) => {
        const state = await pool.query(
          `select
             (select name from app.contact_message where id = $2) as name,
             (select status from app.operation where id = $1) as status,
             (select state from app.erasure_registry where operation_id = $1) as registered`,
          [operationId, messageId]
        )
        expect(state.rows).toEqual([
          { name: "Restored worker person", status: "pending", registered: "denied" },
        ])
      })
    } finally {
      await dropDatabase(adminUrl, restored.name)
    }
  })
})

describe("restoration always sanitizes authentication (Spec 004, 8.2, P3r)", () => {
  const database = setupTestDatabase()

  it("rejects sanitize:false and sanitizes sessions, verifications, OAuth tokens and grants", async () => {
    const world = await createWorld()
    const organizationId = await database.createOrganization()
    await insertMessageAndOperation(database.pool, organizationId)
    await database.pool.query(
      `insert into app.access_grant (organization_id, id, user_id, role, granted_by)
       values ($1, $2, 'example-owner', 'owner', 'bootstrap')`,
      [organizationId, randomUUID()]
    )
    await database.pool.query(
      `insert into auth.user (id, name, email, email_verified)
       values ('sanitize-user', 'Synthetic Owner', 'sanitize@example.com', true)`
    )
    await database.pool.query(
      `insert into auth.session (id, expires_at, token, user_id)
       values ('sanitize-session', '2027-01-01T00:00:00Z', 'sanitize-token', 'sanitize-user')`
    )
    await database.pool.query(
      `insert into auth.account (id, account_id, provider_id, user_id, access_token, refresh_token, id_token)
       values ('sanitize-account', 'sanitize-0001', 'github', 'sanitize-user',
               'access', 'refresh', 'id')`
    )
    await database.pool.query(
      `insert into auth.verification (id, identifier, value, expires_at)
       values ('sanitize-verification', 'identifier', 'value', '2027-01-01T00:00:00Z')`
    )
    const backup = await takeBackup(world, database.backupUrl)
    const bundle = buildBundle(world, database, backup, {
      source: { kind: "total-loss", lossAt: new Date("2026-12-24T10:10:00.000Z") },
    })

    await expect(
      restoreIntoNewDatabase(world, database, bundle, { bootstrap: false, sanitize: false })
    ).rejects.toThrow(/saniti[sz]e/i)

    const restored = await restoreIntoNewDatabase(world, database, bundle, { bootstrap: false })
    try {
      expect(restored.result.sanitized).not.toBeNull()
      await withTargetPool(restored.adminUrl, restored.name, async (pool) => {
        const { rows } = await pool.query(
          `select
             (select count(*)::int from auth.session) as sessions,
             (select count(*)::int from auth.verification) as verifications,
             (select access_token is null and refresh_token is null and id_token is null
                from auth.account where id = 'sanitize-account') as tokens_cleared,
             (select count(*)::int from app.access_grant where revoked_at is null) as active_grants`
        )
        expect(rows).toEqual([
          { sessions: 0, verifications: 0, tokens_cleared: true, active_grants: 0 },
        ])
      })
    } finally {
      await dropDatabase(restored.adminUrl, restored.name)
    }
  })
})
