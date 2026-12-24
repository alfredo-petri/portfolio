import { mkdtempSync, readdirSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { inject } from "vitest"

import pg from "pg"

import { closePool, runMigrations } from "@portfolio/db"
import { provisionDatabaseRoles, testRolePasswords } from "../../db/src/roles.ts"
import { createEmptyDatabase, dropDatabase, uniqueTestDatabaseName } from "@portfolio/db/testing"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { PostgresClock } from "./clock.ts"
import type { Durability } from "./durability.ts"
import { createLocalErasureDestination } from "./erasure-destination.ts"
import { generateAgeIdentity, generateEd25519KeyPair } from "./crypto.ts"
import { verifyLocalBackup } from "./local-retention.ts"
import { runPreMigrationGate, type EmptyDatabaseCheck } from "./pre-migration.ts"
import {
  createLegacy042Database,
  simulateDrizzleCommittedBeforeGrants,
  simulateInterruptedFirstMigration,
} from "./testing/legacy.ts"
import { createPgToolWrappers } from "./testing/pg-tools.ts"
import { testDatabaseUrlForRole } from "../../db/src/roles.ts"

const roots: string[] = []
const wrappers: Array<{ cleanup: () => void }> = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  for (const wrapper of wrappers.splice(0)) wrapper.cleanup()
})
const makeRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-ops-gate-"))
  roots.push(root)
  return root
}
const getTools = () => {
  const tools = createPgToolWrappers()
  wrappers.push(tools)
  return tools
}

const CONFIG = { version: 4, sha256: "e".repeat(64), size: "64" }

