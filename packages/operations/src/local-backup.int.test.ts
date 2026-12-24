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
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import pg from "pg"
import { afterEach, describe, expect, it } from "vitest"

import { closePool, listenPoolErrors } from "@portfolio/db"
import { dropDatabase, uniqueTestDatabaseName } from "@portfolio/db/testing"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { inject } from "vitest"

import { ManualClock, PostgresClock } from "./clock.ts"
import { decryptAge, generateAgeIdentity, generateEd25519KeyPair, signJson } from "./crypto.ts"
import { createLocalErasureDestination, verifyStoredErasureBatch } from "./erasure-destination.ts"
import { createLocalBackup } from "./local-backup.ts"
import { verifyLocalBackup } from "./local-retention.ts"
import { decryptErasureBatch } from "./erasure-export.ts"
import { parseBaseline, parseErasureEnvelope, verifyErasureEnvelope } from "./formats.ts"
import { createPgToolWrappers } from "./testing/pg-tools.ts"
import { createLegacy042Database } from "./testing/legacy.ts"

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
      else if (entry.isFile() && readFileSync(child).includes(needle)) found.push(child)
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
    const erasuresDirectory = join(root, "erasures")
    const destination = createLocalErasureDestination(erasuresDirectory)
    const controlled = "2030-02-03T04:05:06.000Z"
    const clock = new ManualClock(controlled)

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
      clock,
      erasureDestination: destination,
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    })

    expect(result.manifest.kind).toBe("manual")
    expect(result.manifest.configVersion).toBe(4)
    expect(result.manifest.configSha256).toBe(CONFIG.sha256)
    expect(result.manifest.configSize).toBe("128")
    expect(result.manifest.keyRef).toBe("host-ed25519:test-1")
    expect(result.manifest.snapshotAt).toBe(controlled)
    expect(result.manifest.files.dump.encryptedAt).toBe(controlled)
    expect(result.manifest.files.baseline.encryptedAt).toBe(controlled)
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
        signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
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

    const persistedKeys = readdirSync(erasuresDirectory)
    expect(persistedKeys).toHaveLength(1)
    const storedEnvelope = await verifyStoredErasureBatch({
      destination,
      key: persistedKeys[0]!,
      signingPublicKey: signing.publicKey,
    })
    expect(storedEnvelope.coverageAt).toBe(controlled)
    expect(storedEnvelope.sequence).toBe(result.manifest.erasureSequence)
    expect(verifyErasureEnvelope(storedEnvelope, signing.publicKey)).toBe(true)
    const stored = await destination.read(persistedKeys[0]!)
    const parsedEnvelope = parseErasureEnvelope(
      stored.envelope,
      signing.publicKey,
      stored.ciphertext
    )
    const entries = await decryptErasureBatch({
      envelope: parsedEnvelope,
      ciphertext: stored.ciphertext,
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
    const destination = createLocalErasureDestination(join(root, "erasures"))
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
      erasureDestination: destination,
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    }

    const missingDestination = await createLocalBackup({
      ...baseOptions,
      erasureDestination: undefined as never,
    }).catch((error: Error) => error)
    expect(String(missingDestination)).toMatch(/erasure destination is required/)
    expect(
      existsSync(directory) ? readdirSync(directory).filter((e) => !e.startsWith(".")) : []
    ).toEqual([])

    const exportError = await createLocalBackup({
      ...baseOptions,
      erasureDestination: {
        write: async () => {
          throw new Error("export publish failed")
        },
        read: async () => ({ envelope: {}, ciphertext: new Uint8Array() }),
      },
    }).catch((error: Error) => error)
    expect(String(exportError)).toContain("export publish failed")
    const afterExportFailure = existsSync(directory)
      ? readdirSync(directory).filter((entry) => !entry.startsWith("."))
      : []
    expect(afterExportFailure).toEqual([])
    expect(existsSync(join(directory, ".tmp")) ? readdirSync(join(directory, ".tmp")) : []).toEqual(
      []
    )

    const tamperedRead = await createLocalBackup({
      ...baseOptions,
      erasureDestination: {
        write: (batch) => destination.write(batch),
        read: async () => ({ envelope: {}, ciphertext: new TextEncoder().encode("bad") }),
      },
    }).catch((error: Error) => error)
    expect(String(tamperedRead)).toMatch(/erasure envelope|invalid|signature/)
    expect(
      existsSync(directory) ? readdirSync(directory).filter((entry) => !entry.startsWith(".")) : []
    ).toEqual([])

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

  it("exports a real legacy 0.4.2 database with sequence 0 after provisioning, before grants.sql", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_legacy_backup")
    const { migrationUrl, backupUrl } = await createLegacy042Database(adminUrl, name)
    const pool = new pg.Pool({ connectionString: migrationUrl, max: 2 })
    listenPoolErrors(pool, () => undefined)
    const tools = getTools()
    try {
      const organizationId = randomUUID()
      await pool.query("insert into app.organization (id, name) values ($1, 'Legacy')", [
        organizationId,
      ])
      const pending = await insertErasure(pool, organizationId, "pending")
      const failed = await insertErasure(pool, organizationId, "failed")
      const age = await generateAgeIdentity()
      const signing = generateEd25519KeyPair()
      const root = makeRoot()
      const legacyDestination = createLocalErasureDestination(join(root, "legacy-erasures"))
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
        erasureDestination: legacyDestination,
        pgDumpBinary: tools.pgDump,
        pgRestoreBinary: tools.pgRestore,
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
      expect(Number(baseline.counts["pgboss.queue"])).toBeGreaterThan(0)
      expect(baseline.counts["pgboss.job"]).toBe("0")
      const storedKeys = readdirSync(join(root, "legacy-erasures"))
      expect(storedKeys).toHaveLength(1)
      const stored = await legacyDestination.read(storedKeys[0]!)
      const envelope = parseErasureEnvelope(stored.envelope, signing.publicKey, stored.ciphertext)
      expect(envelope.sequence).toBe("0")
      const entries = await decryptErasureBatch({
        envelope,
        ciphertext: stored.ciphertext,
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
        erasureDestination: createLocalErasureDestination(join(root, "abort-erasures")),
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
      const root = makeRoot()
      const directory = join(root, "cli-backups")
      const destinationDirectory = join(root, "cli-erasures")
      const bin = join(root, "bin")
      mkdirSync(bin, { mode: 0o700 })
      const umaskProbe = join(root, "umask-probe")
      writeFileSync(
        join(bin, "pg_dump"),
        `#!/bin/sh
: > "${umaskProbe}"
printf PGDMP
`,
        { mode: 0o700 }
      )
      writeFileSync(join(bin, "pg_restore"), `#!/bin/sh\nexit 0\n`, { mode: 0o700 })
      const cli = fileURLToPath(new URL("./cli/local-backup.ts", import.meta.url))
      const child = spawn("/bin/sh", ["-c", 'umask 022; exec "$0" "$1"', process.execPath, cli], {
        env: {
          ...process.env,
          DATABASE_URL: database.backupUrl,
          PORTFOLIO_BACKUP_DIRECTORY: directory,
          PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: destinationDirectory,
          PORTFOLIO_BACKUP_KIND: "manual",
          PORTFOLIO_AGE_RECIPIENT: age.recipient,
          PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
          PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
          PORTFOLIO_CONFIG_VERSION: "4",
          PORTFOLIO_CONFIG_SHA256: CONFIG.sha256,
          PORTFOLIO_CONFIG_SIZE: CONFIG.size,
          PATH: `${bin}:${process.env.PATH}`,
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
      expect(statSync(umaskProbe).mode & 0o777).toBe(0o600)
      const id = stdout.trim().split(": ")[1]!
      expect(statSync(directory).mode & 0o777).toBe(0o700)
      const manifest = await verifyLocalBackup({
        directory: join(directory, id),
        signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
      })
      expect(manifest.id).toBe(id)
      expect(manifest.kind).toBe("manual")
      const destination = createLocalErasureDestination(destinationDirectory)
      const keys = readdirSync(destinationDirectory)
      expect(keys).toHaveLength(1)
      await expect(
        verifyStoredErasureBatch({
          destination,
          key: keys[0]!,
          signingPublicKey: signing.publicKey,
        })
      ).resolves.toMatchObject({ sequence: manifest.erasureSequence, keyRef: manifest.keyRef })
    }
  )

  it(
    "fails without publishing a manifest when the CLI has no durable erasure destination",
    { timeout: 30_000 },
    async () => {
      const age = await generateAgeIdentity()
      const signing = generateEd25519KeyPair()
      const root = makeRoot()
      const directory = join(root, "no-destination-backups")
      const cli = fileURLToPath(new URL("./cli/local-backup.ts", import.meta.url))
      const child = spawn(process.execPath, [cli], {
        env: {
          ...process.env,
          DATABASE_URL: database.backupUrl,
          PORTFOLIO_BACKUP_DIRECTORY: directory,
          PORTFOLIO_BACKUP_KIND: "pre-migration",
          PORTFOLIO_AGE_RECIPIENT: age.recipient,
          PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
          PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
          PORTFOLIO_CONFIG_VERSION: "4",
          PORTFOLIO_CONFIG_SHA256: CONFIG.sha256,
          PORTFOLIO_CONFIG_SIZE: CONFIG.size,
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      const [code] = (await once(child, "close")) as [number | null]
      expect(code).toBe(1)
      expect(stdout).toBe("")
      expect(stderr).toContain("PORTFOLIO_ERASURE_DESTINATION_DIRECTORY")
      expect(existsSync(directory)).toBe(false)
    }
  )

  it(
    "fails pre-migration CLI without PORTFOLIO_R2_* and never publishes a manifest",
    { timeout: 30_000 },
    async () => {
      const age = await generateAgeIdentity()
      const signing = generateEd25519KeyPair()
      const root = makeRoot()
      const directory = join(root, "pre-migration-no-r2-backups")
      const cli = fileURLToPath(new URL("./cli/local-backup.ts", import.meta.url))
      const env = {
        ...process.env,
        DATABASE_URL: database.backupUrl,
        PORTFOLIO_BACKUP_DIRECTORY: directory,
        PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: join(root, "local-erasures"),
        PORTFOLIO_BACKUP_KIND: "pre-migration",
        PORTFOLIO_AGE_RECIPIENT: age.recipient,
        PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
        PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
        PORTFOLIO_CONFIG_VERSION: "4",
        PORTFOLIO_CONFIG_SHA256: CONFIG.sha256,
        PORTFOLIO_CONFIG_SIZE: CONFIG.size,
      }
      for (const name of [
        "PORTFOLIO_R2_ENDPOINT",
        "PORTFOLIO_R2_BUCKET",
        "PORTFOLIO_R2_ACCESS_KEY_ID",
        "PORTFOLIO_R2_SECRET_ACCESS_KEY",
      ]) {
        delete env[name as keyof typeof env]
      }
      const child = spawn(process.execPath, [cli], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      const [code] = (await once(child, "close")) as [number | null]
      expect(code).toBe(1)
      expect(stdout).toBe("")
      expect(stderr).toContain("PORTFOLIO_R2_ENDPOINT")
      expect(existsSync(directory)).toBe(false)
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
          PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: join(root, "signal-erasures"),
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
        erasureDestination: createLocalErasureDestination(join(root, "prune-erasures")),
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
            PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({
              "host-ed25519:test-1": signing.publicKey,
            }),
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

      const markCli = fileURLToPath(new URL("./cli/mark-pre-migration.ts", import.meta.url))
      const runMark = async (...args: string[]) => {
        const mark = spawn(process.execPath, [markCli, ...args], {
          env: {
            ...process.env,
            PORTFOLIO_BACKUP_DIRECTORY: directory,
            PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({
              "host-ed25519:test-1": signing.publicKey,
            }),
          },
          stdio: ["ignore", "pipe", "pipe"],
        })
        let markOut = ""
        let markErr = ""
        mark.stdout.setEncoding("utf8").on("data", (c: string) => (markOut += c))
        mark.stderr.setEncoding("utf8").on("data", (c: string) => (markErr += c))
        const [markCode] = (await once(mark, "close")) as [number | null]
        return { markCode, markOut, markErr }
      }
      const markedDeploy = await runMark(
        "--backup-id",
        preMigration.manifest.id,
        "--deploy-validated"
      )
      expect(markedDeploy.markCode).toBe(0)
      expect(markedDeploy.markErr).toBe("")
      const markedObservation = await runMark(
        "--backup-id",
        preMigration.manifest.id,
        "--observation-closed"
      )
      expect(markedObservation.markCode).toBe(0)
      const second = await runPrune()
      expect(second.code).toBe(0)
      expect(second.stdout).toContain("removed=1 kept=0")
      expect(existsSync(preMigration.backupDirectory)).toBe(false)
    }
  )
  it(
    "refuses a second concurrent backup without touching the first temporary dump",
    { timeout: 30_000 },
    async () => {
      const organizationId = await database.createOrganization()
      await insertErasure(database.pool, organizationId, "pending")
      const age = await generateAgeIdentity()
      const signing = generateEd25519KeyPair()
      const root = makeRoot()
      const directory = join(root, "shared-backups")
      const destinationDirectory = join(root, "shared-erasures")
      const bin = join(root, "bin")
      mkdirSync(bin, { mode: 0o700 })
      const started = join(root, "started")
      const release = join(root, "release")
      const dumpPid = join(root, "dump-pid")
      writeFileSync(
        join(bin, "pg_dump"),
        `#!/bin/sh
echo $$ > "${dumpPid}"
touch "${started}"
printf 'PGDMP PLAINTEXT CONCURRENT'
while [ ! -f "${release}" ]; do sleep 0.05; done
`,
        { mode: 0o700 }
      )
      writeFileSync(join(bin, "pg_restore"), `#!/bin/sh\nexit 0\n`, { mode: 0o700 })
      const cli = fileURLToPath(new URL("./cli/local-backup.ts", import.meta.url))
      const spawnCli = () =>
        spawn(process.execPath, [cli], {
          env: {
            ...process.env,
            DATABASE_URL: database.backupUrl,
            PORTFOLIO_BACKUP_DIRECTORY: directory,
            PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: destinationDirectory,
            PORTFOLIO_BACKUP_KIND: "manual",
            PORTFOLIO_AGE_RECIPIENT: age.recipient,
            PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
            PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
            PORTFOLIO_CONFIG_VERSION: "4",
            PORTFOLIO_CONFIG_SHA256: CONFIG.sha256,
            PORTFOLIO_CONFIG_SIZE: CONFIG.size,
            PATH: `${bin}:${process.env.PATH}`,
          },
          stdio: ["ignore", "pipe", "pipe"],
        })
      const first = spawnCli()
      const secondOutput = { stdout: "", stderr: "" }
      let second: ReturnType<typeof spawnCli> | undefined
      try {
        const deadline = Date.now() + 10_000
        while (
          !existsSync(started) ||
          filesContaining(directory, "PGDMP PLAINTEXT CONCURRENT").length === 0
        ) {
          if (Date.now() > deadline) throw new Error("first backup did not start dumping")
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        expect(existsSync(join(directory, ".operation.lock"))).toBe(true)
        second = spawnCli()
        second.stdout.setEncoding("utf8").on("data", (c: string) => (secondOutput.stdout += c))
        second.stderr.setEncoding("utf8").on("data", (c: string) => (secondOutput.stderr += c))
        const [secondCode] = (await once(second, "close")) as [number | null]
        expect(secondCode).toBe(1)
        expect(secondOutput.stdout).toBe("")
        expect(secondOutput.stderr).toContain(
          "local backup failed: another local backup operation is already running"
        )
        // The refused run did not delete the active run's temporary plaintext or lock.
        expect(filesContaining(directory, "PGDMP PLAINTEXT CONCURRENT").length).toBe(1)
        expect(existsSync(join(directory, ".operation.lock"))).toBe(true)

        writeFileSync(release, "")
        let firstStdout = ""
        first.stdout.setEncoding("utf8").on("data", (c: string) => (firstStdout += c))
        const [firstCode] = (await once(first, "close")) as [number | null]
        expect(firstCode).toBe(0)
        expect(firstStdout).toMatch(/^local backup completed: [A-Za-z0-9-]+\n$/)
        expect(existsSync(join(directory, ".operation.lock"))).toBe(false)
        expect(filesContaining(directory, "PGDMP PLAINTEXT CONCURRENT")).toEqual([])
        const backups = readdirSync(directory).filter((entry) => !entry.startsWith("."))
        expect(backups).toHaveLength(1)
        await expect(
          verifyLocalBackup({
            directory: join(directory, backups[0]!),
            signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
          })
        ).resolves.toMatchObject({ kind: "manual" })
      } finally {
        for (const child of [first, second]) {
          if (child && child.exitCode === null) child.kill("SIGKILL")
        }
        if (existsSync(dumpPid)) {
          try {
            process.kill(Number(readFileSync(dumpPid, "utf8")), "SIGKILL")
          } catch {
            // gone
          }
        }
      }
    }
  )

  it("cleans plaintext on SIGHUP with the signal exit code", { timeout: 25_000 }, async () => {
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const root = makeRoot()
    const directory = join(root, "sighup-backups")
    const bin = join(root, "bin")
    mkdirSync(bin, { mode: 0o700 })
    const marker = join(root, "dump-started")
    const pidFile = join(root, "dump-pid")
    writeFileSync(
      join(bin, "pg_dump"),
      `#!/bin/sh
echo $$ > "${pidFile}"
touch "${marker}"
printf 'PGDMP PLAINTEXT SIGHUP'
sleep 30
`,
      { mode: 0o700 }
    )
    writeFileSync(join(bin, "pg_restore"), `#!/bin/sh\nexit 0\n`, { mode: 0o700 })
    const cli = fileURLToPath(new URL("./cli/local-backup.ts", import.meta.url))
    const child = spawn(process.execPath, [cli], {
      env: {
        ...process.env,
        DATABASE_URL: database.backupUrl,
        PORTFOLIO_BACKUP_DIRECTORY: directory,
        PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: join(root, "sighup-erasures"),
        PORTFOLIO_BACKUP_KIND: "manual",
        PORTFOLIO_AGE_RECIPIENT: age.recipient,
        PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
        PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
        PORTFOLIO_CONFIG_VERSION: "4",
        PORTFOLIO_CONFIG_SHA256: CONFIG.sha256,
        PORTFOLIO_CONFIG_SIZE: CONFIG.size,
        PATH: `${bin}:${process.env.PATH}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let pid = 0
    try {
      const deadline = Date.now() + 10_000
      while (
        !existsSync(marker) ||
        filesContaining(directory, "PGDMP PLAINTEXT SIGHUP").length === 0
      ) {
        if (Date.now() > deadline) throw new Error("hanging SIGHUP dump did not start")
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      pid = Number(readFileSync(pidFile, "utf8"))
      child.kill("SIGHUP")
      const [code, signal] = (await once(child, "close")) as [number | null, NodeJS.Signals | null]
      expect({ code, signal }).toMatchObject({ code: 129 })
      expect(readdirSync(directory).filter((entry) => !entry.startsWith("."))).toEqual([])
      expect(existsSync(join(directory, ".operation.lock"))).toBe(false)
      expect(filesContaining(directory, "PGDMP PLAINTEXT SIGHUP")).toEqual([])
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
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL")
      if (pid > 0) {
        try {
          process.kill(-pid, "SIGKILL")
        } catch {
          try {
            process.kill(pid, "SIGKILL")
          } catch {
            // gone
          }
        }
      }
    }
  })

  it(
    "handles a SIGKILL residue on the next prune cycle and removes the stale lock",
    { timeout: 30_000 },
    async () => {
      const age = await generateAgeIdentity()
      const signing = generateEd25519KeyPair()
      const root = makeRoot()
      const directory = join(root, "sigkill-backups")
      const bin = join(root, "bin")
      mkdirSync(bin, { mode: 0o700 })
      const marker = join(root, "dump-started")
      const pidFile = join(root, "dump-pid")
      writeFileSync(
        join(bin, "pg_dump"),
        `#!/bin/sh
echo $$ > "${pidFile}"
touch "${marker}"
printf 'PGDMP PLAINTEXT SIGKILL'
sleep 30
`,
        { mode: 0o700 }
      )
      writeFileSync(join(bin, "pg_restore"), `#!/bin/sh\nexit 0\n`, { mode: 0o700 })
      const cli = fileURLToPath(new URL("./cli/local-backup.ts", import.meta.url))
      const child = spawn(process.execPath, [cli], {
        env: {
          ...process.env,
          DATABASE_URL: database.backupUrl,
          PORTFOLIO_BACKUP_DIRECTORY: directory,
          PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: join(root, "sigkill-erasures"),
          PORTFOLIO_BACKUP_KIND: "manual",
          PORTFOLIO_AGE_RECIPIENT: age.recipient,
          PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
          PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
          PORTFOLIO_CONFIG_VERSION: "4",
          PORTFOLIO_CONFIG_SHA256: CONFIG.sha256,
          PORTFOLIO_CONFIG_SIZE: CONFIG.size,
          PATH: `${bin}:${process.env.PATH}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let pid = 0
      try {
        const deadline = Date.now() + 10_000
        while (
          !existsSync(marker) ||
          filesContaining(directory, "PGDMP PLAINTEXT SIGKILL").length === 0
        ) {
          if (Date.now() > deadline) throw new Error("hanging SIGKILL dump did not start")
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        pid = Number(readFileSync(pidFile, "utf8"))
        child.kill("SIGKILL")
        await once(child, "close")
        expect(filesContaining(directory, "PGDMP PLAINTEXT SIGKILL").length).toBe(1)
        expect(existsSync(join(directory, ".operation.lock"))).toBe(true)
        // The dead holder is recorded as PID 1 in another namespace (container or host systemd).
        writeFileSync(
          join(directory, ".operation.lock", "owner.json"),
          JSON.stringify({
            version: 2,
            token: "dead-pid-one",
            pid: 1,
            hostname: "host-or-other-container",
            namespace: "pid:[4026531836]",
            processStart: "1",
            startedAt: "2026-12-24T00:00:00.000Z",
          }),
          { mode: 0o600 }
        )

        const pruneCli = fileURLToPath(new URL("./cli/prune-local-backups.ts", import.meta.url))
        const prune = spawn(process.execPath, [pruneCli], {
          env: {
            ...process.env,
            DATABASE_URL: database.backupUrl,
            PORTFOLIO_BACKUP_DIRECTORY: directory,
            PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({
              "host-ed25519:test-1": signing.publicKey,
            }),
          },
          stdio: ["ignore", "pipe", "pipe"],
        })
        let stdout = ""
        let stderr = ""
        prune.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c))
        prune.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
        const [code] = (await once(prune, "close")) as [number | null]
        expect(code).toBe(0)
        expect(stdout).toContain("residues=1")
        expect(stderr).toContain("local-backup-residue-removed")
        expect(filesContaining(directory, "PGDMP PLAINTEXT SIGKILL")).toEqual([])
        expect(existsSync(join(directory, ".operation.lock"))).toBe(false)

        // A subsequent backup recovers the lock too (new process/container or host).
        writeFileSync(join(bin, "pg_dump"), "#!/bin/sh\nprintf PGDMP\n", { mode: 0o700 })
        writeFileSync(join(bin, "pg_restore"), "#!/bin/sh\nexit 0\n", { mode: 0o700 })
        const recovered = spawn(process.execPath, [cli], {
          env: {
            ...process.env,
            DATABASE_URL: database.backupUrl,
            PORTFOLIO_BACKUP_DIRECTORY: directory,
            PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: join(root, "sigkill-erasures"),
            PORTFOLIO_BACKUP_KIND: "manual",
            PORTFOLIO_AGE_RECIPIENT: age.recipient,
            PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
            PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
            PORTFOLIO_CONFIG_VERSION: "4",
            PORTFOLIO_CONFIG_SHA256: CONFIG.sha256,
            PORTFOLIO_CONFIG_SIZE: CONFIG.size,
            PATH: `${bin}:${process.env.PATH}`,
          },
          stdio: ["ignore", "pipe", "pipe"],
        })
        let recoveredOut = ""
        recovered.stdout.setEncoding("utf8").on("data", (c: string) => (recoveredOut += c))
        const [recoveredCode] = (await once(recovered, "close")) as [number | null]
        expect(recoveredCode).toBe(0)
        expect(recoveredOut).toMatch(/^local backup completed: [A-Za-z0-9-]+\n$/)
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL")
        if (pid > 0) {
          try {
            process.kill(-pid, "SIGKILL")
          } catch {
            try {
              process.kill(pid, "SIGKILL")
            } catch {
              // gone
            }
          }
        }
      }
    }
  )

  it("prune CLI exits nonzero on a retention failure alert", { timeout: 20_000 }, async () => {
    const root = makeRoot()
    const directory = join(root, "broken-backups")
    mkdirSync(join(directory, "broken"), { recursive: true })
    writeFileSync(join(directory, "broken", "backup-manifest.json"), "{}", { mode: 0o600 })
    const cli = fileURLToPath(new URL("./cli/prune-local-backups.ts", import.meta.url))
    const child = spawn(process.execPath, [cli], {
      env: {
        ...process.env,
        DATABASE_URL: database.backupUrl,
        PORTFOLIO_BACKUP_DIRECTORY: directory,
        PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({ "host-ed25519:test-1": "invalid" }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c))
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
    const [code] = (await once(child, "close")) as [number | null]
    expect(code).not.toBe(0)
    expect(stderr).toContain("local backup retention failed")
  })
  it("rejects a destination that stores another valid signed batch before the manifest", async () => {
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const directory = join(root, "alternate-backups")
    const erasuresDirectory = join(root, "alternate-erasures")
    const realDestination = createLocalErasureDestination(erasuresDirectory)
    const alternateDestination = {
      write: async (batch: { envelope: Record<string, unknown>; ciphertext: Uint8Array }) => {
        const { key } = await realDestination.write(batch as never)
        const { signature: _signature, ...unsignedEnvelope } = batch.envelope
        const alternate = signJson(
          { ...unsignedEnvelope, coverageAt: "2030-02-03T04:07:06.000Z" },
          signing.privateKey
        )
        writeFileSync(join(erasuresDirectory, key, "envelope.json"), JSON.stringify(alternate), {
          mode: 0o600,
        })
        return { key }
      },
      read: (key: string) => realDestination.read(key),
    }
    const error = await createLocalBackup({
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
      erasureDestination: alternateDestination,
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    }).catch((failure: Error) => failure)
    expect(String(error)).toMatch(/persisted erasure batch differs/)
    expect(readdirSync(directory).filter((entry) => !entry.startsWith("."))).toEqual([])
    expect(existsSync(join(directory, ".tmp")) ? readdirSync(join(directory, ".tmp")) : []).toEqual(
      []
    )
  })

  it(
    "kills a pg_dump that ignores SIGTERM before exiting on a CLI signal",
    { timeout: 25_000 },
    async () => {
      const age = await generateAgeIdentity()
      const signing = generateEd25519KeyPair()
      const root = makeRoot()
      const directory = join(root, "stubborn-signal-backups")
      const bin = join(root, "bin")
      mkdirSync(bin, { mode: 0o700 })
      const marker = join(root, "dump-started")
      const pidFile = join(root, "dump-pid")
      writeFileSync(
        join(bin, "pg_dump"),
        `#!/bin/sh
trap '' TERM
echo $$ > "${pidFile}"
touch "${marker}"
printf 'PGDMP PLAINTEXT STUBBORN'
sleep 30
`,
        { mode: 0o700 }
      )
      writeFileSync(join(bin, "pg_restore"), `#!/bin/sh\nexit 0\n`, { mode: 0o700 })
      const cli = fileURLToPath(new URL("./cli/local-backup.ts", import.meta.url))
      const child = spawn(process.execPath, [cli], {
        env: {
          ...process.env,
          DATABASE_URL: database.backupUrl,
          PORTFOLIO_BACKUP_DIRECTORY: directory,
          PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: join(root, "stubborn-erasures"),
          PORTFOLIO_BACKUP_KIND: "manual",
          PORTFOLIO_AGE_RECIPIENT: age.recipient,
          PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
          PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
          PORTFOLIO_CONFIG_VERSION: "4",
          PORTFOLIO_CONFIG_SHA256: CONFIG.sha256,
          PORTFOLIO_CONFIG_SIZE: CONFIG.size,
          PATH: `${bin}:${process.env.PATH}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let pid = 0
      try {
        const deadline = Date.now() + 10_000
        while (
          !existsSync(marker) ||
          filesContaining(directory, "PGDMP PLAINTEXT STUBBORN").length === 0
        ) {
          if (Date.now() > deadline) throw new Error("stubborn CLI dump did not start")
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        pid = Number(readFileSync(pidFile, "utf8"))
        const started = performance.now()
        child.kill("SIGTERM")
        const [code, signal] = (await once(child, "close")) as [
          number | null,
          NodeJS.Signals | null,
        ]
        expect({ code, signal }).toMatchObject({ code: 143 })
        expect(performance.now() - started).toBeLessThan(8_000)
        let alive = true
        for (let i = 0; i < 50 && alive; i += 1) {
          try {
            process.kill(pid, 0)
            await new Promise((resolve) => setTimeout(resolve, 20))
          } catch {
            alive = false
          }
        }
        expect(alive).toBe(false)
        expect(filesContaining(directory, "PGDMP PLAINTEXT STUBBORN")).toEqual([])
        expect(existsSync(join(directory, ".operation.lock"))).toBe(false)
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL")
        if (pid > 0) {
          try {
            process.kill(-pid, "SIGKILL")
          } catch {
            try {
              process.kill(pid, "SIGKILL")
            } catch {
              // gone
            }
          }
        }
      }
    }
  )
  it("exports an erasure committed after the snapshot inside the backup run", async () => {
    const organizationId = await database.createOrganization()
    const before = await database.pool.query<{ sequence: string }>(
      "select coalesce(max(sequence), 0)::text as sequence from app.erasure_registry"
    )
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const directory = join(root, "late-erasure-backups")
    const erasuresDirectory = join(root, "late-erasures")
    const destination = createLocalErasureDestination(erasuresDirectory)
    let calls = 0
    let late: { operationId: string; messageId: string } | undefined
    const clock = {
      now: async () => {
        calls += 1
        if (calls === 2) {
          // Called inside the fresh export transaction, strictly after pg_export_snapshot().
          late = await insertErasure(database.pool, organizationId, "pending")
        }
        return new Date("2030-02-03T04:05:06.000Z")
      },
    }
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
      clock,
      erasureDestination: destination,
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    })
    expect(late).toBeDefined()
    expect(result.manifest.erasureSequence).toBe(before.rows[0]!.sequence)
    const keys = readdirSync(erasuresDirectory)
    expect(keys).toHaveLength(1)
    const stored = await destination.read(keys[0]!)
    const envelope = parseErasureEnvelope(stored.envelope, signing.publicKey, stored.ciphertext)
    expect(BigInt(envelope.sequence)).toBeGreaterThan(BigInt(result.manifest.erasureSequence))
    const entries = await decryptErasureBatch({
      envelope,
      ciphertext: stored.ciphertext,
      ageIdentity: age.identity,
      signingPublicKey: signing.publicKey,
    })
    expect(entries).toContainEqual(
      expect.objectContaining({
        operationId: late!.operationId,
        messageId: late!.messageId,
        state: "pending",
      })
    )
  })
  it("blocks the manifest if the export clock goes backwards after the snapshot", async () => {
    const organizationId = await database.createOrganization()
    await insertErasure(database.pool, organizationId, "pending")
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const directory = join(root, "backwards-backups")
    let calls = 0
    const backwardsClock = {
      now: async () => {
        calls += 1
        return new Date(calls === 1 ? "2030-02-03T04:05:06.000Z" : "2030-02-03T04:05:05.000Z")
      },
    }
    const error = await createLocalBackup({
      connectionString: database.backupUrl,
      directory,
      kind: "manual",
      configVersion: CONFIG.version,
      configSha256: CONFIG.sha256,
      configSize: CONFIG.size,
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: "host-ed25519:test-1",
      clock: backwardsClock,
      erasureDestination: createLocalErasureDestination(join(root, "backwards-erasures")),
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    }).catch((failure: Error) => failure)
    expect(String(error)).toMatch(/coverage precedes the snapshot/)
    expect(readdirSync(directory).filter((entry) => !entry.startsWith("."))).toEqual([])
    expect(existsSync(join(directory, ".tmp")) ? readdirSync(join(directory, ".tmp")) : []).toEqual(
      []
    )
  })

  it("blocks the manifest when a temporary ciphertext is tampered before verification", async () => {
    const organizationId = await database.createOrganization()
    await insertErasure(database.pool, organizationId, "pending")
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const directory = join(root, "tampered-temp-backups")
    const tampering = {
      syncFile: (path: string) => {
        if (basename(path) === "backup-manifest.json") {
          writeFileSync(join(dirname(path), "database.dump.age"), "age-encryption.org/v1\ntampered")
        }
      },
      syncDirectory: () => undefined,
    }
    const error = await createLocalBackup({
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
      erasureDestination: createLocalErasureDestination(join(root, "tampered-erasures")),
      durability: tampering,
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    }).catch((failure: Error) => failure)
    expect(String(error)).toMatch(/backup file (hash|size) mismatch/)
    expect(readdirSync(directory).filter((entry) => !entry.startsWith("."))).toEqual([])
    expect(existsSync(join(directory, ".operation.lock"))).toBe(false)
  })

  it("CLIs report the specific lock refusal cause and keep an invalid lock path intact", async () => {
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const root = makeRoot()
    const directory = join(root, "refused-backups")
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const lockPath = join(directory, ".operation.lock")
    writeFileSync(lockPath, "preserve me", { mode: 0o600 })
    const spawnCli = async (cli: string, env: Record<string, string>, args: string[] = []) => {
      const child = spawn(process.execPath, [cli, ...args], {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      const [code] = (await once(child, "close")) as [number | null]
      return { code, stdout, stderr }
    }
    const specific =
      "local backup operation is not safe to start: local backup lock path is not a directory"
    const localBackup = fileURLToPath(new URL("./cli/local-backup.ts", import.meta.url))
    const backupResult = await spawnCli(localBackup, {
      DATABASE_URL: database.backupUrl,
      PORTFOLIO_BACKUP_DIRECTORY: directory,
      PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: join(root, "refused-erasures"),
      PORTFOLIO_BACKUP_KIND: "manual",
      PORTFOLIO_AGE_RECIPIENT: age.recipient,
      PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
      PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
      PORTFOLIO_CONFIG_VERSION: "4",
      PORTFOLIO_CONFIG_SHA256: CONFIG.sha256,
      PORTFOLIO_CONFIG_SIZE: CONFIG.size,
    })
    expect(backupResult.code).toBe(1)
    expect(backupResult.stdout).toBe("")
    expect(backupResult.stderr).toBe(`local backup failed: ${specific}\n`)

    const prune = fileURLToPath(new URL("./cli/prune-local-backups.ts", import.meta.url))
    const pruneResult = await spawnCli(prune, {
      DATABASE_URL: database.backupUrl,
      PORTFOLIO_BACKUP_DIRECTORY: directory,
      PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({
        "host-ed25519:test-1": signing.publicKey,
      }),
    })
    expect(pruneResult.code).toBe(1)
    expect(pruneResult.stdout).toBe("")
    expect(pruneResult.stderr).toBe(`local backup retention failed: ${specific}\n`)

    const mark = fileURLToPath(new URL("./cli/mark-pre-migration.ts", import.meta.url))
    const markResult = await spawnCli(
      mark,
      {
        PORTFOLIO_BACKUP_DIRECTORY: directory,
        PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({
          "host-ed25519:test-1": signing.publicKey,
        }),
      },
      ["--backup-id", "20300203T040506Z-abcdef", "--deploy-validated"]
    )
    expect(markResult.code).toBe(1)
    expect(markResult.stdout).toBe("")
    expect(markResult.stderr).toBe(`pre-migration state failed: ${specific}\n`)

    expect(statSync(lockPath).isFile()).toBe(true)
    expect(readFileSync(lockPath, "utf8")).toBe("preserve me")
  })
})
