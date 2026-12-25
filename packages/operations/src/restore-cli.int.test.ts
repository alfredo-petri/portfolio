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
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest"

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
      PORTFOLIO_TEMP_DIRECTORY: join(root, "backup-temp"),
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
    await database.pool.query(
      `insert into auth.user (id, name, email, email_verified)
       values ($1, 'Synthetic Owner', $2, true)`,
      [randomUUID(), `${randomUUID()}@example.com`]
    )
    const backup = await run("external-backup", [], { DATABASE_URL: database.backupUrl })
    expect(backup.code, backup.stderr).toBe(0)
    backupId = /completed: (\S+)/.exec(backup.stdout)![1]!
    // Everything below happens after the backup.
    await requestErasure(erasedId, "succeeded")
    await requestErasure(keptId, "denied")
  }, 120_000)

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
    await withPool(url, (pool) =>
      bootstrapOwner(createDatabase({ client: pool }), {
        organizationId,
        organizationName: "Synthetic Organization",
        email: "owner@example.com",
        name: "Synthetic Owner",
      })
    )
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

    const storage = new S3Storage({
      endpoint: env.PORTFOLIO_R2_ENDPOINT!,
      bucket: env.PORTFOLIO_R2_BUCKET!,
      region: env.PORTFOLIO_R2_REGION!,
      accessKeyId: env.PORTFOLIO_R2_ACCESS_KEY_ID!,
      secretAccessKey: env.PORTFOLIO_R2_SECRET_ACCESS_KEY!,
    })
    await storage.putObject(
      "erasures/20990101T000000000Z-interrupted/ciphertext.age",
      new Uint8Array([1])
    )
    const incomplete = await fetchBackup()
    expect(incomplete.code).toBe(1)
    expect(incomplete.stderr).toContain("erasures/20990101T000000000Z-interrupted (newer than")
    const yesterday = new ManualClock(Date.now() - 24 * HOUR)
    const other = await createExternalBackup({
      storage,
      connectionString: database.backupUrl,
      clock: yesterday,
      ageRecipient: env.PORTFOLIO_AGE_RECIPIENT!,
      signingPrivateKey: env.PORTFOLIO_SIGNING_PRIVATE_KEY!,
      keyRef: KEY_REF,
      configVersion: 4,
      configSha256: env.PORTFOLIO_CONFIG_SHA256!,
      configSize: env.PORTFOLIO_CONFIG_SIZE!,
      erasureDestination: createS3ErasureDestination(storage),
      tempRoot: join(root, "other-temp"),
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    })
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
})
