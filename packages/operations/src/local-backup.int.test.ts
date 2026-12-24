import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import pg from "pg"
import { afterEach, describe, expect, it } from "vitest"

import { closePool, listenPoolErrors } from "@portfolio/db"
import { cloneDatabase, dropDatabase, uniqueTestDatabaseName } from "@portfolio/db/testing"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { inject } from "vitest"

import { PostgresClock } from "./clock.ts"
import { decryptAge, generateAgeIdentity, generateEd25519KeyPair } from "./crypto.ts"
import { createLocalBackup } from "./local-backup.ts"
import { markDeployValidated, markObservationClosed, verifyLocalBackup } from "./local-retention.ts"
import { decryptErasureBatch } from "./erasure-export.ts"
import { parseBaseline, parseErasureEnvelope, verifyErasureEnvelope } from "./formats.ts"
import { createPgToolWrappers } from "./testing/pg-tools.ts"
import { testDatabaseUrlForRole } from "../../db/src/roles.ts"

const roots: string[] = []
const wrappers: Array<{ cleanup: () => void }> = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  for (const wrapper of wrappers.splice(0)) wrapper.cleanup()
})
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-ops-local-backup-"))
  roots.push(root)
  return root
}
const getTools = () => {
  const tools = createPgToolWrappers()
  wrappers.push(tools)
  return tools
}

const insertErasure = async (
  pool: pg.Pool,
  organizationId: string,
  status: "pending" | "succeeded" | "failed"
): Promise<{ operationId: string; messageId: string }> => {
  const operationId = randomUUID()
  const messageId = randomUUID()
  await pool.query(
    `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
        idempotency_key, request_hash, status, created_at, completed_at)
      values ($1, $2, 'user:owner', 'contact-message.erase', 'contact-message', $3, $4, 'hash', $5,
        now(), case when $5 = 'pending' then null else now() end)`,
    [organizationId, operationId, messageId, randomUUID(), status]
  )
  return { operationId, messageId }
}

const filesContaining = (root: string, needle: string): string[] => {
  if (!existsSync(root)) return []
  const found: string[] = []
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name)
      if (entry.isDirectory()) walk(child)
      else if (readFileSync(child).includes(needle)) found.push(child)
    }
  }
  walk(root)
  return found
}

const CONFIG = { version: 4, sha256: "d".repeat(64), size: "128" }

