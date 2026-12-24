import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import pg from "pg"
import { afterEach, describe, expect, inject, it } from "vitest"

import {
  bootstrapOwner,
  closePool,
  createDatabase,
  listenPoolErrors,
  runMigrations,
} from "@portfolio/db"
import { createEmptyDatabase, dropDatabase, uniqueTestDatabaseName } from "@portfolio/db/testing"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { ManualClock } from "./clock.ts"
import { encryptAge, generateAgeIdentity, generateEd25519KeyPair, signJson } from "./crypto.ts"
import { createLocalErasureDestination } from "./erasure-destination.ts"
import { exportErasureBatch } from "./erasure-export.ts"
import { createLocalBackup } from "./local-backup.ts"
import { parseErasureEnvelope, type ErasureEntry } from "./formats.ts"
import {
  restoreIsolatedDatabase,
  type RestorationBundleOptions,
  type RestorationSource,
} from "./restoration.ts"
import { createPgToolWrappers } from "./testing/pg-tools.ts"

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

const addConfigVersion = async (world: World, version: number, secrets: Record<string, string>) => {
  const ciphertext = await encryptAge(
    new TextEncoder().encode(
      JSON.stringify({
        version,
        secrets,
        signingPublicKeys: { "host-ed25519:test-1": world.signing.publicKey },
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
  options: { bootstrap?: boolean; bootstrapEmail?: string } = {}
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
        bootstrapOwner:
          options.bootstrap === false || !organizationId
            ? undefined
            : async () => {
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

const writeCraftedBatch = async (
  world: World,
  destination: ReturnType<typeof createLocalErasureDestination>,
  entries: ErasureEntry[],
  sequence: string,
  coverageAt: string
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
      keyRef: "host-ed25519:test-1",
    },
    world.signing.privateKey
  )
  const envelope = parseErasureEnvelope(signed, world.signing.publicKey, ciphertext)
  return destination.write({ envelope, ciphertext })
}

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
})