describe("pre-migration gate (Spec 004, 6.1/6.2, T12)", () => {
  const database = setupTestDatabase()

  const base = async () => {
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    return {
      directory: join(root, "backups"),
      erasureDestination: createLocalErasureDestination(join(root, "erasures")),
      remoteErasureDestination: createLocalErasureDestination(join(root, "r2-erasures")),
      connectionString: database.backupUrl,
      kind: "pre-migration" as const,
      configVersion: CONFIG.version,
      configSha256: CONFIG.sha256,
      configSize: CONFIG.size,
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      signingPublicKey: signing.publicKey,
      keyRef: "host-ed25519:test-1",
      clock: new PostgresClock(database.pool),
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    }
  }

  it("allows migration after a verified local backup and aborts before traffic on migration failure", async () => {
    const options = await base()
    const events: string[] = []
    let trafficSwapped = false
    const deploy = async (migrate: () => Promise<void>) => {
      await runPreMigrationGate({ ...options, migrate })
      trafficSwapped = true
    }
    await deploy(async () => {
      events.push("migrate")
    })
    expect(events).toEqual(["migrate"])
    expect(trafficSwapped).toBe(true)
    trafficSwapped = false
    const backups = readdirSync(options.directory).filter((entry) => !entry.startsWith("."))
    expect(backups).toHaveLength(1)
    await expect(
      verifyLocalBackup({
        directory: join(options.directory, backups[0]!),
        signingPublicKeys: { "host-ed25519:test-1": options.signingPublicKey },
      })
    ).resolves.toMatchObject({ kind: "pre-migration" })

    const failing = await deploy(async () => {
      events.push("migrate-fail")
      throw new Error("migration failed")
    }).catch((error: Error) => error)
    expect(String(failing)).toContain("migration failed")
    expect(events).toEqual(["migrate", "migrate-fail"])
    expect(trafficSwapped).toBe(false)
  })

  it("refuses a non pre-migration kind and a missing erasure destination before migrating", async () => {
    const options = await base()
    let migrated = 0
    const manual = await runPreMigrationGate({
      ...options,
      kind: "manual",
      migrate: async () => {
        migrated += 1
      },
    }).catch((error: Error) => error)
    expect(String(manual)).toMatch(/pre-migration/)
    expect(migrated).toBe(0)
    const noDestination = await runPreMigrationGate({
      ...options,
      erasureDestination: undefined as never,
      migrate: async () => {
        migrated += 1
      },
    }).catch((error: Error) => error)
    expect(String(noDestination)).toMatch(/erasure destination is required/)
    expect(migrated).toBe(0)
    const noRemote = await runPreMigrationGate({
      ...options,
      remoteErasureDestination: undefined as never,
      migrate: async () => {
        migrated += 1
      },
    }).catch((error: Error) => error)
    expect(String(noRemote)).toMatch(/R2 erasure destination is required/)
    expect(migrated).toBe(0)
    expect(
      existsSync(options.directory)
        ? readdirSync(options.directory).filter((entry) => !entry.startsWith("."))
        : []
    ).toEqual([])
  })

  it("blocks migration when the backup or the post-snapshot erasure export fails", async () => {
    const options = await base()
    let migrated = 0
    const exportFailure = await runPreMigrationGate({
      ...options,
      erasureDestination: {
        write: async () => {
          throw new Error("erasure export failed")
        },
        read: async () => ({ envelope: {}, ciphertext: new Uint8Array() }),
      },
      migrate: async () => {
        migrated += 1
      },
    }).catch((error: Error) => error)
    expect(String(exportFailure)).toContain("erasure export failed")
    expect(migrated).toBe(0)
    expect(
      existsSync(options.directory)
        ? readdirSync(options.directory).filter((n) => n !== ".tmp")
        : []
    ).toEqual([])

    const root = makeRoot()
    const failingRestore = join(root, "pg_restore")
    const { writeFileSync } = await import("node:fs")
    writeFileSync(failingRestore, "#!/bin/sh\nexit 1\n", { mode: 0o700 })
    const backupFailure = await runPreMigrationGate({
      ...options,
      pgRestoreBinary: failingRestore,
      migrate: async () => {
        migrated += 1
      },
    }).catch((error: Error) => error)
    expect(String(backupFailure)).toMatch(/dump verification failed/)
    expect(migrated).toBe(0)
    expect(readdirSync(options.directory).filter((n) => n !== ".tmp")).toEqual([])
  })

  it("blocks migration when the R2 erasure destination fails after the snapshot", async () => {
    const options = await base()
    let migrated = 0
    const r2Failure = await runPreMigrationGate({
      ...options,
      remoteErasureDestination: {
        write: async () => {
          throw new Error("r2 erasure export failed")
        },
        read: async () => ({ envelope: {}, ciphertext: new Uint8Array() }),
      },
      migrate: async () => {
        migrated += 1
      },
    }).catch((error: Error) => error)
    expect(String(r2Failure)).toContain("r2 erasure export failed")
    expect(migrated).toBe(0)
    expect(readdirSync(options.directory).filter((entry) => !entry.startsWith("."))).toHaveLength(0)
  })

  it("skips only the empty-database first deploy with recorded evidence and backs up later deploys", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_empty_gate")
    const migrationUrl = await createEmptyDatabase(adminUrl, name)
    const backupUrl = testDatabaseUrlForRole(adminUrl, name, "backup")
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const directory = join(root, "backups")
    const checks: EmptyDatabaseCheck[] = []
    let migrated = 0
    try {
      const options = {
        connectionString: backupUrl,
        directory,
        erasureDestination: createLocalErasureDestination(join(root, "empty-erasures")),
        remoteErasureDestination: createLocalErasureDestination(join(root, "empty-r2-erasures")),
        kind: "pre-migration" as const,
        configVersion: CONFIG.version,
        configSha256: CONFIG.sha256,
        configSize: CONFIG.size,
        ageRecipient: age.recipient,
        signingPrivateKey: signing.privateKey,
        keyRef: "host-ed25519:test-1",
        clock: new PostgresClock(database.pool),
        pgDumpBinary: tools.pgDump,
        pgRestoreBinary: tools.pgRestore,
        recordEmptyDatabase: async (evidence: EmptyDatabaseCheck) => {
          checks.push(evidence)
        },
      }
      const first = await runPreMigrationGate({
        ...options,
        migrate: async () => {
          migrated += 1
          await runMigrations(migrationUrl)
        },
      })
      expect(first.emptyCheck).toMatchObject({ kind: "empty-database" })
      expect(first.backup).toBeNull()
      expect(migrated).toBe(1)
      expect(checks).toHaveLength(1)
      expect(existsSync(directory)).toBe(false)

      const second = await runPreMigrationGate({
        ...options,
        migrate: async () => {
          migrated += 1
        },
      })
      expect(second.emptyCheck).toBeNull()
      expect(second.backup).not.toBeNull()
      expect(migrated).toBe(2)
      expect(checks).toHaveLength(1)
      await expect(
        verifyLocalBackup({
          directory: second.backup!.backupDirectory,
          signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
        })
      ).resolves.toMatchObject({ kind: "pre-migration" })
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })
  it("runs the pre-migration gate on a real 0.4.2 database with backup access from provisioning alone", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_legacy_gate")
    const { migrationUrl, backupUrl } = await createLegacy042Database(adminUrl, name)
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const directory = join(root, "backups")
    const destination = createLocalErasureDestination(join(root, "erasures"))
    const remoteDestination = createLocalErasureDestination(join(root, "r2-erasures"))
    const pool = new pg.Pool({ connectionString: migrationUrl, max: 1 })
    try {
      const organizationId = "0190d5a0-0000-7000-8000-00000000c001"
      await pool.query("insert into app.organization (id, name) values ($1, 'Legacy Gate')", [
        organizationId,
      ])
      await pool.query(
        `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
            idempotency_key, request_hash, status, created_at)
          values ($1, '0190d5a0-0000-7000-8000-00000000c002', 'user:owner', 'contact-message.erase',
            'contact-message', '0190d5a0-0000-7000-8000-00000000c003',
            '0190d5a0-0000-7000-8000-00000000c004', 'hash', 'pending', now())`,
        [organizationId]
      )
      let migrated = 0
      const result = await runPreMigrationGate({
        connectionString: backupUrl,
        directory,
        kind: "pre-migration",
        configVersion: CONFIG.version,
        configSha256: CONFIG.sha256,
        configSize: CONFIG.size,
        ageRecipient: age.recipient,
        signingPrivateKey: signing.privateKey,
        keyRef: "host-ed25519:test-1",
        clock: new PostgresClock(pool),
        erasureDestination: destination,
        remoteErasureDestination: remoteDestination,
        pgDumpBinary: tools.pgDump,
        pgRestoreBinary: tools.pgRestore,
        migrate: async () => {
          migrated += 1
          await runMigrations(migrationUrl)
        },
      })
      expect(migrated).toBe(1)
      expect(result.backup?.manifest.erasureSequence).toBe("0")
      const keys = readdirSync(join(root, "erasures"))
      expect(keys).toHaveLength(1)
      expect(readdirSync(join(root, "r2-erasures"))).toHaveLength(1)
      await expect(
        verifyLocalBackup({
          directory: result.backup!.backupDirectory,
          signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
        })
      ).resolves.toMatchObject({ kind: "pre-migration", erasureSequence: "0" })
    } finally {
      await closePool(pool).catch(() => false)
      await dropDatabase(adminUrl, name)
    }
  })

  it("recognises an interrupted first migration as empty and migrates on retry", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_interrupted_gate")
    const migrationUrl = await createEmptyDatabase(adminUrl, name)
    const backupUrl = testDatabaseUrlForRole(adminUrl, name, "backup")
    await simulateInterruptedFirstMigration(adminUrl, name, migrationUrl)
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const checks: EmptyDatabaseCheck[] = []
    try {
      let migrated = 0
      const result = await runPreMigrationGate({
        connectionString: backupUrl,
        directory: join(root, "backups"),
        kind: "pre-migration",
        configVersion: CONFIG.version,
        configSha256: CONFIG.sha256,
        configSize: CONFIG.size,
        ageRecipient: age.recipient,
        signingPrivateKey: signing.privateKey,
        keyRef: "host-ed25519:test-1",
        clock: new PostgresClock(database.pool),
        erasureDestination: createLocalErasureDestination(join(root, "erasures")),
        remoteErasureDestination: createLocalErasureDestination(join(root, "r2-erasures")),
        pgDumpBinary: tools.pgDump,
        pgRestoreBinary: tools.pgRestore,
        recordEmptyDatabase: async (evidence) => {
          checks.push(evidence)
        },
        migrate: async () => {
          migrated += 1
          await runMigrations(migrationUrl)
        },
      })
      expect(result.emptyCheck).toMatchObject({ kind: "empty-database" })
      expect(result.backup).toBeNull()
      expect(migrated).toBe(1)
      expect(checks).toHaveLength(1)
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })
  it("recovers from a first migration committed before grants.sql by re-running provision-roles", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_partial_migration")
    const { migrationUrl, backupUrl } = await simulateDrizzleCommittedBeforeGrants(adminUrl, name)
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const directory = join(root, "backups")
    const destination = createLocalErasureDestination(join(root, "erasures"))
    const remoteDestination = createLocalErasureDestination(join(root, "r2-erasures"))
    const options = {
      connectionString: backupUrl,
      directory,
      kind: "pre-migration" as const,
      configVersion: CONFIG.version,
      configSha256: CONFIG.sha256,
      configSize: CONFIG.size,
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: "host-ed25519:test-1",
      clock: new PostgresClock(database.pool),
      erasureDestination: destination,
      remoteErasureDestination: remoteDestination,
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    }
    try {
      let migrated = 0
      const blocked = await runPreMigrationGate({
        ...options,
        migrate: async () => {
          migrated += 1
        },
      }).catch((error: Error) => error)
      expect(String(blocked)).toMatch(/db:provision-roles/)
      expect(migrated).toBe(0)

      const adminForDb = new URL(adminUrl)
      adminForDb.pathname = `/${name}`
      await provisionDatabaseRoles(adminForDb.toString(), testRolePasswords(adminUrl))
      const recovered = await runPreMigrationGate({
        ...options,
        migrate: async () => {
          migrated += 1
          await runMigrations(migrationUrl)
        },
      })
      expect(migrated).toBe(1)
      expect(recovered.backup).not.toBeNull()
      await expect(
        verifyLocalBackup({
          directory: recovered.backup!.backupDirectory,
          signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
        })
      ).resolves.toMatchObject({ kind: "pre-migration" })
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })

  it("fails closed when an unreadable drizzle migration table may contain rows", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_unreadable_migrations")
    const migrationUrl = await createEmptyDatabase(adminUrl, name)
    const backupUrl = testDatabaseUrlForRole(adminUrl, name, "backup")
    const pool = new pg.Pool({ connectionString: migrationUrl, max: 1 })
    try {
      await pool.query(`
        create schema drizzle;
        create table drizzle.__drizzle_migrations (
          id serial primary key, hash text not null, created_at bigint
        );
        insert into drizzle.__drizzle_migrations (hash, created_at) values ('registered', 1);
      `)
      let migrated = 0
      const error = await runPreMigrationGate({
        connectionString: backupUrl,
        directory: join(makeRoot(), "backups"),
        kind: "pre-migration",
        configVersion: CONFIG.version,
        configSha256: CONFIG.sha256,
        configSize: CONFIG.size,
        ageRecipient: (await generateAgeIdentity()).recipient,
        signingPrivateKey: generateEd25519KeyPair().privateKey,
        keyRef: "host-ed25519:test-1",
        clock: new PostgresClock(database.pool),
        erasureDestination: createLocalErasureDestination(join(makeRoot(), "erasures")),
        remoteErasureDestination: createLocalErasureDestination(join(makeRoot(), "r2-erasures")),
        migrate: async () => {
          migrated += 1
        },
      }).catch((failure: Error) => failure)
      expect(String(error)).toMatch(/unreadable|empty database/)
      expect(migrated).toBe(0)
    } finally {
      await closePool(pool).catch(() => false)
      await dropDatabase(adminUrl, name)
    }
  })
  it("flushes files and directories before migrate and aborts on a durability failure", async () => {
    const options = await base()
    const steps: string[] = []
    const recording: Durability = {
      syncFile: (path) => steps.push(`file:${basename(path)}`),
      syncDirectory: (path) => steps.push(`dir:${path}`),
    }
    const destinationDirectory = join(makeRoot(), "recorded-erasures")
    const remoteDirectory = join(makeRoot(), "recorded-r2-erasures")
    const result = await runPreMigrationGate({
      ...options,
      durability: recording,
      erasureDestination: createLocalErasureDestination(destinationDirectory, recording),
      remoteErasureDestination: createLocalErasureDestination(remoteDirectory),
      migrate: async () => {
        steps.push("migrate")
      },
    })
    expect(result.backup).not.toBeNull()
    const migrateIndex = steps.indexOf("migrate")
    expect(migrateIndex).toBeGreaterThan(0)
    for (const file of [
      "file:envelope.json",
      "file:ciphertext.age",
      "file:database.dump.age",
      "file:baseline.json.age",
      "file:backup-manifest.json",
    ]) {
      const index = steps.indexOf(file)
      expect(index, file).toBeGreaterThan(-1)
      expect(index, file).toBeLessThan(migrateIndex)
    }
    expect(steps.indexOf(`dir:${destinationDirectory}`)).toBeLessThan(migrateIndex)
    const destinationTargetDir = steps.find(
      (step) => step.startsWith("dir:") && step.includes(`${destinationDirectory}/`)
    )
    expect(destinationTargetDir).toBeDefined()
    expect(steps.indexOf("file:envelope.json")).toBeLessThan(steps.indexOf(destinationTargetDir!))
    expect(steps.indexOf(destinationTargetDir!)).toBeLessThan(
      steps.indexOf(`dir:${destinationDirectory}`)
    )
    const stagingDir = steps.find(
      (step) => step.startsWith("dir:") && step.includes("/.tmp/portfolio-backup-")
    )
    expect(stagingDir).toBeDefined()
    expect(steps.indexOf("file:backup-manifest.json")).toBeLessThan(steps.indexOf(stagingDir!))
    expect(steps.indexOf(stagingDir!)).toBeLessThan(steps.indexOf(`dir:${options.directory}`))
    expect(steps.indexOf(`dir:${options.directory}`)).toBeLessThan(migrateIndex)
    for (let i = 1; i < steps.length; i += 1) {
      // The final parent-directory flush is the last durability action before migrate.
      if (steps[i] === "migrate") expect(steps[i - 1]).toMatch(/^dir:/)
    }

    for (const failure of ["file", "directory"] as const) {
      const faultRoot = makeRoot()
      const directory = join(faultRoot, "fault-backups")
      const destinationDir = join(faultRoot, "fault-erasures")
      const failing: Durability = {
        syncFile: (path) => {
          if (failure === "file" && basename(path) === "backup-manifest.json") {
            throw new Error("injected file sync failure")
          }
        },
        syncDirectory: (path) => {
          if (failure === "directory" && path === directory) {
            throw new Error("injected directory sync failure")
          }
        },
      }
      let migrated = 0
      const error = await runPreMigrationGate({
        ...options,
        directory,
        durability: failing,
        erasureDestination: createLocalErasureDestination(destinationDir, failing),
        remoteErasureDestination: createLocalErasureDestination(
          join(faultRoot, "fault-r2-erasures")
        ),
        migrate: async () => {
          migrated += 1
        },
      }).catch((failureValue: Error) => failureValue)
      expect(String(error)).toMatch(new RegExp(`injected ${failure} sync failure`))
      expect(migrated).toBe(0)
      expect(
        existsSync(directory) ? readdirSync(directory).filter((e) => !e.startsWith(".")) : []
      ).toEqual([])
      expect(existsSync(join(directory, ".operation.lock"))).toBe(false)
    }
  })
})