describe("local backup (Spec 004, 6.2, 8.1, T12/T13)", () => {
  const database = setupTestDatabase()

  it("creates a verified local set with signed manifest, age ciphertexts and mandatory erasure export", async () => {
    const organizationId = await database.createOrganization()
    const erasure = await insertErasure(database.pool, organizationId, "pending")
    await database.pool.query(
      `insert into app.contact_rate_limit (client_key, hits, expires_at)
        values (repeat('c', 64), 1, now() + interval '10 minutes')`
    )
    await database.pool.query(
      `insert into app.contact_message (organization_id, id, locale, name, email, message, received_at)
        values ($1, $2, 'en', 'Synthetic Person', 'person@example.com', 'Synthetic message body',
          '2026-12-23T10:00:00Z')`,
      [organizationId, randomUUID()]
    )
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const directory = join(root, "backups")
    const published: Array<{ envelope: unknown; ciphertext: Uint8Array }> = []

    const result = await createLocalBackup({
      connectionString: database.backupUrl,
      directory,
      kind: "manual",
      configVersion: CONFIG.version,
      configSha256: CONFIG.sha256,
      configSize: CONFIG.size,
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: "host-ed25519:test-1",
      clock: new PostgresClock(database.pool),
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
      publishErasure: async (batch) => {
        published.push({ envelope: batch.envelope, ciphertext: batch.ciphertext })
      },
    })

    expect(result.manifest.kind).toBe("manual")
    expect(result.manifest.configVersion).toBe(4)
    expect(result.manifest.configSha256).toBe(CONFIG.sha256)
    expect(result.manifest.configSize).toBe("128")
    expect(result.manifest.keyRef).toBe("host-ed25519:test-1")
    expect(Date.parse(result.manifest.snapshotAt)).toBeGreaterThan(Date.now() - 10_000)
    expect(statSync(directory).mode & 0o777).toBe(0o700)
    expect(statSync(result.backupDirectory).mode & 0o777).toBe(0o700)
    expect(readdirSync(result.backupDirectory).sort()).toEqual([
      "backup-manifest.json",
      "baseline.json.age",
      "database.dump.age",
    ])
    for (const name of readdirSync(result.backupDirectory)) {
      expect(statSync(join(result.backupDirectory, name)).mode & 0o077).toBe(0)
    }
    const temp = join(directory, ".tmp")
    if (existsSync(temp)) expect(readdirSync(temp)).toEqual([])
    expect(
      await verifyLocalBackup({
        directory: result.backupDirectory,
        signingPublicKey: signing.publicKey,
      })
    ).toEqual(result.manifest)

    const dumpCiphertext = readFileSync(join(result.backupDirectory, "database.dump.age"))
    expect(dumpCiphertext.toString("utf8", 0, 19)).toContain("age-encryption.org/")
    expect(dumpCiphertext.toString("utf8")).not.toContain("Synthetic message body")
    const dump = await decryptAge(dumpCiphertext, age.identity)
    expect(Buffer.from(dump).toString("utf8", 0, 5)).toBe("PGDMP")

    const baselineCiphertext = readFileSync(join(result.backupDirectory, "baseline.json.age"))
    const baseline = parseBaseline(
      JSON.parse(Buffer.from(await decryptAge(baselineCiphertext, age.identity)).toString("utf8"))
    )
    expect(baseline.snapshotAt).toBe(result.manifest.snapshotAt)
    expect(baseline.erasureSequence).toBe(result.manifest.erasureSequence)
    expect(baseline.counts["app.organization"]).toBe("1")
    expect(baseline.counts["app.contact_message"]).toBe("1")
    expect(baseline.counts["app.operation"]).toBe("1")
    expect(baseline.counts["app.erasure_registry"]).toBe("1")
    expect(baseline.counts["auth.user"]).toBe("0")
    expect(baseline.counts["pgboss.queue"]).toMatch(/^[1-9][0-9]*$/)
    expect(Object.hasOwn(baseline.counts, "app.contact_rate_limit")).toBe(false)
    expect(baseline.migrationsHash).toMatch(/^[0-9a-f]{32}$/)
    expect(baseline.dump).toMatchObject({
      sha256: result.manifest.files.dump.sha256,
      size: result.manifest.files.dump.size,
    })
    expect(result.manifest.files.dump.sha256).toBe(
      createHash("sha256").update(dumpCiphertext).digest("hex")
    )
    expect(result.manifest.files.baseline.sha256).toBe(
      createHash("sha256").update(baselineCiphertext).digest("hex")
    )

    expect(published).toHaveLength(1)
    const batch = published[0]!
    expect(verifyErasureEnvelope(batch.envelope, signing.publicKey, batch.ciphertext)).toBe(true)
    const parsedEnvelope = parseErasureEnvelope(batch.envelope, signing.publicKey, batch.ciphertext)
    expect(parsedEnvelope.sequence).toBe(result.manifest.erasureSequence)
    expect(Date.parse(parsedEnvelope.coverageAt)).toBeGreaterThanOrEqual(
      Date.parse(result.manifest.snapshotAt)
    )
    const entries = await decryptErasureBatch({
      envelope: parsedEnvelope,
      ciphertext: batch.ciphertext,
      ageIdentity: age.identity,
      signingPublicKey: signing.publicKey,
    })
    expect(entries).toContainEqual(
      expect.objectContaining({
        operationId: erasure.operationId,
        messageId: erasure.messageId,
        state: "pending",
      })
    )
  })

  it("does not publish a manifest when the erasure export or dump verification fails, and leaves no residue", async () => {
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const directory = join(root, "backups")
    const baseOptions = {
      connectionString: database.backupUrl,
      directory,
      kind: "manual" as const,
      configVersion: CONFIG.version,
      configSha256: CONFIG.sha256,
      configSize: CONFIG.size,
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: "host-ed25519:test-1",
      clock: new PostgresClock(database.pool),
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    }

    const exportError = await createLocalBackup({
      ...baseOptions,
      publishErasure: async () => {
        throw new Error("export publish failed")
      },
    }).catch((error: Error) => error)
    expect(String(exportError)).toContain("export publish failed")
    expect(existsSync(directory) ? readdirSync(directory) : []).not.toContain(
      expect.stringMatching(/^2026|^[A-Za-z0-9-]{20,}$/)
    )
    expect(existsSync(join(directory, ".tmp")) ? readdirSync(join(directory, ".tmp")) : []).toEqual(
      []
    )

    const failingRestore = join(root, "pg_restore")
    writeFileSync(failingRestore, "#!/bin/sh\nexit 1\n", { mode: 0o700 })
    const dumpError = await createLocalBackup({
      ...baseOptions,
      pgRestoreBinary: failingRestore,
    }).catch((error: Error) => error)
    expect(String(dumpError)).toMatch(/dump verification failed/)
    const entriesAfterDump = readdirSync(directory).filter((entry) => entry !== ".tmp")
    expect(entriesAfterDump).toEqual([])
    expect(readdirSync(join(directory, ".tmp"))).toEqual([])

    // An invalid recipient fails the mandatory export before any manifest is generated.
    const invalidRecipient = await createLocalBackup({
      ...baseOptions,
      ageRecipient: "not-a-recipient",
    }).catch((error: Error) => error)
    expect(String(invalidRecipient)).toMatch(/age encryption failed/)
    expect(readdirSync(directory).filter((entry) => entry !== ".tmp")).toEqual([])
    expect(readdirSync(join(directory, ".tmp"))).toEqual([])
  })

  it("exports a legacy 0.4.2 database with sequence 0 in a new transaction after the snapshot", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const template = inject("templateDatabase")
    const name = uniqueTestDatabaseName("portfolio_test_legacy_backup")
    const migrationUrl = await cloneDatabase(adminUrl, template, name)
    const backupUrl = testDatabaseUrlForRole(adminUrl, name, "backup")
    const pool = new pg.Pool({ connectionString: migrationUrl, max: 2 })
    listenPoolErrors(pool, () => undefined)
    const tools = getTools()
    try {
      await pool.query(`
        drop trigger register_erasure on app.operation;
        drop function app.register_erasure();
        drop table app.erasure_registry;
        drop sequence app.erasure_registry_sequence;
      `)
      const organizationId = randomUUID()
      await pool.query("insert into app.organization (id, name) values ($1, 'Legacy')", [
        organizationId,
      ])
      const pending = await insertErasure(pool, organizationId, "pending")
      const failed = await insertErasure(pool, organizationId, "failed")
      const age = await generateAgeIdentity()
      const signing = generateEd25519KeyPair()
      const root = makeRoot()
      const published: Array<{ envelope: unknown; ciphertext: Uint8Array }> = []

      const created = await createLocalBackup({
        connectionString: backupUrl,
        directory: join(root, "backups"),
        kind: "pre-migration",
        configVersion: CONFIG.version,
        configSha256: CONFIG.sha256,
        configSize: CONFIG.size,
        ageRecipient: age.recipient,
        signingPrivateKey: signing.privateKey,
        keyRef: "host-ed25519:test-1",
        clock: new PostgresClock(pool),
        pgDumpBinary: tools.pgDump,
        pgRestoreBinary: tools.pgRestore,
        publishErasure: async (batch) => {
          published.push({ envelope: batch.envelope, ciphertext: batch.ciphertext })
        },
      })

      expect(created.manifest.kind).toBe("pre-migration")
      expect(created.manifest.erasureSequence).toBe("0")
      const baseline = parseBaseline(
        JSON.parse(
          Buffer.from(
            await decryptAge(
              readFileSync(join(created.backupDirectory, "baseline.json.age")),
              age.identity
            )
          ).toString("utf8")
        )
      )
      expect(baseline.erasureSequence).toBe("0")
      expect(Object.hasOwn(baseline.counts, "app.erasure_registry")).toBe(false)
      expect(baseline.counts["app.operation"]).toBe("2")
      expect(published).toHaveLength(1)
      const envelope = parseErasureEnvelope(
        published[0]!.envelope,
        signing.publicKey,
        published[0]!.ciphertext
      )
      expect(envelope.sequence).toBe("0")
      const entries = await decryptErasureBatch({
        envelope,
        ciphertext: published[0]!.ciphertext,
        ageIdentity: age.identity,
        signingPublicKey: signing.publicKey,
      })
      expect(entries).toHaveLength(2)
      expect(entries.every((entry) => entry.sequence === "0")).toBe(true)
      const byOperation = new Map(entries.map((entry) => [entry.operationId, entry]))
      expect(byOperation.get(pending.operationId)).toMatchObject({
        state: "pending",
        stateVersion: 1,
      })
      expect(byOperation.get(failed.operationId)).toMatchObject({
        state: "denied",
        reason: "failed",
      })
    } finally {
      await closePool(pool, { timeoutMs: 2_000 }).catch(() => false)
      await dropDatabase(adminUrl, name)
    }
  })
  it(
    "cleans temporary plaintext when interrupted during the dump",
    { timeout: 15_000 },
    async () => {
      const age = await generateAgeIdentity()
      const signing = generateEd25519KeyPair()
      const tools = getTools()
      const root = makeRoot()
      const directory = join(root, "backups")
      const marker = join(root, "dump-started")
      const pidFile = join(root, "dump-pid")
      const hangingDump = join(root, "hanging-pg_dump")
      writeFileSync(
        hangingDump,
        `#!/bin/sh
echo $$ > "${pidFile}"
touch "${marker}"
printf 'PGDMP PLAINTEXT RESIDUE'
sleep 30
`,
        { mode: 0o700 }
      )
      const controller = new AbortController()
      const pending = createLocalBackup({
        connectionString: database.backupUrl,
        directory,
        kind: "manual",
        configVersion: CONFIG.version,
        configSha256: CONFIG.sha256,
        configSize: CONFIG.size,
        ageRecipient: age.recipient,
        signingPrivateKey: signing.privateKey,
        keyRef: "host-ed25519:test-1",
        clock: new PostgresClock(database.pool),
        pgDumpBinary: hangingDump,
        pgRestoreBinary: tools.pgRestore,
        signal: controller.signal,
      })
      const deadline = Date.now() + 8_000
      while (
        !existsSync(marker) ||
        filesContaining(directory, "PGDMP PLAINTEXT RESIDUE").length === 0
      ) {
        if (Date.now() > deadline) throw new Error("hanging dump did not write plaintext")
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(filesContaining(directory, "PGDMP PLAINTEXT RESIDUE").length).toBeGreaterThan(0)
      controller.abort()
      const error = await pending.catch((e: Error) => e)
      expect(String(error)).toMatch(/aborted|pg_dump failed/)
      expect(readdirSync(directory).filter((entry) => entry !== ".tmp")).toEqual([])
      expect(
        existsSync(join(directory, ".tmp")) ? readdirSync(join(directory, ".tmp")) : []
      ).toEqual([])
      expect(filesContaining(directory, "PGDMP PLAINTEXT RESIDUE")).toEqual([])
      const pid = Number(readFileSync(pidFile, "utf8"))
      const cleanDeadline = Date.now() + 3_000
      let alive = true
      while (alive && Date.now() < cleanDeadline) {
        try {
          process.kill(pid, 0)
          await new Promise((resolve) => setTimeout(resolve, 20))
        } catch {
          alive = false
        }
      }
      expect(alive).toBe(false)
    }
  )

  it(
    "runs as a one-shot CLI with umask 077 and prints only a safe completion line",
    { timeout: 30_000 },
    async () => {
      const organizationId = await database.createOrganization()
      await insertErasure(database.pool, organizationId, "pending")
      const age = await generateAgeIdentity()
      const signing = generateEd25519KeyPair()
      const tools = getTools()
      const root = makeRoot()
      const directory = join(root, "cli-backups")
      const cli = fileURLToPath(new URL("./cli/local-backup.ts", import.meta.url))
      const child = spawn(process.execPath, [cli], {
        env: {
          ...process.env,
          DATABASE_URL: database.backupUrl,
          PORTFOLIO_BACKUP_DIRECTORY: directory,
          PORTFOLIO_BACKUP_KIND: "manual",
          PORTFOLIO_AGE_RECIPIENT: age.recipient,
          PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
          PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
          PORTFOLIO_CONFIG_VERSION: "4",
          PORTFOLIO_CONFIG_SHA256: CONFIG.sha256,
          PORTFOLIO_CONFIG_SIZE: CONFIG.size,
          PATH: `${tools.directory}:${process.env.PATH}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      const kill = setTimeout(() => child.kill("SIGKILL"), 25_000)
      const [code] = (await once(child, "close")) as [number | null]
      clearTimeout(kill)

      expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
      expect(stdout).toMatch(/^local backup completed: [A-Za-z0-9-]+\n$/)
      const id = stdout.trim().split(": ")[1]!
      expect(statSync(directory).mode & 0o777).toBe(0o700)
      const manifest = await verifyLocalBackup({
        directory: join(directory, id),
        signingPublicKey: signing.publicKey,
      })
      expect(manifest.id).toBe(id)
      expect(manifest.kind).toBe("manual")
    }
  )

  it(
    "cleans plaintext on a real SIGTERM and exits with the signal code",
    { timeout: 25_000 },
    async () => {
      const age = await generateAgeIdentity()
      const signing = generateEd25519KeyPair()
      const tools = getTools()
      const root = makeRoot()
      const directory = join(root, "signal-backups")
      const bin = join(root, "bin")
      mkdirSync(bin, { mode: 0o700 })
      const marker = join(root, "dump-started")
      const pidFile = join(root, "dump-pid")
      const fakeDump = join(bin, "pg_dump")
      const fakeRestore = join(bin, "pg_restore")
      writeFileSync(
        fakeDump,
        `#!/bin/sh
echo $$ > "${pidFile}"
touch "${marker}"
printf 'PGDMP PLAINTEXT RESIDUE'
sleep 30
`,
        { mode: 0o700 }
      )
      writeFileSync(
        fakeRestore,
        `#!/bin/sh
exit 0
`,
        { mode: 0o700 }
      )
      const cli = fileURLToPath(new URL("./cli/local-backup.ts", import.meta.url))
      const child = spawn(process.execPath, [cli], {
        env: {
          ...process.env,
          DATABASE_URL: database.backupUrl,
          PORTFOLIO_BACKUP_DIRECTORY: directory,
          PORTFOLIO_BACKUP_KIND: "manual",
          PORTFOLIO_AGE_RECIPIENT: age.recipient,
          PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
          PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
          PORTFOLIO_CONFIG_VERSION: "4",
          PORTFOLIO_CONFIG_SHA256: CONFIG.sha256,
          PORTFOLIO_CONFIG_SIZE: CONFIG.size,
          PATH: `${bin}:${tools.directory}:${process.env.PATH}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      const deadline = Date.now() + 10_000
      while (
        !existsSync(marker) ||
        filesContaining(directory, "PGDMP PLAINTEXT RESIDUE").length === 0
      ) {
        if (Date.now() > deadline) {
          child.kill("SIGKILL")
          throw new Error("hanging CLI dump did not write plaintext")
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      child.kill("SIGTERM")
      const [code, signal] = (await once(child, "close")) as [number | null, NodeJS.Signals | null]
      expect({ code, signal }).toMatchObject({ code: 143 })
      expect(stdout).toBe("")
      expect(stderr).not.toContain("signing")
      expect(readdirSync(directory).filter((entry) => entry !== ".tmp")).toEqual([])
      expect(
        existsSync(join(directory, ".tmp")) ? readdirSync(join(directory, ".tmp")) : []
      ).toEqual([])
      expect(filesContaining(directory, "PGDMP PLAINTEXT RESIDUE")).toEqual([])
      const pid = Number(readFileSync(pidFile, "utf8"))
      const cleanDeadline = Date.now() + 3_000
      let alive = true
      while (alive && Date.now() < cleanDeadline) {
        try {
          process.kill(pid, 0)
          await new Promise((resolve) => setTimeout(resolve, 20))
        } catch {
          alive = false
        }
      }
      expect(alive).toBe(false)
    }
  )

  it(
    "prunes local backups through the timer CLI with the PostgreSQL clock and protects pre-migration sets",
    { timeout: 60_000 },
    async () => {
      const organizationId = await database.createOrganization()
      await insertErasure(database.pool, organizationId, "pending")
      const age = await generateAgeIdentity()
      const signing = generateEd25519KeyPair()
      const tools = getTools()
      const root = makeRoot()
      const directory = join(root, "prune-backups")
      const options = {
        connectionString: database.backupUrl,
        directory,
        configVersion: CONFIG.version,
        configSha256: CONFIG.sha256,
        configSize: CONFIG.size,
        ageRecipient: age.recipient,
        signingPrivateKey: signing.privateKey,
        keyRef: "host-ed25519:test-1",
        clock: new PostgresClock(database.pool),
        pgDumpBinary: tools.pgDump,
        pgRestoreBinary: tools.pgRestore,
      }
      const manual = await createLocalBackup({ ...options, kind: "manual" })
      const preMigration = await createLocalBackup({ ...options, kind: "pre-migration" })
      const cli = fileURLToPath(new URL("./cli/prune-local-backups.ts", import.meta.url))
      const runPrune = async () => {
        const child = spawn(process.execPath, [cli], {
          env: {
            ...process.env,
            DATABASE_URL: database.backupUrl,
            PORTFOLIO_BACKUP_DIRECTORY: directory,
            PORTFOLIO_SIGNING_PUBLIC_KEY: signing.publicKey,
            PORTFOLIO_LOCAL_RETENTION_DAYS: "0.0000001",
          },
          stdio: ["ignore", "pipe", "pipe"],
        })
        let stdout = ""
        let stderr = ""
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
        const [code] = (await once(child, "close")) as [number | null]
        return { code, stdout, stderr }
      }

      const first = await runPrune()
      expect(first.code).toBe(0)
      expect(first.stderr).toContain("pre-migration-backup-protected")
      expect(first.stdout).toContain("removed=1 kept=1")
      expect(existsSync(manual.backupDirectory)).toBe(false)
      expect(existsSync(preMigration.backupDirectory)).toBe(true)

      markDeployValidated(preMigration.backupDirectory)
      markObservationClosed(preMigration.backupDirectory)
      const second = await runPrune()
      expect(second.code).toBe(0)
      expect(second.stdout).toContain("removed=1 kept=0")
      expect(existsSync(preMigration.backupDirectory)).toBe(false)
    }
  )
})
