import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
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
import { encryptAge, generateAgeIdentity, generateEd25519KeyPair } from "./crypto.ts"
import { createLocalErasureDestination } from "./erasure-destination.ts"
import { exportErasureBatch } from "./erasure-export.ts"
import { createLocalBackup } from "./local-backup.ts"
import {
  restoreIsolatedDatabase,
  validateRestorationBundle,
  type RestorationBundleOptions,
} from "./restoration.ts"
import { createPgToolWrappers } from "./testing/pg-tools.ts"

const roots: string[] = []
const wrappers: Array<{ cleanup: () => void }> = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  for (const wrapper of wrappers.splice(0)) wrapper.cleanup()
})
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-restoration-"))
  roots.push(root)
  return root
}
const getTools = () => {
  const tools = createPgToolWrappers()
  wrappers.push(tools)
  return tools
}
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

const writePrivateFile = (path: string, data: Uint8Array | string): void => {
  writeFileSync(path, data, { mode: 0o600 })
}

const configPackage = async (
  directory: string,
  recipient: string,
  version: number,
  secrets: Record<string, string>
) => {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const ciphertext = await encryptAge(
    new TextEncoder().encode(
      JSON.stringify({
        version,
        secrets,
        signingPublicKeys: { "host-ed25519:test-1": "public" },
      })
    ),
    recipient
  )
  writePrivateFile(join(directory, `config-v${version}.json.enc`), ciphertext)
  return {
    version,
    sha256: sha256(ciphertext),
    size: String(ciphertext.byteLength),
  }
}

const sourceRegistry = async (
  pool: pg.Pool,
  organizationId: string,
  operationId: string
): Promise<{ state: string; sequence: string }> => {
  const { rows } = await pool.query<{ state: string; sequence: string }>(
    "select state, sequence::text as sequence from app.erasure_registry where organization_id = $1 and operation_id = $2",
    [organizationId, operationId]
  )
  if (!rows[0]) throw new Error("missing source erasure registry entry")
  return rows[0]
}

