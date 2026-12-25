import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import pg from "pg"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest"

import {
  bootstrapOwner,
  closePool,
  createDatabase,
  listenPoolErrors,
  runMigrations,
} from "@portfolio/db"
import { createEmptyDatabase, dropDatabase, uniqueTestDatabaseName } from "@portfolio/db/testing"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { testDatabaseUrlForRole } from "../../db/src/roles.ts"
import { ManualClock } from "./clock.ts"
import { uploadConfigPackage } from "./config-package.ts"
import { generateAgeIdentity, generateEd25519KeyPair } from "./crypto.ts"
import { createS3ErasureDestination } from "./erasure-destination.ts"
import { createExternalBackup } from "./external-backup.ts"
import { S3Storage } from "./s3.ts"
import { createTestBucket, startTestS3, type TestS3 } from "./testing/s3.ts"
import { createPgToolWrappers } from "./testing/pg-tools.ts"

const KEY_REF = "host-ed25519:test-1"
const HOUR = 3_600_000
const at = (offset: number): string => new Date(Date.now() + offset).toISOString()

type Outcome = { code: number | null; stdout: string; stderr: string }

// Every step is a new process of the real CLI, against PostgreSQL 18 and MinIO.
describe("restoration CLIs (Spec 004, 8.1/8.2, T31/T41)", () => {
  const database = setupTestDatabase()
  const tools = createPgToolWrappers()
  const databases: string[] = []
  let s3: TestS3
  let root: string
  let env: Record<string, string>
  let secrets: string[]
  let work: string
  let backupId: string
  let organizationId: string
  let erasedId: string
  let keptId: string

  beforeAll(async () => {
    s3 = await startTestS3()
  })
  afterAll(async () => {
    s3?.cleanup()
    tools.cleanup()
    for (const name of databases) await dropDatabase(inject("adminDatabaseUrl"), name)
  })

  const run = async (
    cli: string,
    args: string[],
    overrides: Record<string, string | undefined> = {}
  ): Promise<Outcome> => {
    const child = spawn(
      process.execPath,
      [
        "--conditions=development",
        fileURLToPath(new URL(`./cli/${cli}.ts`, import.meta.url)),
        ...args,
      ],
      {
        env: {
          PATH: `${tools.directory}:${process.env.PATH}`,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          PORTFOLIO_DOCKER_CONTEXT: process.env.PORTFOLIO_DOCKER_CONTEXT,
          ...env,
          ...overrides,
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    )
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const [code] = (await once(child, "close")) as [number | null]
    for (const secret of secrets) expect(`${stdout}${stderr}`).not.toContain(secret)
    return { code, stdout, stderr }
  }

  const privateFile = (name: string, content: unknown): string => {
    const path = join(root, name)
    rmSync(path, { force: true })
    writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content), {
      mode: 0o600,
    })
    return path
  }

  const authorize = (source: object, change: object = {}): void => {
    env.PORTFOLIO_RESTORATION_AUTHORIZATION_FILE = privateFile("authorization.json", {
      kind: "restoration",
      owner: "owner-alias",
      backupId,
      confirmedAt: at(-HOUR),
      window: { from: at(-HOUR), to: at(HOUR) },
      source,
      incident: { noIncident: true },
      ...change,
    })
  }

  const newTarget = async (): Promise<string> => {
    const name = uniqueTestDatabaseName("portfolio_test_restore_cli")
    databases.push(name)
    const url = await createEmptyDatabase(inject("adminDatabaseUrl"), name)
    env.PORTFOLIO_RESTORE_DATABASE_URL = url
    return url
  }

  const withPool = async <T>(url: string, use: (pool: pg.Pool) => Promise<T>): Promise<T> => {
    const pool = new pg.Pool({ connectionString: url, max: 1 })
    listenPoolErrors(pool, () => undefined)
    try {
      return await use(pool)
    } finally {
      await closePool(pool).catch(() => false)
    }
  }

  const insertMessage = async (): Promise<string> => {
    const id = randomUUID()
    await database.pool.query(
      `insert into app.contact_message (organization_id, id, locale, name, email, message, received_at)
       values ($1, $2, 'en', 'Synthetic Person', 'person@example.com', 'Synthetic text', now())`,
      [organizationId, id]
    )
    return id
  }
  const requestErasure = (messageId: string, status: "pending" | "succeeded" | "denied") =>
    database.pool.query(
      `insert into app.operation
         (organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key,
          request_hash, status, result, created_at, completed_at)
       values ($1, $2, 'user:example-owner', 'contact-message.erase', 'contact-message', $3, $4,
               'hash', $5, $6::jsonb, now(), case when $5 = 'pending' then null else now() end)`,
      [
        organizationId,
        randomUUID(),
        messageId,
        randomUUID(),
        status,
        status === "denied" ? '{"reason":"grant_revoked"}' : null,
      ]
    )
  const exportErasures = async (): Promise<{ key: string; coverageAt: string }> => {
    const result = await run("erasure-export", [], { DATABASE_URL: database.backupUrl })
    expect(result.code, result.stderr).toBe(0)
    const [, coverageAt, key] = /coverage=(\S+) key=(\S+)/.exec(result.stdout)!
    return { key: key!, coverageAt: coverageAt! }
  }
  const codeOf = (outcome: Outcome): string => {
    expect(outcome.code, outcome.stderr).toBe(0)
    expect(outcome.stdout).toContain("nothing was changed")
    return / --confirm ([0-9a-f]{12})/.exec(outcome.stdout)![1]!
  }
  const execute = async (stage: "load" | "merge"): Promise<Outcome> => {
    const code = codeOf(await run("restore-backup", [stage, "--dry-run"]))
    return run("restore-backup", [stage, "--confirm", code])
  }

  // Memory-backed directory of the clear dump while pg_restore reads it.
  const memory = (): string => {
    const directory = mkdtempSync(join("/dev/shm", "portfolio-restore-cli-"))
    memories.push(directory)
    return directory
  }
  const memories: string[] = []
  afterEach(() => {
    for (const path of memories.splice(0)) rmSync(path, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  })

  // A backup with a message, an erasure that finished after it and one that was denied.
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "portfolio-restore-cli-"))
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const bucket = await createTestBucket(s3, `portfolio-cli-${randomUUID().slice(0, 8)}`)
    const secret = `synthetic-runtime-secret-${randomUUID()}`
    const publicKeys = { [KEY_REF]: signing.publicKey }
    const config = await uploadConfigPackage({
      storage: new S3Storage(bucket),
      payload: {
        version: 4,
        secrets: { BETTER_AUTH_SECRET: secret },
        signingPublicKeys: publicKeys,
      },
      ageRecipient: age.recipient,
    })
    work = join(root, "work")
    const { rows } = await database.pool.query<{ hash: string }>(
      "select md5(string_agg(hash, ',' order by id)) as hash from drizzle.__drizzle_migrations"
    )
    env = {
      PORTFOLIO_R2_ENDPOINT: bucket.endpoint,
      PORTFOLIO_R2_BUCKET: bucket.bucket,
      PORTFOLIO_R2_REGION: bucket.region,
      PORTFOLIO_R2_ACCESS_KEY_ID: bucket.accessKeyId,
      PORTFOLIO_R2_SECRET_ACCESS_KEY: bucket.secretAccessKey,
      PORTFOLIO_AGE_RECIPIENT: age.recipient,
      PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
      PORTFOLIO_SIGNING_KEY_REF: KEY_REF,
      PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify(publicKeys),
      PORTFOLIO_CONFIG_VERSION: "4",
      PORTFOLIO_CONFIG_SHA256: config.sha256,
      PORTFOLIO_CONFIG_SIZE: config.size,
      PORTFOLIO_TEMP_DIRECTORY: memory(),
      PORTFOLIO_RESTORATION_DIRECTORY: work,
      PORTFOLIO_EXPECTED_MIGRATIONS_HASH: rows[0]!.hash,
      PORTFOLIO_AGE_IDENTITY_FILE: privateFile(
        "identity.txt",
        `# created: synthetic\n${age.identity}\n`
      ),
      PORTFOLIO_CONFIG_INVENTORY_FILE: privateFile("inventory.json", {
        activeVersion: 4,
        minimumVersion: 4,
        pendingPublication: false,
        packages: { "4": { sha256: config.sha256, size: config.size } },
      }),
    }
    secrets = [
      age.identity,
      signing.privateKey,
      bucket.secretAccessKey,
      secret,
      new URL(database.backupUrl).password,
      "person@example.com",
      "owner@example.com",
      "Synthetic",
    ]
    organizationId = await database.createOrganization()
    erasedId = await insertMessage()
    keptId = await insertMessage()
    const userId = randomUUID()
    await database.pool.query(
      `insert into auth.user (id, name, email, email_verified)
       values ($1, 'Synthetic Owner', $2, true)`,
      [userId, `owner-${randomUUID()}@example.com`]
    )
    await database.pool.query(
      `insert into auth.account (id, account_id, provider_id, user_id, access_token,
         refresh_token, id_token, password, updated_at)
       values ($2, $2, 'github', $1, 'access-token', 'refresh-token', 'id-token',
         'password-hash', now())`,
      [userId, `synthetic-account-${randomUUID()}`]
    )
    await database.pool.query(
      `insert into auth.session (id, expires_at, token, user_id)
       values ($2, now() + interval '1 day', $2, $1)`,
      [userId, `synthetic-session-${randomUUID()}`]
    )
    await database.pool.query(
      `insert into auth.verification (id, identifier, value, expires_at)
       values ($1, 'identifier', 'value', now() + interval '1 day')`,
      [`synthetic-verification-${randomUUID()}`]
    )
    const backup = await run("external-backup", [], { DATABASE_URL: database.backupUrl })
    expect(backup.code, backup.stderr).toBe(0)
    backupId = /completed: (\S+)/.exec(backup.stdout)![1]!
    // Everything below happens after the backup.
    await requestErasure(erasedId, "succeeded")
    await requestErasure(keptId, "denied")
  }, 120_000)

  const bucketStorage = (): S3Storage =>
    new S3Storage({
      endpoint: env.PORTFOLIO_R2_ENDPOINT!,
      bucket: env.PORTFOLIO_R2_BUCKET!,
      region: env.PORTFOLIO_R2_REGION!,
      accessKeyId: env.PORTFOLIO_R2_ACCESS_KEY_ID!,
      secretAccessKey: env.PORTFOLIO_R2_SECRET_ACCESS_KEY!,
    })
  // Another set of the same bucket, with the database as it is now.
  const backupOfYesterday = (storage: S3Storage) =>
    createExternalBackup({
      storage,
      connectionString: database.backupUrl,
      clock: new ManualClock(Date.now() - 24 * HOUR),
      ageRecipient: env.PORTFOLIO_AGE_RECIPIENT!,
      signingPrivateKey: env.PORTFOLIO_SIGNING_PRIVATE_KEY!,
      keyRef: KEY_REF,
      configVersion: 4,
      configSha256: env.PORTFOLIO_CONFIG_SHA256!,
      configSize: env.PORTFOLIO_CONFIG_SIZE!,
      erasureDestination: createS3ErasureDestination(storage),
      tempRoot: memory(),
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    })
  const fetchBackup = async (): Promise<Outcome> => {
    const sets = await run("fetch-backup", ["--list"])
    expect(sets.code, sets.stderr).toBe(0)
    const daily = sets.stdout.split("\n").find((set) => set.startsWith("daily/"))!
    return run("fetch-backup", ["--set", daily])
  }

  it("restores after a total loss without bringing back an erasure made after the backup", async () => {
    const last = await exportErasures()
    const fetched = await fetchBackup()
    expect(fetched.code, fetched.stderr).toBe(0)
    expect(fetched.stdout).toContain(`latest erasure batch: key=${last.key}`)
    expect(statSync(join(work, "backup", "database.dump.age")).mode & 0o777).toBe(0o600)

    const clear = join(root, "clear")
    mkdirSync(clear, { mode: 0o700 })
    env.PORTFOLIO_RESTORED_CONFIG_FILE = join(clear, "config.json")
    const config = await run("restore-backup", ["config"])
    expect(config).toEqual({
      code: 0,
      stdout: "active configuration written: version=4\n",
      stderr: "",
    })
    expect(statSync(env.PORTFOLIO_RESTORED_CONFIG_FILE).mode & 0o777).toBe(0o600)
    expect((await run("restore-backup", ["config"])).stderr).toContain("already exists")

    const url = await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    // Without the code of the simulation, or with another one, nothing is loaded.
    expect((await run("restore-backup", ["load"])).code).toBe(1)
    // Not under tmpdir(), which may itself be in memory.
    const disk = join("/var/tmp", `portfolio-restore-cli-${randomUUID()}`)
    expect(
      (
        await run("restore-backup", ["load", "--dry-run"], {
          PORTFOLIO_TEMP_DIRECTORY: disk,
        })
      ).stderr
    ).toContain("must be in memory (tmpfs)")
    expect(existsSync(disk)).toBe(false)
    const wrong = await run("restore-backup", ["load", "--confirm", "000000000000"])
    expect(wrong.stderr).toContain("the confirmation code does not match")
    const early = await run("restore-backup", ["merge", "--dry-run"])
    expect(early.stderr).toContain("run load first")

    const loaded = await execute("load")
    expect(loaded.code, loaded.stderr).toBe(0)
    const again = await run("restore-backup", ["load", "--dry-run"])
    expect(again.stderr).toMatch(/not empty\nNothing was changed\. Create/)

    await runMigrations(url)
    // The worker must not run inherited jobs, and its presence may mean that this is the active one.
    const worker = new pg.Client({
      connectionString: testDatabaseUrlForRole(
        inject("adminDatabaseUrl"),
        new URL(url).pathname.slice(1),
        "worker"
      ),
    })
    await worker.connect()
    expect((await run("restore-backup", ["merge", "--dry-run"])).stderr).toContain(
      "the API or the worker is connected to the restore target\nStop them"
    )
    await worker.end()
    const unmerged = await run("restore-backup", ["verify"])
    expect(unmerged.stderr).toContain("run merge first")
    const simulated = await run("restore-backup", ["merge", "--dry-run"])
    expect(simulated.stdout).toContain("erase=1 keep=1")
    await withPool(url, async (pool) => {
      const { rows } = await pool.query("select erased_at from app.contact_message where id = $1", [
        erasedId,
      ])
      expect(rows).toEqual([{ erased_at: null }])
    })
    const merged = await execute("merge")
    expect(merged.code, merged.stderr).toBe(0)
    expect(merged.stdout).toContain("erased=1")

    // The process died between the commit and its own record: repeating changes nothing else.
    const statePath = join(work, "restoration.json")
    writeFileSync(
      statePath,
      JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), phase: "merging" })
    )
    const remerged = await execute("merge")
    expect(remerged.code, remerged.stderr).toBe(0)

    // Without the bootstrap, and with a session that came back, the database is not released.
    const ownerless = await run("restore-backup", ["verify"])
    expect(ownerless.stderr).toContain("run bootstrap-owner")
    await restoreOwner(url)
    const tampered: ReadonlyArray<readonly [string, string, string]> = [
      [
        "update app.contact_message set erased_at = null, name = 'n', email = 'e', message = 'm' where id = $1",
        "update app.contact_message set erased_at = now(), name = null, email = null, message = null where id = $1",
        "an erased message still has its content",
      ],
      [
        "update app.erasure_registry set state = 'denied', reason = 'denied' where message_id = $1",
        "update app.erasure_registry set state = 'done', reason = null where message_id = $1",
        "does not contain every known erasure",
      ],
    ]
    for (const [breakIt, undo, message] of tampered) {
      await withPool(url, (pool) => pool.query(breakIt, [erasedId]))
      const refused = await run("restore-backup", ["verify"])
      expect({ code: refused.code, stderr: refused.stderr }).toEqual({
        code: 1,
        stderr: expect.stringContaining(message) as string,
      })
      await withPool(url, (pool) => pool.query(undo, [erasedId]))
    }
    const verified = await run("restore-backup", ["verify"])
    expect(verified.code, verified.stderr).toBe(0)
    expect(verified.stdout).toContain("restoration verify completed")
    await withPool(url, async (pool) => {
      const { rows } = await pool.query(
        "select id::text, erased_at is not null as erased, message from app.contact_message where id = any($1::uuid[]) order by erased",
        [[erasedId, keptId]]
      )
      expect(rows).toEqual([
        { id: keptId, erased: false, message: "Synthetic text" },
        { id: erasedId, erased: true, message: null },
      ])
    })
    // A finished restoration can no longer sanitize the database that is now in service.
    const repeated = await run("restore-backup", ["merge", "--dry-run"])
    expect(repeated.stderr).toContain("already merged")
    expect(readdirSync(join(work, ".tmp"))).toEqual([])
    const audit = readFileSync(join(work, "audit.jsonl"), "utf8")
    for (const secret of secrets) expect(audit).not.toContain(secret)
  }, 180_000)

  it("measures an unknown loss up to the start of the restoration, not of each stage", async () => {
    await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    authorize({ kind: "total-loss" })
    env.PORTFOLIO_MAX_COVERAGE_GAP_SECONDS = "20"
    const loaded = await execute("load")
    expect(loaded.code, loaded.stderr).toBe(0)
    await runMigrations(url)
    await new Promise((resolve) => setTimeout(resolve, 20_000))
    const merged = await execute("merge")
    expect(merged.code, merged.stderr).toBe(0)
  }, 180_000)

  it("requires the final export while the original database is accessible", async () => {
    const before = await exportErasures()
    await requestErasure(keptId, "succeeded")
    const stoppedAt = at(0)
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    authorize({ kind: "available", stoppedAt, finalBatch: before.key })
    const stale = await run("restore-backup", ["load", "--dry-run"])
    expect(stale.stderr).toMatch(
      /final erasure export coverage precedes the write stop\nExport again/
    )
    const final = await exportErasures()
    authorize({ kind: "available", stoppedAt, finalBatch: final.key })
    const missing = await run("restore-backup", ["load", "--dry-run"])
    expect(missing.stderr).toContain("final erasure export from the original database failed")
    expect((await fetchBackup()).code).toBe(0)
    expect((await execute("load")).code).toBe(0)
    await runMigrations(url)
    const merged = await execute("merge")
    expect(merged.code, merged.stderr).toBe(0)
    // The later request for the message whose first erasure was denied is applied too.
    await withPool(url, async (pool) => {
      const { rows } = await pool.query(
        `select erased_at is not null and message is null as erased
           from app.contact_message where id = any($1::uuid[])`,
        [[erasedId, keptId]]
      )
      expect(rows).toEqual([{ erased: true }, { erased: true }])
    })
  }, 180_000)

  it("never changes the active database when its address is given instead of the target", async () => {
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    const activeUrl = new URL(await newTarget())
    activeUrl.pathname = new URL(database.backupUrl).pathname
    const active = { PORTFOLIO_RESTORE_DATABASE_URL: activeUrl.toString() }
    const snapshot = async () =>
      (
        await database.pool.query(
          `select (select md5(string_agg(m::text, ',' order by m.id)) from app.contact_message m) as messages,
                  (select md5(string_agg(g::text, ',' order by g.id)) from app.access_grant g) as grants,
                  (select count(*)::int from auth.session) as sessions`
        )
      ).rows
    const before = await snapshot()
    expect((await run("restore-backup", ["load", "--dry-run"], active)).stderr).toContain(
      "not empty"
    )
    expect((await execute("load")).code).toBe(0)
    await runMigrations(env.PORTFOLIO_RESTORE_DATABASE_URL!)
    const code = codeOf(await run("restore-backup", ["merge", "--dry-run"]))
    for (const args of [["merge", "--dry-run"], ["merge", "--confirm", code], ["verify"]]) {
      const refused = await run("restore-backup", args, active)
      expect(refused.code).toBe(1)
      expect(refused.stderr).toContain("is not the one that this restoration loaded")
    }
    expect(
      (
        await run("restore-backup", ["merge", "--dry-run"], {
          PORTFOLIO_RESTORE_DATABASE_URL: inject("adminDatabaseUrl"),
        })
      ).stderr
    ).toContain("login must be portfolio_migration")
    expect(await snapshot()).toEqual(before)
  }, 180_000)

  it("reports what is missing, and never a value, when an input is wrong", async () => {
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    await newTarget()
    const refused = async (
      message: string,
      overrides: Record<string, string | undefined> = {}
    ): Promise<void> => {
      const result = await run("restore-backup", ["load", "--dry-run"], overrides)
      expect(result.stdout, message).toBe("")
      expect(result.stderr).toContain(message)
      expect(result.code, message).toBe(1)
    }
    const source = { kind: "total-loss", lossAt: last.coverageAt }
    authorize(source, { owner: "person@example.com" })
    await refused("PORTFOLIO_RESTORATION_AUTHORIZATION_FILE has invalid fields: owner")
    authorize(source, { incident: undefined })
    await refused("invalid fields: incident")
    authorize(source, { window: { from: at(-2 * HOUR), to: at(-HOUR) } })
    await refused("outside the authorized window")
    authorize({ kind: "total-loss", lossAt: at(3 * HOUR) })
    await refused("erasure coverage gap exceeds the configured limit")
    authorize(source)
    await refused("Missing: PORTFOLIO_AGE_IDENTITY_FILE\nUsage:", {
      PORTFOLIO_AGE_IDENTITY_FILE: undefined,
    })
    await refused("PORTFOLIO_AGE_IDENTITY_FILE must hold exactly one age identity", {
      PORTFOLIO_AGE_IDENTITY_FILE: privateFile("other.txt", "not an identity"),
    })
    await refused("could not be decrypted", {
      PORTFOLIO_AGE_IDENTITY_FILE: privateFile("wrong.txt", (await generateAgeIdentity()).identity),
    })
    await refused("unreachable (ECONNREFUSED)", {
      PORTFOLIO_RESTORE_DATABASE_URL: "postgres://portfolio_migration:x@127.0.0.1:1/none",
    })
    const batch = join(work, "erasures", last.key, "ciphertext.age")
    writeFileSync(batch, "tampered")
    await refused(`erasure batch ${last.key} is invalid`)
    expect(existsSync(join(work, "restoration.json"))).toBe(false)
  }, 180_000)

  it("resumes an interrupted download and refuses to mix two backups", async () => {
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const digest = () =>
      createHash("sha256")
        .update(readFileSync(join(work, "backup/database.dump.age")))
        .digest("hex")
    const before = digest()
    // The process was killed while it wrote a batch.
    mkdirSync(join(work, ".tmp/download-killed"), { mode: 0o700 })
    rmSync(join(work, "erasures", last.key, "envelope.json"))
    const resumed = await fetchBackup()
    expect(resumed.code, resumed.stderr).toBe(0)
    expect(existsSync(join(work, ".tmp/download-killed"))).toBe(false)
    expect(existsSync(join(work, "erasures", last.key, "envelope.json"))).toBe(true)
    expect(digest()).toBe(before)

    const storage = bucketStorage()
    await storage.putObject(
      "erasures/20990101T000000000Z-interrupted/ciphertext.age",
      new Uint8Array([1])
    )
    const incomplete = await fetchBackup()
    expect(incomplete.code).toBe(1)
    expect(incomplete.stderr).toContain("erasures/20990101T000000000Z-interrupted (newer than")
    const other = await backupOfYesterday(storage)
    const mixed = await run("fetch-backup", ["--set", `daily/${other.date}`])
    expect(mixed.stderr).toContain("the working directory already holds another backup")
    expect(mixed.code).toBe(1)
    expect(digest()).toBe(before)

    await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    const refused = await run("restore-backup", ["load", "--dry-run"])
    expect(refused.stderr).toContain("20990101T000000000Z-interrupted")
    expect(refused.code).toBe(1)
  }, 180_000)

  it("downloads again what an interruption truncated and keeps what the storage lost", async () => {
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const damaged = [
      "config/config-v4.json.enc",
      "backup/database.dump.age",
      `erasures/${last.key}/ciphertext.age`,
    ].map((name) => join(work, name))
    const complete = damaged.map((path) => readFileSync(path))
    for (const [index, path] of damaged.entries()) {
      writeFileSync(path, complete[index]!.subarray(0, 100), { mode: 0o600 })
    }
    writeFileSync(join(work, ".tmp", "download-package"), "partial", { mode: 0o600 })
    const repaired = await fetchBackup()
    expect(repaired.code, repaired.stderr).toBe(0)
    expect(damaged.map((path) => readFileSync(path))).toEqual(complete)
    expect(readdirSync(join(work, ".tmp"))).toEqual([])

    // A batch that does not verify and that the storage does not have is evidence of a loss.
    const orphan = join(work, "erasures", "20260101T000000000Z-local")
    mkdirSync(orphan, { mode: 0o700 })
    writeFileSync(join(orphan, "envelope.json"), "{}", { mode: 0o600 })
    writeFileSync(join(orphan, "ciphertext.age"), "partial", { mode: 0o600 })
    expect((await fetchBackup()).code).toBe(0)
    expect(readFileSync(join(orphan, "ciphertext.age"), "utf8")).toBe("partial")
    await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    expect((await run("restore-backup", ["load", "--dry-run"])).stderr).toContain(
      "erasure batch 20260101T000000000Z-local is invalid"
    )
  }, 180_000)

  it("releases a database whose erasures were pending or only known by the backup", async () => {
    const pendingId = await insertMessage()
    await requestErasure(pendingId, "pending")
    const url = await readyForVerify()
    const outcome = (target: string) =>
      withPool(target, async (pool) => {
        const { rows } = await pool.query<{ messages: number; pending: number }>(
          `select (select count(*)::int from app.contact_message
                    where id = any($1::uuid[]) and message is not null) as messages,
                  (select count(*)::int from app.erasure_registry where state = 'pending') as pending`,
          [[erasedId, pendingId]]
        )
        return rows[0]
      })
    expect(await outcome(url)).toEqual({ messages: 0, pending: 0 })

    // No batch survived: the owner accepts the interval, and the registry of the backup decides.
    const storage = bucketStorage()
    const other = await backupOfYesterday(storage)
    backupId = other.manifest.id
    rmSync(work, { recursive: true, force: true })
    expect((await run("fetch-backup", ["--set", `daily/${other.date}`])).code).toBe(0)
    rmSync(join(work, "erasures"), { recursive: true, force: true })
    const target = await newTarget()
    authorize({
      kind: "total-loss",
      lossAt: at(-1),
      acceptUncovered: { reason: "synthetic loss of every batch", confirmedAt: at(-1) },
    })
    await completeRestoration(target)
    expect(await outcome(target)).toEqual({ messages: 0, pending: 0 })
  }, 240_000)

  it("keeps the loaded database when the load of another one is only simulated", async () => {
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    expect((await execute("load")).code).toBe(0)
    await runMigrations(url)
    await newTarget()
    codeOf(await run("restore-backup", ["load", "--dry-run"]))
    env.PORTFOLIO_RESTORE_DATABASE_URL = url
    const merged = await execute("merge")
    expect(merged.code, merged.stderr).toBe(0)
  }, 180_000)

  const relations = async (url: string): Promise<number> =>
    withPool(url, async (pool) => {
      const { rows } = await pool.query<{ total: number }>(
        `select count(*)::int as total from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname in ('app', 'auth', 'pgboss', 'public')`
      )
      return rows[0]!.total
    })

  const restoreOwner = (url: string) =>
    withPool(url, (pool) =>
      bootstrapOwner(createDatabase({ client: pool }), {
        organizationId,
        organizationName: "Synthetic Organization",
        email: "owner@example.com",
        name: "Synthetic Owner",
      })
    )
  // Every stage after the authorization, up to the release of the database.
  const completeRestoration = async (url: string): Promise<void> => {
    const loaded = await execute("load")
    expect(loaded.code, loaded.stderr).toBe(0)
    await runMigrations(url)
    const merged = await execute("merge")
    expect(merged.code, merged.stderr).toBe(0)
    await restoreOwner(url)
    const verified = await run("restore-backup", ["verify"])
    expect(verified.code, verified.stderr).toBe(0)
  }

  // Load, migrate, merge, bootstrap and verify, for the checks that must refuse a tampered database.
  const readyForVerify = async (): Promise<string> => {
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    await completeRestoration(url)
    return url
  }

  it("requires a new simulation when any part of the plan changes before the confirmation", async () => {
    const first = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    const base = { kind: "total-loss", lossAt: first.coverageAt }
    authorize(base)
    const code = codeOf(await run("restore-backup", ["load", "--dry-run"]))
    const mismatch = /the confirmation code does not match this backup, database and plan/
    const refused = async (
      label: string,
      overrides: Record<string, string | undefined> = {},
      target = url
    ): Promise<void> => {
      authorize(base)
      const attempt = await run("restore-backup", ["load", "--confirm", code], {
        PORTFOLIO_RESTORE_DATABASE_URL: target,
        ...overrides,
      })
      expect(attempt.code, label).toBe(1)
      expect(attempt.stderr, label).toMatch(mismatch)
      expect(await relations(target), label).toBe(0)
    }
    // Another authorization window or confirmation instant.
    authorize(base, { window: { from: at(-2 * HOUR), to: at(2 * HOUR) } })
    expect((await run("restore-backup", ["load", "--confirm", code])).stderr).toMatch(mismatch)
    authorize(base, { confirmedAt: at(-2 * HOUR) })
    expect((await run("restore-backup", ["load", "--confirm", code])).stderr).toMatch(mismatch)
    // Another source, including the total-loss exception accepted by the owner.
    authorize({ kind: "available", stoppedAt: first.coverageAt, finalBatch: first.key })
    expect((await run("restore-backup", ["load", "--confirm", code])).stderr).toMatch(mismatch)
    authorize({
      kind: "total-loss",
      lossAt: at(0),
      acceptUncovered: { reason: "synthetic incident", confirmedAt: at(-1) },
    })
    expect((await run("restore-backup", ["load", "--confirm", code])).stderr).toMatch(mismatch)
    expect(await relations(url)).toBe(0)
    // Another coverage window.
    authorize({
      kind: "total-loss",
      lossAt: new Date(Date.parse(first.coverageAt) + 600_000).toISOString(),
    })
    expect((await run("restore-backup", ["load", "--confirm", code])).stderr).toMatch(mismatch)
    // Another active configuration inventory.
    const inventory = JSON.parse(readFileSync(env.PORTFOLIO_CONFIG_INVENTORY_FILE!, "utf8")) as {
      packages: Record<string, { sha256: string; size: string }>
    }
    const otherInventory = privateFile("inventory-other.json", {
      ...inventory,
      packages: { ...inventory.packages, "5": { sha256: "b".repeat(64), size: "1" } },
    })
    await refused("other configuration", { PORTFOLIO_CONFIG_INVENTORY_FILE: otherInventory })
    // Another target database.
    const otherUrl = await newTarget()
    env.PORTFOLIO_RESTORE_DATABASE_URL = url
    await refused("other target", {}, otherUrl)
    // Another batch: a new export downloaded between the simulation and the confirmation.
    expect((await exportErasures()).key).not.toBe(first.key)
    expect((await fetchBackup()).code).toBe(0)
    await refused("new batch")
    // Nothing above changed the plan in force: the code from the last simulation loads.
    authorize(base)
    expect(await relations(url)).toBe(0)
    expect((await run("restore-backup", ["load", "--confirm", code])).stderr).toMatch(mismatch)
    const fresh = codeOf(await run("restore-backup", ["load", "--dry-run"]))
    const loaded = await run("restore-backup", ["load", "--confirm", fresh])
    expect(loaded.code, loaded.stderr).toBe(0)

    // The same for the merge: a new batch after its simulation needs a new one.
    await runMigrations(url)
    const mergeCode = codeOf(await run("restore-backup", ["merge", "--dry-run"]))
    expect((await exportErasures()).key).toBeTruthy()
    expect((await fetchBackup()).code).toBe(0)
    const erasureOperation = await database.pool
      .query<{
        id: string
      }>(
        "select id::text as id from app.operation where resource_id = $1 and action = 'contact-message.erase' order by created_at desc limit 1",
        [erasedId]
      )
      .then(({ rows }) => rows[0]!.id)
    const beforeMerge = await withPool(url, async (pool) => {
      const { rows } = await pool.query(
        `select (select count(*)::int from app.erasure_registry) as entries,
                (select count(*)::int from app.erasure_registry where operation_id = $1) as own,
                (select erased_at is not null from app.contact_message where id = $2) as erased`,
        [erasureOperation, erasedId]
      )
      return rows[0]!
    })
    const refusedMerge = await run("restore-backup", ["merge", "--confirm", mergeCode])
    expect(refusedMerge.code).toBe(1)
    expect(refusedMerge.stderr).toMatch(mismatch)
    expect(
      await withPool(url, async (pool) => {
        const { rows } = await pool.query(
          `select (select count(*)::int from app.erasure_registry) as entries,
                  (select count(*)::int from app.erasure_registry where operation_id = $1) as own,
                  (select erased_at is not null from app.contact_message where id = $2) as erased`,
          [erasureOperation, erasedId]
        )
        return rows[0]!
      })
    ).toEqual(beforeMerge)
    authorize(
      { ...base, kind: "total-loss", lossAt: first.coverageAt },
      { confirmedAt: at(-2 * HOUR) }
    )
    const mergeTampered = await run("restore-backup", ["merge", "--confirm", mergeCode])
    expect(mergeTampered.stderr).toMatch(mismatch)
    const freshMerge = codeOf(await run("restore-backup", ["merge", "--dry-run"]))
    const merged = await run("restore-backup", ["merge", "--confirm", freshMerge])
    expect(merged.code, merged.stderr).toBe(0)
  }, 240_000)

  it("shares one lock on the working directory between download and restoration", async () => {
    expect((await exportErasures()).key).toBeTruthy()
    const sets = await run("fetch-backup", ["--list"])
    expect(sets.code, sets.stderr).toBe(0)
    const daily = sets.stdout.split("\n").find((set) => set.startsWith("daily/"))!
    authorize({ kind: "total-loss", lossAt: at(-60_000) })
    await newTarget()
    rmSync(work, { recursive: true, force: true })
    mkdirSync(work, { mode: 0o700 })
    const { acquireOperationLock } = await import("./lock.ts")
    const lock = await acquireOperationLock(work)
    const before = readdirSync(work)
    try {
      const fetch = await run("fetch-backup", ["--set", daily])
      expect(fetch.code).toBe(1)
      expect(fetch.stderr).toContain("already running")
      const restore = await run("restore-backup", ["load", "--dry-run"])
      expect(restore.code).toBe(1)
      expect(restore.stderr).toContain("already running")
      expect(readdirSync(work)).toEqual(before)
    } finally {
      lock.release()
    }
  }, 120_000)

  it("keeps the clear dump in memory and sweeps its residue in the next process", async () => {
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    const code = codeOf(await run("restore-backup", ["load", "--dry-run"]))
    const marker = join(root, "restore-started")
    const pidFile = join(root, "restore-pid")
    const slow = join(root, "slow-bin")
    mkdirSync(slow)
    const hanging = join(slow, "pg_restore")
    writeFileSync(
      hanging,
      `#!/bin/sh
if [ "$1" = "--list" ]; then
  exec "${tools.pgRestore}" "$@"
fi
echo $$ > "${pidFile}"
touch "${marker}"
sleep 30
`,
      { mode: 0o700 }
    )
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${slow}:${tools.directory}:${process.env.PATH}`,
      ...env,
    }
    const child = spawn(
      process.execPath,
      [
        "--conditions=development",
        fileURLToPath(new URL("./cli/restore-backup.ts", import.meta.url)),
        "load",
        "--confirm",
        code,
      ],
      { env: childEnv, stdio: ["ignore", "ignore", "pipe"] }
    )
    let stderr = ""
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const memoryRoot = env.PORTFOLIO_TEMP_DIRECTORY!
    const clearDumpsOnDisk = (directory: string): string[] => {
      if (!existsSync(directory)) return []
      const found: string[] = []
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.name === "database.dump" && !directory.startsWith(memoryRoot)) found.push(path)
        else if (entry.isDirectory()) found.push(...clearDumpsOnDisk(path))
      }
      return found
    }
    let pid = 0
    try {
      const deadline = Date.now() + 20_000
      const clearInMemory = () =>
        readdirSync(memoryRoot).some((entry) =>
          existsSync(join(memoryRoot, entry, "database.dump"))
        )
      while (!existsSync(marker) || !clearInMemory()) {
        if (Date.now() > deadline) throw new Error(`restore did not reach pg_restore (${stderr})`)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      // The clear dump exists only in the memory-backed directory, never in the working tree.
      expect(clearDumpsOnDisk(root)).toEqual([])
      expect(clearDumpsOnDisk(work)).toEqual([])
      pid = Number(readFileSync(pidFile, "utf8"))
      child.kill("SIGKILL")
      await once(child, "close")
    } finally {
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {
          // already gone
        }
      }
    }
    // SIGKILL leaves the clear dump only in memory; the next process sweeps it before refusing.
    expect(readdirSync(memoryRoot).some((entry) => entry.startsWith("portfolio-restore-"))).toBe(
      true
    )
    const next = await run("restore-backup", ["load", "--dry-run"])
    // The dead lock was reclaimed, the residue swept, and the interrupted target was never loaded.
    expect(next.code, next.stderr).toBe(0)
    expect(readdirSync(memoryRoot)).toEqual([])
    expect(clearDumpsOnDisk(root)).toEqual([])
    expect(await relations(env.PORTFOLIO_RESTORE_DATABASE_URL!)).toBe(0)
  }, 180_000)

  it("refuses a database tampered in each check before releasing traffic", async () => {
    const url = await readyForVerify()
    const tamperId = randomUUID()
    const registry = await withPool(url, async (pool) => {
      const { rows } = await pool.query<{
        operation_id: string
        organization_id: string
        message_id: string
      }>(
        "select operation_id::text as operation_id, organization_id::text as organization_id, message_id::text as message_id from app.erasure_registry order by sequence"
      )
      return rows
    })
    const one = registry[0]!
    const passing = await run("restore-backup", ["verify"])
    expect(passing.code, passing.stderr).toBe(0)
    const cases: ReadonlyArray<readonly [string, string, string, RegExp]> = [
      [
        "session",
        `insert into auth.session (id, expires_at, token, user_id)
         select 'tampered-session', now() + interval '1 day', 't', id from auth.user limit 1`,
        "delete from auth.session",
        /an old session is still valid/,
      ],
      [
        "verification",
        `insert into auth.verification (id, identifier, value, expires_at)
         values ('tampered-verification', 'i', 'v', now() + interval '1 day')`,
        "delete from auth.verification",
        /an old verification is still valid/,
      ],
      [
        "OAuth token",
        `update auth.account set access_token = 'tampered'`,
        "update auth.account set access_token = null, refresh_token = null, id_token = null, password = null",
        /an old OAuth token or password is still stored/,
      ],
      [
        "password",
        `update auth.account set password = 'tampered'`,
        "update auth.account set access_token = null, refresh_token = null, id_token = null, password = null",
        /an old OAuth token or password is still stored/,
      ],
      [
        "submission record",
        `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
           idempotency_key, request_hash, status, created_at)
         values ('${organizationId}', '${tamperId}', 'user:x', 'contact-message.submit', 'contact-message',
           '${erasedId}', '${randomUUID()}', 'h', 'succeeded', now())`,
        `delete from app.operation where id = '${tamperId}'`,
        /an erased message still has its submission record/,
      ],
      [
        "pending operation",
        `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
           idempotency_key, request_hash, status, created_at)
         values ('${organizationId}', '${tamperId}', 'user:x', 'contact-message.erase', 'contact-message',
           '${keptId}', '${randomUUID()}', 'h', 'pending', now())`,
        `delete from app.operation where id = '${tamperId}'; delete from app.erasure_registry where operation_id = '${tamperId}'`,
        /an inherited erasure is still pending/,
      ],
      [
        "erasure job",
        `insert into pgboss.job (name, data) values ('contact.erase',
           jsonb_build_object('organizationId', '${one.organization_id}', 'operationId', '${one.operation_id}'))`,
        `delete from pgboss.job where data->>'operationId' = '${one.operation_id}'`,
        /an inherited erasure job is still queued/,
      ],
      [
        "sequence",
        `select setval('app.erasure_registry_sequence', 1, false)`,
        `select setval('app.erasure_registry_sequence',
           (select max(sequence) from app.erasure_registry), true)`,
        /the erasure sequence went back/,
      ],
      [
        "erased message intact",
        `update app.contact_message set erased_at = null, name = 'Synthetic Person',
           email = 'person@example.com', message = 'back' where id = '${erasedId}'`,
        `update app.contact_message set erased_at = now(), name = null, email = null, message = null
           where id = '${erasedId}'`,
        /an erased message still has its content/,
      ],
      [
        "denied message erased",
        `update app.contact_message set name = null, email = null, message = null, erased_at = now()
           where id = '${keptId}'`,
        `update app.contact_message set name = 'Synthetic Person', email = 'person@example.com',
           message = 'Synthetic text', erased_at = null where id = '${keptId}'`,
        /a denied request erased its message/,
      ],
      [
        "registry entry",
        `delete from app.erasure_registry where operation_id = '${one.operation_id}'`,
        `insert into app.erasure_registry (organization_id, operation_id, message_id, occurred_at,
           state, state_version, reason, sequence)
         select '${one.organization_id}', '${one.operation_id}', '${one.message_id}', now(),
           'done', 2, null, nextval('app.erasure_registry_sequence')`,
        /does not contain every known erasure/,
      ],
      [
        "owner grant",
        `update app.access_grant set revoked_at = now() where revoked_at is null`,
        `update app.access_grant set revoked_at = null where id = (select id from app.access_grant order by created_at desc limit 1)`,
        /exactly one active owner grant/,
      ],
    ]
    for (const [name, breakIt, undo, message] of cases) {
      await withPool(url, (pool) => pool.query(breakIt))
      const refused = await run("restore-backup", ["verify"])
      expect(refused.code, name).toBe(1)
      expect(refused.stderr, name).toMatch(message)
      await withPool(url, async (pool) => {
        for (const statement of undo
          .split(";")
          .map((part) => part.trim())
          .filter(Boolean)) {
          await pool.query(statement)
        }
      })
      const restored = await run("restore-backup", ["verify"])
      expect(restored.code, `${name}: ${restored.stderr}`).toBe(0)
    }
  }, 300_000)

  it("replaces a regressed final export only with the confirmations of both jobs", async () => {
    const complete = await exportErasures()
    const extraMessage = await insertMessage()
    // The accessible original database lost its registry and only knows the later request.
    await database.adminPool.query("delete from app.erasure_registry")
    await database.adminPool.query("select setval('app.erasure_registry_sequence', 1, false)")
    await requestErasure(extraMessage, "succeeded")
    const regressed = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    const source = { kind: "available", stoppedAt: regressed.coverageAt, finalBatch: regressed.key }
    const fixed = { confirmedAt: at(-60_000), window: { from: at(-HOUR), to: at(HOUR) } }
    authorize(source, fixed)
    const refused = await run("restore-backup", ["load", "--dry-run"])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toMatch(
      /sequence regressed\nThe original [\s\S]*restore-backup recompose/
    )

    const mismatch = "recomposition confirmation code does not match"
    const code = codeOf(await run("restore-backup", ["recompose", "--dry-run"]))
    expect(existsSync(join(work, "recompose"))).toBe(false)
    authorize(source, { ...fixed, window: { from: at(-2 * HOUR), to: at(2 * HOUR) } })
    expect((await run("restore-backup", ["recompose", "--confirm", code])).stderr).toContain(
      mismatch
    )
    authorize(source, fixed)
    const requested = await run("restore-backup", ["recompose", "--confirm", code])
    expect(requested.code, requested.stderr).toBe(0)

    // The job that signs sees neither the age identity nor the rest of the working directory.
    const sign = (args: string[]) =>
      run("erasure-recompose", args, {
        PORTFOLIO_RECOMPOSITION_DIRECTORY: join(work, "recompose"),
        PORTFOLIO_RESTORATION_DIRECTORY: undefined,
        PORTFOLIO_AGE_IDENTITY_FILE: undefined,
        PORTFOLIO_AGE_RECIPIENT: undefined,
        PORTFOLIO_RESTORE_DATABASE_URL: undefined,
      })
    const storage = bucketStorage()
    const batches = await storage.listKeys("erasures/")
    const firstCode = codeOf(await sign(["--dry-run"]))
    // An interrupted or repeated request replaces the previous one, and its code no longer signs.
    expect((await run("restore-backup", ["recompose", "--confirm", code])).code).toBe(0)
    expect((await sign(["--confirm", firstCode])).stderr).toContain(mismatch)
    const signCode = codeOf(await sign(["--dry-run"]))
    const ciphertext = join(work, "recompose", "ciphertext.age")
    const bytes = readFileSync(ciphertext)
    writeFileSync(ciphertext, bytes.subarray(1))
    expect((await sign(["--confirm", signCode])).stderr).toContain(
      "recomposition request does not match its content"
    )
    writeFileSync(ciphertext, bytes)
    expect(await storage.listKeys("erasures/")).toEqual(batches)
    const signed = await sign(["--confirm", signCode])
    expect(signed.code, signed.stderr).toBe(0)
    const newKey = /final batch published: key=(\S+)/.exec(signed.stdout)![1]!
    const audit = readFileSync(join(work, "recompose", "audit.jsonl"), "utf8")
    expect(
      audit
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { result: string }).result)
    ).toEqual(["started", "completed"])

    expect((await fetchBackup()).stdout).toContain(`latest erasure batch: key=${newKey}`)
    authorize({ ...source, finalBatch: newKey }, fixed)
    await completeRestoration(url)
    const { rows: known } = await database.pool.query<{ id: string }>(
      `select id::text as id from app.operation
        where resource_id = any($1::uuid[]) and action = 'contact-message.erase'`,
      [[erasedId, extraMessage]]
    )
    expect(known).toHaveLength(2)
    // The erasure forgotten by the original database and the one that only it knew.
    await withPool(url, async (pool) => {
      const { rows } = await pool.query(
        `select (select count(*)::int from app.erasure_registry
                  where state = 'done' and operation_id = any($1::uuid[])) as done,
                (select message from app.contact_message where id = $2) as message`,
        [known.map(({ id }) => id), erasedId]
      )
      expect(rows).toEqual([{ done: 2, message: null }])
    })
    expect(complete.key).not.toBe(newKey)
  }, 300_000)
})
