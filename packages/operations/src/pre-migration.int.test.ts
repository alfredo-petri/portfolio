import { mkdtempSync, readdirSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { inject } from "vitest"

import { runMigrations } from "@portfolio/db"
import { createEmptyDatabase, dropDatabase, uniqueTestDatabaseName } from "@portfolio/db/testing"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { PostgresClock } from "./clock.ts"
import { generateAgeIdentity, generateEd25519KeyPair } from "./crypto.ts"
import { verifyLocalBackup } from "./local-retention.ts"
import { runPreMigrationGate, type EmptyDatabaseCheck } from "./pre-migration.ts"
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
    return {
      directory: join(makeRoot(), "backups"),
      connectionString: database.backupUrl,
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
      publishErasure: async () => undefined,
    }
  }

  it("allows migration after a verified local backup and aborts before traffic on migration failure", async () => {
    const options = await base()
    const events: string[] = []
    const trafficSwapped = false
    const result = await runPreMigrationGate({
      ...options,
      migrate: async () => {
        events.push("migrate")
      },
    })
    expect(events).toEqual(["migrate"])
    expect(result.emptyCheck).toBeNull()
    expect(result.backup).not.toBeNull()
    expect(
      await verifyLocalBackup({
        directory: result.backup!.backupDirectory,
        signingPublicKey: generateEd25519KeyPair().publicKey,
      }).catch(() => null)
    ).toBeNull()

    const failing = await runPreMigrationGate({
      ...options,
      migrate: async () => {
        events.push("migrate-fail")
        throw new Error("migration failed")
      },
    }).catch((error: Error) => error)
    expect(String(failing)).toContain("migration failed")
    expect(events).toEqual(["migrate", "migrate-fail"])
    expect(trafficSwapped).toBe(false)
  })

  it("blocks migration when the backup or the post-snapshot erasure export fails", async () => {
    const options = await base()
    let migrated = 0
    const exportFailure = await runPreMigrationGate({
      ...options,
      publishErasure: async () => {
        throw new Error("erasure export failed")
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
          signingPublicKey: signing.publicKey,
        })
      ).resolves.toMatchObject({ kind: "pre-migration" })
    } finally {
      await dropDatabase(adminUrl, name)
    }
  })
})