describe("isolated restoration (Spec 004, 8.1/8.2, T31/T41)", () => {
  const database = setupTestDatabase()

  it("keeps a denied batch over a pending snapshot and discards dead letters (case a)", async () => {
    const organizationId = await database.createOrganization()
    const ownerGrantId = randomUUID()
    const messageId = randomUUID()
    const operationId = randomUUID()
    await database.pool.query(
      `insert into app.contact_message
         (organization_id, id, locale, name, email, message, received_at)
       values ($1, $2, 'en', 'Synthetic Person', 'person@example.com', 'Keep me intact',
               '2026-12-24T09:00:00Z')`,
      [organizationId, messageId]
    )
    await database.pool.query(
      `insert into app.operation
         (organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key,
          request_hash, status, response, created_at)
       values ($1, $2, 'user:example-owner', 'contact-message.erase', 'contact-message', $3,
               $4, 'hash', 'pending', '{"statusCode":202}'::jsonb, '2026-12-24T09:01:00Z')`,
      [organizationId, operationId, messageId, randomUUID()]
    )
    const jobdata = JSON.stringify({ organizationId, operationId, messageId })
    await database.pool.query(
      `insert into pgboss.job (name, data) values
         ('contact.erase', $1::jsonb), ('contact.erase.dead', $1::jsonb)`,
      [jobdata]
    )
    await database.pool.query(
      `insert into app.access_grant (organization_id, id, user_id, role, granted_by)
       values ($1, $2, 'example-owner', 'owner', 'bootstrap')`,
      [organizationId, ownerGrantId]
    )
    await database.pool.query(
      `insert into auth.user (id, name, email, email_verified)
       values ('synthetic-user', 'Synthetic Owner', 'owner@example.com', true)`
    )
    await database.pool.query(
      `insert into auth.session (id, expires_at, token, user_id)
       values ('synthetic-session', '2027-01-01T00:00:00Z', 'synthetic-token', 'synthetic-user')`
    )
    await database.pool.query(
      `insert into auth.account (id, account_id, provider_id, user_id, access_token, refresh_token, id_token)
       values ('synthetic-account', 'synthetic-0001', 'github', 'synthetic-user',
               'access-token', 'refresh-token', 'id-token')`
    )
    await database.pool.query(
      `insert into auth.verification (id, identifier, value, expires_at)
       values ('synthetic-verification', 'identifier', 'value', '2027-01-01T00:00:00Z')`
    )

    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const backups = join(root, "backups")
    const erasures = join(root, "erasures")
    const configs = join(root, "config")
    const destination = createLocalErasureDestination(erasures)
    const clock = new ManualClock("2026-12-24T10:00:00.000Z")
    const v4 = await configPackage(configs, age.recipient, 4, {
      BETTER_AUTH_SECRET: "v4-secret-value-000000000000000000",
    })
    const backup = await createLocalBackup({
      connectionString: database.backupUrl,
      directory: backups,
      kind: "manual",
      configVersion: 4,
      configSha256: v4.sha256,
      configSize: v4.size,
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: "host-ed25519:test-1",
      clock,
      erasureDestination: destination,
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    })
    expect(backup.manifest.erasureSequence).toBe(
      (await sourceRegistry(database.pool, organizationId, operationId)).sequence
    )

    // After the snapshot the grant was revoked and the worker denied the request.
    clock.set("2026-12-24T10:05:00.000Z")
    await database.pool.query(
      `update app.operation
          set status = 'denied', result = '{"reason":"grant_revoked"}'::jsonb,
              completed_at = clock_timestamp()
        where organization_id = $1 and id = $2`,
      [organizationId, operationId]
    )
    expect((await sourceRegistry(database.pool, organizationId, operationId)).state).toBe("denied")

    const adminUrl = inject("adminDatabaseUrl")
    const targetName = uniqueTestDatabaseName("portfolio_test_restore_a")
    const targetUrl = await createEmptyDatabase(adminUrl, targetName)
    const { rows: hashRows } = await database.pool.query<{ hash: string }>(
      "select md5(string_agg(hash, ',' order by id)) as hash from drizzle.__drizzle_migrations"
    )
    const expectedMigrationsHash = hashRows[0]!.hash
    const stoppedAt = new Date("2026-12-24T10:10:00.000Z")
    const events: string[] = []
    const bundle: RestorationBundleOptions = {
      backupDirectory: backup.backupDirectory,
      signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
      ageIdentity: age.identity,
      clock,
      config: {
        directory: configs,
        inventory: {
          activeVersion: 4,
          minimumVersion: 4,
          packages: { "4": { sha256: v4.sha256, size: v4.size } },
        },
      },
      erasureSources: [{ kind: "erasures", destination }],
      maxCoverageGapMs: 24 * 60 * 60 * 1000,
      source: {
        kind: "available",
        stoppedAt,
        destination,
        exportFinal: async () => {
          events.push("final-export")
          clock.set("2026-12-24T10:11:00.000Z")
          return exportErasureBatch({
            connectionString: database.backupUrl,
            clock,
            ageRecipient: age.recipient,
            signingPrivateKey: signing.privateKey,
            keyRef: "host-ed25519:test-1",
            snapshotAt: new Date(backup.manifest.snapshotAt),
          })
        },
      },
      authorization: {
        ownerConfirmation: {
          kind: "restoration",
          owner: "Synthetic Owner",
          backupId: backup.manifest.id,
          confirmedAt: "2026-12-24T09:59:00.000Z",
        },
        window: { from: "2026-12-24T09:00:00.000Z", to: "2026-12-24T12:00:00.000Z" },
      },
      preserveCurrentState: async () => {
        events.push("preserve")
      },
    }
    try {
      const result = await restoreIsolatedDatabase({
        bundle,
        incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
        target: {
          connectionString: targetUrl,
          expectedMigrationsHash,
          migrate: (url) => runMigrations(url),
          pgRestoreBinary: tools.pgRestore,
          tempRoot: join(root, "tmp"),
          bootstrapOwner: async () => {
            const pool = new pg.Pool({ connectionString: targetUrl, max: 1 })
            listenPoolErrors(pool, () => undefined)
            try {
              await bootstrapOwner(createDatabase({ client: pool }), {
                organizationId,
                organizationName: "Synthetic Organization",
                email: "owner@example.com",
                name: "Synthetic Owner",
              })
            } finally {
              await closePool(pool).catch(() => false)
            }
          },
        },
      })
      expect(events).toEqual(["preserve", "final-export"])
      expect(result.manifestId).toBe(backup.manifest.id)
      expect(result.activeConfig.version).toBe(4)
      expect(result.coverage.totalLossException).toBe(false)

      const target = new pg.Pool({ connectionString: targetUrl, max: 2 })
      listenPoolErrors(target, () => undefined)
      try {
        const state = await target.query(
          `select
             (select name from app.contact_message where id = $2) as name,
             (select erased_at from app.contact_message where id = $2) as erased_at,
             (select status from app.operation where id = $1) as status,
             (select result from app.operation where id = $1) as result,
             (select state from app.erasure_registry where operation_id = $1) as registered,
             (select count(*)::int from pgboss.job where name = 'contact.erase'
                and data->>'operationId' = $1::text) as live_jobs,
             (select count(*)::int from pgboss.job where name = 'contact.erase.dead'
                and data->>'operationId' = $1::text) as dead_jobs,
             (select json_agg(json_build_array(decision, reason)) from app.audit_entry
                where operation_id = $1 and action = 'contact-message.erase') as audit,
             (select count(*)::int from auth.session) as sessions,
             (select count(*)::int from auth.verification) as verifications,
             (select access_token is null and refresh_token is null and id_token is null
                from auth.account where id = 'synthetic-account') as tokens_cleared,
             (select revoked_at is not null from app.access_grant where id = $3) as old_grant_revoked,
             (select count(*)::int from app.access_grant where organization_id = $4
                and role = 'owner' and revoked_at is null) as active_owners`,
          [operationId, messageId, ownerGrantId, organizationId]
        )
        expect(state.rows).toEqual([
          {
            name: "Synthetic Person",
            erased_at: null,
            status: "denied",
            result: { reason: "denied" },
            registered: "denied",
            live_jobs: 0,
            dead_jobs: 0,
            audit: [["denied", "denied"]],
            sessions: 0,
            verifications: 0,
            tokens_cleared: true,
            old_grant_revoked: true,
            active_owners: 1,
          },
        ])
        const sequence = await target.query<{ max: string }>(
          "select coalesce(max(sequence), 0)::text as max from app.erasure_registry"
        )
        expect(BigInt(sequence.rows[0]!.max)).toBeGreaterThanOrEqual(
          BigInt(backup.manifest.erasureSequence)
        )
      } finally {
        await closePool(target).catch(() => false)
      }
    } finally {
      await dropDatabase(adminUrl, targetName)
    }
  })
})
