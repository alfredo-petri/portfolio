import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  chmodSync,
  cpSync,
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

import { Encrypter } from "age-encryption"
import pg from "pg"
import { z } from "zod"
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
import { downloadRestoration } from "./backup-download.ts"
import { ManualClock } from "./clock.ts"
import { uploadConfigPackage } from "./config-package.ts"
import {
  canonicalJson,
  decryptAge,
  generateAgeIdentity,
  generateEd25519KeyPair,
  signJson,
} from "./crypto.ts"
import { createLocalErasureDestination, createS3ErasureDestination } from "./erasure-destination.ts"
import { createExternalBackup } from "./external-backup.ts"
import type { ErasureEntry } from "./formats.ts"
import { createLocalBackup } from "./local-backup.ts"
import { signRecomposition } from "./recomposition.ts"
import type { ConfigInventory } from "./restoration-config.ts"
import { createSealedState } from "./restoration-state.ts"
import { ObjectStorageError, S3Storage, sendSignedS3Request, type S3ObjectStorage } from "./s3.ts"
import { ALREADY_MERGED } from "./staged-restoration.ts"
import { runGroup } from "./testing/processes.ts"
import {
  commandOf,
  COMMANDS,
  inputsOf,
  type Command,
  type CommandInputs,
  type InputOf,
} from "./testing/command-inputs.ts"
import { createTestBucket, startTestS3, type TestS3 } from "./testing/s3.ts"
import { runGuideSql } from "./testing/guide-sql.ts"
import { requestErasureAsOwner } from "./testing/owner-request.ts"
import { createPgToolWrappers } from "./testing/pg-tools.ts"

const KEY_REF = "host-ed25519:test-1"
const HOUR = 3_600_000
const at = (offset: number): string => new Date(Date.now() + offset).toISOString()

// One way of changing each input of a command between its simulation and its confirmation.
type Change = {
  apply?: () => unknown
  // Arguments of the attempt, when they are what changes.
  args?: string[]
  // Most changes are found by the code. Some are refused even earlier, for a reason of their own.
  refusal?: RegExp
}
type Changes<C extends Command> = Record<InputOf<C>, Change>
const MISMATCH = /confirmation code does not match/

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
  const recorded = join(mkdtempSync(join(tmpdir(), "portfolio-recorded-inputs-")), "inputs.jsonl")

  beforeAll(async () => {
    s3 = await startTestS3()
  })
  afterAll(async () => {
    s3?.cleanup()
    tools.cleanup()
    for (const name of databases) await dropDatabase(inject("adminDatabaseUrl"), name)
    rmSync(join(recorded, ".."), { recursive: true, force: true })
  })

  const run = async (
    cli: string,
    args: string[],
    overrides: Record<string, string | undefined> = {}
  ): Promise<Outcome> => {
    const {
      status: code,
      stdout,
      stderr,
    } = await runGroup(
      process.execPath,
      [
        "--conditions=development",
        "--import",
        fileURLToPath(new URL("./testing/record-inputs.ts", import.meta.url)),
        fileURLToPath(new URL(`./cli/${cli}.ts`, import.meta.url)),
        ...args,
      ],
      {
        env: {
          RECORD_INPUTS_FILE: recorded,
          RECORD_INPUTS_ROOT: overrides.PORTFOLIO_RESTORATION_DIRECTORY ?? work,
          PATH: `${tools.directory}:${process.env.PATH}`,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          PORTFOLIO_DOCKER_CONTEXT: process.env.PORTFOLIO_DOCKER_CONTEXT,
          ...env,
          ...overrides,
        },
        timeout: 150_000,
      }
    )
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
  const requestErasure = async (
    messageId: string,
    status: "pending" | "succeeded" | "denied"
  ): Promise<string> => {
    const operationId = randomUUID()
    await database.pool.query(
      `insert into app.operation
         (organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key,
          request_hash, status, result, created_at, completed_at)
       values ($1, $2, 'user:example-owner', 'contact-message.erase', 'contact-message', $3, $4,
               'hash', $5, $6::jsonb, now(), case when $5 = 'pending' then null else now() end)`,
      [
        organizationId,
        operationId,
        messageId,
        randomUUID(),
        status,
        status === "denied" ? '{"reason":"grant_revoked"}' : null,
      ]
    )
    return operationId
  }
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
  // Changes one input at a time. What the table puts in the code must be refused without effect, and
  // what it leaves out must keep the code: both columns of the table are proved.
  const alternateKeyChanges = () => ({
    "env:PORTFOLIO_SIGNING_KEY_REF": {
      apply: () => {
        env.PORTFOLIO_SIGNING_KEY_REF = "other:1"
      },
    },
    "env:PORTFOLIO_SIGNING_PUBLIC_KEY": {
      apply: () => {
        env.PORTFOLIO_SIGNING_PUBLIC_KEY = generateEd25519KeyPair().publicKey
      },
    },
  })

  const proveInputs = async <C extends Command>(
    command: C,
    args: string[],
    changes: Changes<C>,
    { restore, unchanged }: { restore: () => unknown; unchanged: () => Promise<unknown> }
  ): Promise<string> => {
    const cli = command.split(" ")[0]!
    const plan = async (): Promise<string> => codeOf(await run(cli, [...args, "--dry-run"]))
    const code = await plan()
    const before = await unchanged()
    const rows = inputsOf(command)
    expect(Object.keys(changes).sort()).toEqual(rows.map(({ id }) => id).sort())
    for (const { id, input } of rows) {
      const { apply, args: otherArgs, refusal } = changes[id as InputOf<C>]
      await apply?.()
      if (input.digest) {
        const attempt = await run(cli, [...(otherArgs ?? args), "--confirm", code])
        expect(attempt.code, `${command} ${id}`).toBe(1)
        expect(attempt.stderr, `${command} ${id}`).toMatch(refusal ?? MISMATCH)
      } else expect(await plan(), `${command} ${id}`).toBe(code)
      await restore()
      expect(await unchanged(), `${command} ${id}`).toEqual(before)
    }
    // With everything back as it was the code still works, so each refusal had a single cause.
    expect(await plan()).toBe(code)
    return code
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
  // Nothing of the product removes an object: here it stands for the lifecycle, or for a damage.
  const removeFromBucket = async (key: string): Promise<void> => {
    await sendSignedS3Request(
      {
        endpoint: env.PORTFOLIO_R2_ENDPOINT!,
        bucket: env.PORTFOLIO_R2_BUCKET!,
        region: env.PORTFOLIO_R2_REGION!,
        accessKeyId: env.PORTFOLIO_R2_ACCESS_KEY_ID!,
        secretAccessKey: env.PORTFOLIO_R2_SECRET_ACCESS_KEY!,
      },
      { method: "DELETE", path: `/${env.PORTFOLIO_R2_BUCKET!}/${key}` }
    )
  }
  // Another set of the same bucket, with the database as it is now.
  const backupOfYesterday = (storage: S3Storage, connectionString = database.backupUrl) =>
    createExternalBackup({
      storage,
      connectionString,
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
    const fetched = await run("fetch-backup", ["--set", daily])
    // The operator compares both counts right before the load.
    const complete = /^batches in the storage: .+$/m.exec(sets.stdout)
    expect(complete, sets.stdout).not.toBeNull()
    if (fetched.code === 0) expect(fetched.stdout.split("\n")).toContain(complete![0])
    return fetched
  }

  it("restores after a total loss without bringing back an erasure made after the backup", async () => {
    const last = await exportErasures()
    const fetched = await fetchBackup()
    expect(fetched.code, fetched.stderr).toBe(0)
    expect(fetched.stdout).toContain(`latest erasure batch: key=${last.key}`)
    expect(statSync(join(work, "backup", "database.dump.age")).mode & 0o777).toBe(0o600)

    const onDisk = mkdtempSync("/var/tmp/portfolio-restore-cli-")
    env.PORTFOLIO_RESTORED_CONFIG_FILE = join(onDisk, "config.json")
    expect((await run("restore-backup", ["config"])).stderr).toContain(
      "PORTFOLIO_RESTORED_CONFIG_FILE must be in memory"
    )
    expect(readdirSync(onDisk)).toEqual([])
    rmSync(onDisk, { recursive: true })
    env.PORTFOLIO_RESTORED_CONFIG_FILE = join(memory(), "config.json")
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
    const loadedState = readFileSync(join(work, "state", "restoration.json"))
    const merged = await execute("merge")
    expect(merged.code, merged.stderr).toBe(0)
    expect(merged.stdout).toContain("erased=1")

    // The process died between the commit and its own record: repeating changes nothing else.
    writeFileSync(join(work, "state", "restoration.json"), loadedState)
    const remerged = await execute("merge")
    expect(remerged.code, remerged.stderr).toBe(0)

    // Without the bootstrap, and with a session that came back, the database is not released.
    const ownerless = await run("restore-backup", ["verify"])
    expect(ownerless.stderr).toContain("run bootstrap-owner")
    expect(ownerless.stderr).not.toContain("restore again")
    await restoreOwner(url)
    const tampered: ReadonlyArray<readonly [string, string, string]> = [
      [
        "update app.contact_message set erased_at = null, name = 'n', email = 'e', message = 'm' where id = $1",
        "update app.contact_message set erased_at = now(), name = null, email = null, message = null where id = $1",
        "an erased message has its content",
      ],
      [
        "update app.erasure_registry set state = 'denied', reason = 'denied' where message_id = $1",
        "update app.erasure_registry set state = 'done', reason = null where message_id = $1",
        "the registry does not contain a known erasure",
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
    expect(repeated.stderr).toContain(ALREADY_MERGED)
    expect(readdirSync(join(work, ".tmp"))).toEqual([])
    const audit = readFileSync(join(work, "state", "audit.jsonl"), "utf8")
    for (const secret of secrets) expect(audit).not.toContain(secret)
  }, 180_000)

  it("goes on to the owner and the last check after a merge that died, without repeating it", async () => {
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    expect((await execute("load")).code).toBe(0)
    await runMigrations(url)
    const code = codeOf(await run("restore-backup", ["merge", "--dry-run"]))
    expect((await run("restore-backup", ["merge", "--confirm", code])).code).toBe(0)
    const stateFile = join(work, "state", "restoration.json")
    const owners = () =>
      withPool(url, async (pool) => {
        const { rows } = await pool.query<{ id: string }>(
          "select id::text from app.access_grant where revoked_at is null"
        )
        return rows.map(({ id }) => id)
      })

    // The process died after its record: nothing is repeated, before and after the owner exists.
    const recorded = readFileSync(stateFile)
    for (const step of ["before the owner", "after the owner"]) {
      const before = await owners()
      expect(before, step).toHaveLength(step === "before the owner" ? 0 : 1)
      for (const args of [
        ["merge", "--dry-run"],
        ["merge", "--confirm", code],
        ["load", "--dry-run"],
      ]) {
        const refused = await run("restore-backup", args)
        expect(refused.code, step).toBe(1)
        expect(refused.stderr, step).toContain(ALREADY_MERGED)
      }
      expect(await owners(), step).toEqual(before)
      expect(readFileSync(stateFile), step).toEqual(recorded)
      await restoreOwner(url)
    }
    const verified = await run("restore-backup", ["verify"])
    expect(verified.code, verified.stderr).toBe(0)

    // The process died after the commit and before its record, and the owner was created anyway.
    const identity = readFileSync(env.PORTFOLIO_AGE_IDENTITY_FILE!, "utf8").split("\n")[1]!
    const sealed = createSealedState(join(work, "state"), identity)
    const state = sealed.read("restoration.json", z.looseObject({}))!
    sealed.write("restoration.json", { ...state, phase: "merging", expected: null })
    const early = await run("restore-backup", ["verify"])
    expect(early.code).toBe(1)
    expect(early.stderr).toContain("run merge first")
    const again = await execute("merge")
    expect(again.code, again.stderr).toBe(0)
    // Repeating it takes the access away again, and the last check asks for the owner.
    expect(await owners()).toEqual([])
    expect((await run("restore-backup", ["verify"])).stderr).toContain("run bootstrap-owner")
    await restoreOwner(url)
    const finished = await run("restore-backup", ["verify"])
    expect(finished.code, finished.stderr).toBe(0)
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
    expect(existsSync(join(work, "state", "restoration.json"))).toBe(false)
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

  it("downloads again what an interruption truncated and replaces the copies", async () => {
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

  it("requires a new simulation when any input of the load or of the merge changes", async () => {
    const first = await exportErasures()
    await requestErasure(await insertMessage(), "succeeded")
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    const otherUrl = await newTarget()
    const loss = { kind: "total-loss", lossAt: last.coverageAt }
    const fixed = { confirmedAt: at(-60_000), window: { from: at(-HOUR), to: at(HOUR) } }
    authorize(loss, fixed)
    env.PORTFOLIO_RESTORE_DATABASE_URL = url
    const plannedEnv = { ...env }
    const pristine = join(root, "pristine")
    // The state directory stays the same one: its identity is part of the plan.
    const save = (): void => {
      rmSync(pristine, { recursive: true, force: true })
      cpSync(work, pristine, { recursive: true, preserveTimestamps: true })
    }
    const restore = (): void => {
      env = { ...plannedEnv }
      authorize(loss, fixed)
      for (const name of new Set([...readdirSync(work), ...readdirSync(pristine)])) {
        if (name === "state") continue
        rmSync(join(work, name), { recursive: true, force: true })
        if (existsSync(join(pristine, name))) {
          cpSync(join(pristine, name), join(work, name), { recursive: true })
        }
      }
      for (const name of ["restoration.json", "restoration-preview.json"]) {
        rmSync(join(work, "state", name), { force: true })
        if (existsSync(join(pristine, "state", name))) {
          cpSync(join(pristine, "state", name), join(work, "state", name))
        }
      }
    }
    const inventory = JSON.parse(readFileSync(env.PORTFOLIO_CONFIG_INVENTORY_FILE!, "utf8")) as {
      packages: object
    }
    const other = await generateAgeIdentity()
    const older = join(work, "erasures", first.key)
    // The manifest with another harmless field, signed again: everything else still verifies.
    const resignManifest = (): void => {
      const path = join(work, "backup", "backup-manifest.json")
      const { signature: _signature, ...manifest } = JSON.parse(readFileSync(path, "utf8")) as {
        signature: string
        files: { dump: { encryptedAt: string } }
      }
      manifest.files.dump.encryptedAt = "2026-01-01T00:00:00.000Z"
      const signed = signJson(manifest, env.PORTFOLIO_SIGNING_PRIVATE_KEY!)
      writeFileSync(path, JSON.stringify(signed), { mode: 0o600 })
    }
    const rejectCovered = (): void => {
      const directory = join(work, "rejected", "erasures", "20260101T000000000Z-damaged")
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      // Its signature verifies, so its own sequence says that a valid batch covers it.
      cpSync(join(older, "envelope.json"), join(directory, "envelope.json"))
      writeFileSync(join(directory, "ciphertext.age"), "partial", { mode: 0o600 })
    }
    const shared = {
      ...alternateKeyChanges(),
      "env:PORTFOLIO_RESTORATION_DIRECTORY": {
        apply: () => {
          const copy = join(root, "copy")
          rmSync(copy, { recursive: true, force: true })
          cpSync(work, copy, { recursive: true, preserveTimestamps: true })
          env.PORTFOLIO_RESTORATION_DIRECTORY = copy
        },
      },
      "env:PORTFOLIO_SIGNING_PUBLIC_KEYS": {
        apply: () => {
          const keys = JSON.parse(env.PORTFOLIO_SIGNING_PUBLIC_KEYS!) as object
          env.PORTFOLIO_SIGNING_PUBLIC_KEYS = JSON.stringify({
            ...keys,
            "other:1": generateEd25519KeyPair().publicKey,
          })
        },
      },
      // Another identity cannot even open the state that the first one sealed.
      "env:PORTFOLIO_AGE_IDENTITY_FILE": {
        apply: () => {
          env.PORTFOLIO_AGE_IDENTITY_FILE = privateFile("other-identity.txt", other.identity)
        },
        refusal: /restoration state was not written with this age identity/,
      },
      "env:PORTFOLIO_CONFIG_INVENTORY_FILE": {
        apply: () => {
          env.PORTFOLIO_CONFIG_INVENTORY_FILE = privateFile("inventory-other.json", {
            ...inventory,
            packages: { ...inventory.packages, "5": { sha256: "b".repeat(64), size: "1" } },
          })
        },
      },
      "env:PORTFOLIO_RESTORATION_AUTHORIZATION_FILE": {
        apply: () => authorize(loss, { ...fixed, owner: "other-alias" }),
      },
      "env:PORTFOLIO_MAX_COVERAGE_GAP_SECONDS": {
        apply: () => {
          env.PORTFOLIO_MAX_COVERAGE_GAP_SECONDS = "7200"
        },
      },
      "work:backup": { apply: resignManifest },
      "work:config": {
        apply: () => {
          const path = join(work, "config", "config-v4.json.enc")
          writeFileSync(path, `${readFileSync(path, "latin1")}x`, { mode: 0o600 })
        },
        refusal: /config/,
      },
      // An older batch under another name changes neither the union nor the text shown.
      "work:erasures": {
        apply: () => cpSync(older, `${older}-copy`, { recursive: true }),
      },
      "work:hold": {
        apply: () => cpSync(older, join(work, "hold", first.key), { recursive: true }),
      },
      "work:local": {
        apply: () => cpSync(older, join(work, "local", first.key), { recursive: true }),
      },
      "work:rejected": { apply: rejectCovered },
      "world:clock": { apply: () => new Promise((resolve) => setTimeout(resolve, 1_100)) },
    }

    codeOf(await run("restore-backup", ["load", "--dry-run"]))
    save()
    const name = new URL(url).pathname.slice(1)
    const rename = (from: string, to: string): Promise<boolean> =>
      withPool(inject("adminDatabaseUrl"), (pool) =>
        pool.query(`alter database "${from}" rename to "${to}"`).then(
          () => true,
          () => false
        )
      )
    const empty = async () => [await relations(url), await relations(otherUrl)]
    const loadCode = await proveInputs(
      "restore-backup load",
      ["load"],
      {
        ...shared,
        "arguments:stage": { args: ["merge"], refusal: /run load first/ },
        "env:PORTFOLIO_EXPECTED_MIGRATIONS_HASH": {
          apply: () => {
            env.PORTFOLIO_EXPECTED_MIGRATIONS_HASH = "0".repeat(32)
          },
        },
        "env:PORTFOLIO_RESTORE_DATABASE_URL": {
          apply: () => {
            env.PORTFOLIO_RESTORE_DATABASE_URL = otherUrl
          },
        },
        "env:PORTFOLIO_TEMP_DIRECTORY": {
          apply: () => {
            env.PORTFOLIO_TEMP_DIRECTORY = memory()
          },
        },
        // The start of the restoration, which may be the end of the coverage.
        "work:state": {
          apply: () => rmSync(join(work, "state", "restoration-preview.json")),
        },
        // The same address, but not the same database.
        "world:target database": {
          apply: async () => {
            await rename(name, `${name}_first`)
            await createEmptyDatabase(inject("adminDatabaseUrl"), name)
          },
        },
      },
      {
        restore: async () => {
          restore()
          if ((await rename(`${name}_first`, `${name}_back`)) === false) return
          await dropDatabase(inject("adminDatabaseUrl"), name)
          await rename(`${name}_back`, name)
        },
        unchanged: empty,
      }
    )
    const loaded = await run("restore-backup", ["load", "--confirm", loadCode])
    expect(loaded.code, loaded.stderr).toBe(0)
    await runMigrations(url)
    save()

    const erasures = () =>
      withPool(url, async (pool) => {
        const { rows } = await pool.query(
          `select (select count(*)::int from app.erasure_registry) as entries,
                  (select count(*)::int from app.operation) as operations,
                  (select erased_at is not null from app.contact_message where id = $1) as erased`,
          [erasedId]
        )
        return rows[0] as object
      })
    expect(await erasures()).toMatchObject({ erased: false })
    const planted = randomUUID()
    const restoreMerge = async (): Promise<void> => {
      restore()
      await withPool(url, async (pool) => {
        await pool.query("delete from app.operation where id = $1", [planted])
        await pool.query("delete from app.erasure_registry where operation_id = $1", [planted])
      })
    }
    const mergeCode = await proveInputs(
      "restore-backup merge",
      ["merge"],
      {
        ...shared,
        "arguments:stage": { args: ["load"], refusal: /not empty/ },
        "env:PORTFOLIO_EXPECTED_MIGRATIONS_HASH": {
          apply: () => {
            env.PORTFOLIO_EXPECTED_MIGRATIONS_HASH = "0".repeat(32)
          },
          refusal: /migrations did not reach the expected hash/,
        },
        "env:PORTFOLIO_RESTORE_DATABASE_URL": {
          apply: () => {
            env.PORTFOLIO_RESTORE_DATABASE_URL = otherUrl
          },
          refusal: /is not the one that this restoration loaded/,
        },
        "work:state": {
          apply: () => {
            const path = join(work, "state", "restoration.json")
            const text = readFileSync(path, "utf8")
            expect(text).toContain('"phase":"loaded"')
            writeFileSync(path, text.replace('"phase":"loaded"', '"phase":"merging"'))
          },
          refusal: /restoration state was not written with this age identity, or was changed/,
        },
        "world:target database": {
          apply: () => {
            env.PORTFOLIO_RESTORE_DATABASE_URL = otherUrl
          },
          refusal: /is not the one that this restoration loaded/,
        },
        "world:known erasures": {
          apply: () =>
            withPool(url, (pool) =>
              pool.query(
                `insert into app.operation (organization_id, id, actor_key, action, resource_type,
                   resource_id, idempotency_key, request_hash, status, created_at)
                 values ($1, $2, 'user:x', 'contact-message.erase', 'contact-message', $3, $4, 'h',
                   'pending', now())`,
                [organizationId, planted, keptId, randomUUID()]
              )
            ),
        },
      },
      { restore: restoreMerge, unchanged: erasures }
    )
    const merged = await run("restore-backup", ["merge", "--confirm", mergeCode])
    expect(merged.code, merged.stderr).toBe(0)
  }, 300_000)

  it("shares one lock on the working directory between download and restoration", async () => {
    expect((await exportErasures()).key).toBeTruthy()
    const sets = await run("fetch-backup", ["--list"])
    expect(sets.code, sets.stderr).toBe(0)
    const daily = sets.stdout.split("\n").find((set) => set.startsWith("daily/"))!
    authorize({ kind: "available", stoppedAt: at(-60_000), finalBatch: "none" })
    await newTarget()
    rmSync(work, { recursive: true, force: true })
    mkdirSync(work, { mode: 0o700 })
    const { acquireOperationLock } = await import("./lock.ts")
    const state = join(work, "state")
    const lock = await acquireOperationLock(state)
    env.PORTFOLIO_RESTORED_CONFIG_FILE = join(memory(), "config.json")
    const listed = () => [readdirSync(work), readdirSync(state)]
    const before = listed()
    try {
      const fetch = await run("fetch-backup", ["--set", daily])
      expect(fetch.code).toBe(1)
      expect(fetch.stderr).toContain("already running")
      for (const args of [["load", "--dry-run"], ["recompose", "--dry-run"], ["config"]]) {
        const refused = await run("restore-backup", args)
        expect(refused.code, args[0]).toBe(1)
        expect(refused.stderr, args[0]).toContain("already running")
      }
      const aside = ["--set-aside", "erasures/20260101T000000000Z-local", "--dry-run"]
      expect((await run("fetch-backup", aside)).stderr).toContain("already running")
      expect(existsSync(env.PORTFOLIO_RESTORED_CONFIG_FILE)).toBe(false)
      expect(listed()).toEqual(before)
    } finally {
      lock.release()
    }
  }, 120_000)

  // Runs a stage and does something else between everything that it reads before the lock and the lock.
  const beforeLock = async (
    args: string[],
    meanwhile: () => Promise<unknown>
  ): Promise<Outcome> => {
    const file = join(root, `pause-${randomUUID()}`)
    const running = run("restore-backup", args, {
      NODE_OPTIONS: `--import=${new URL("./testing/pause-at-lock.ts", import.meta.url).href}`,
      PAUSE_AT_LOCK_FILE: file,
    })
    const deadline = Date.now() + 30_000
    while (!existsSync(file)) {
      if (Date.now() > deadline) throw new Error("the stage did not get to the lock")
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    try {
      await meanwhile()
    } finally {
      writeFileSync(`${file}.go`, "")
    }
    return running
  }

  it("reads what a download or the owner changed before the lock, in every stage", async () => {
    const first = await exportErasures()
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    const loss = { kind: "total-loss", lossAt: last.coverageAt }
    authorize(loss)
    const state = () =>
      Object.fromEntries(
        ["restoration.json", "restoration-preview.json"].map((name) => {
          const path = join(work, "state", name)
          return [name, existsSync(path) ? readFileSync(path, "utf8") : null]
        })
      )
    const stagesIn = (): string[] => {
      const path = join(work, "state", "audit.jsonl")
      const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : []
      return lines.filter((line) => line.includes('"action":"restoration.'))
    }
    const contentOf = () =>
      withPool(url, async (pool) => {
        const { rows } = await pool.query<{ known: boolean }>(
          "select to_regclass('app.erasure_registry') is not null as known"
        )
        if (!rows[0]!.known) return relations(url)
        const registry = await pool.query(
          "select * from app.erasure_registry order by operation_id"
        )
        const messages = await pool.query("select * from app.contact_message order by id")
        return [registry.rows, messages.rows]
      })
    const refuses = async (
      args: string[],
      meanwhile: () => Promise<unknown>,
      reason: RegExp
    ): Promise<void> => {
      const before = [state(), stagesIn(), await contentOf()]
      const refused = await beforeLock(args, meanwhile)
      expect([refused.code, refused.stderr], args.join(" ")).toEqual([
        1,
        expect.stringMatching(reason),
      ])
      expect(refused.stdout, args.join(" ")).not.toContain("--confirm")
      expect([state(), stagesIn(), await contentOf()], args.join(" ")).toEqual(before)
    }

    // The storage answers with the listing and then with nothing: the cache is intact, and nobody
    // compared it with what the storage has now.
    const stopDownload = async (): Promise<void> => {
      const storage = bucketStorage()
      const failing: S3ObjectStorage = {
        putObject: () => Promise.reject(new Error("read-only")),
        getObject: (key) =>
          key.startsWith("erasures/")
            ? Promise.reject(new Error("killed"))
            : storage.getObject(key),
        listKeys: (prefix) => storage.listKeys(prefix),
      }
      const [set] = (await storage.listKeys("daily/")).map((key) =>
        key.split("/").slice(0, 2).join("/")
      )
      await expect(
        downloadRestoration({
          storage: failing,
          set: set!,
          directory: work,
          signingPublicKeys: JSON.parse(env.PORTFOLIO_SIGNING_PUBLIC_KEYS!) as Record<
            string,
            string
          >,
          inventory: JSON.parse(
            readFileSync(env.PORTFOLIO_CONFIG_INVENTORY_FILE!, "utf8")
          ) as ConfigInventory,
        })
      ).rejects.toThrow("killed")
      expect(existsSync(join(work, "erasures", ".comparing"))).toBe(true)
    }
    const COMPARING = /erasure batch comparison of erasures\/ did not finish/
    const refusesUncompared = async (...stages: string[][]): Promise<void> => {
      for (const args of stages) await refuses(args, stopDownload, COMPARING)
      expect((await fetchBackup()).code).toBe(0)
    }

    // A damaged batch that the owner takes away in the meantime: it is not in the union any more, and
    // what it claimed counts only if the stage also sees it in rejected/.
    const damage = (sequence: string): string => {
      const key = `20260101T000000000Z-${randomUUID().slice(0, 8)}`
      const directory = join(work, "erasures", key)
      mkdirSync(directory, { mode: 0o700 })
      const { signature: _signature, ...envelope } = JSON.parse(
        readFileSync(join(work, "erasures", first.key, "envelope.json"), "utf8")
      ) as { signature: string }
      const claims = { ...envelope, coverageAt: "2026-01-01T00:00:00.000Z", sequence }
      writeFileSync(
        join(directory, "envelope.json"),
        JSON.stringify(signJson(claims, env.PORTFOLIO_SIGNING_PRIVATE_KEY!)),
        { mode: 0o600 }
      )
      writeFileSync(join(directory, "ciphertext.age"), "partial", { mode: 0o600 })
      return `erasures/${key}`
    }
    const refusesAside = async (
      args: string[],
      sequence: string,
      reason: RegExp
    ): Promise<void> => {
      const aside = ["--set-aside", damage(sequence)]
      const code = codeOf(await run("fetch-backup", [...aside, "--dry-run"]))
      await refuses(
        args,
        async () => {
          const done = await run("fetch-backup", [...aside, "--confirm", code])
          expect(done.code, done.stderr).toBe(0)
        },
        reason
      )
      rmSync(join(work, "rejected"), { recursive: true })
    }
    const [UNCOVERED, COVERED] = ["999999", "1"]
    const NOT_COVERED = /nothing proves that a valid erasure batch covers one that was set aside/

    const loadCode = codeOf(await run("restore-backup", ["load", "--dry-run"]))
    await refusesUncompared(["load", "--dry-run"], ["load", "--confirm", loadCode])
    await refusesAside(["load", "--dry-run"], UNCOVERED, NOT_COVERED)
    await refusesAside(["load", "--confirm", loadCode], UNCOVERED, NOT_COVERED)
    // What covers it is part of the plan that the owner confirmed.
    await refusesAside(["load", "--confirm", loadCode], COVERED, MISMATCH)
    authorize({ kind: "available", stoppedAt: last.coverageAt, finalBatch: last.key })
    await refusesUncompared(["recompose", "--dry-run"], ["recompose", "--confirm", "0".repeat(12)])
    expect(existsSync(join(work, "recompose", "request.json"))).toBe(false)
    authorize(loss)

    // With everything back as it was, the code still works: each refusal had a single cause.
    const plan = codeOf(await run("restore-backup", ["load", "--dry-run"]))
    expect((await run("restore-backup", ["load", "--confirm", plan])).code).toBe(0)
    await runMigrations(url)
    const mergeCode = codeOf(await run("restore-backup", ["merge", "--dry-run"]))
    await refusesUncompared(["merge", "--dry-run"], ["merge", "--confirm", mergeCode])
    await refusesAside(["merge", "--confirm", mergeCode], UNCOVERED, NOT_COVERED)
    await refusesAside(["merge", "--confirm", mergeCode], COVERED, MISMATCH)
    expect((await run("restore-backup", ["merge", "--confirm", mergeCode])).code).toBe(0)
    await restoreOwner(url)
    await refusesUncompared(["verify"])
    await refusesAside(["verify"], UNCOVERED, NOT_COVERED)
    const verified = await run("restore-backup", ["verify"])
    expect(verified.code, verified.stderr).toBe(0)
  }, 300_000)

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
      { env: childEnv, detached: true, stdio: ["ignore", "ignore", "pipe"] }
    )
    // The command starts pg_restore in a group of its own.
    const killGroup = (group: number): void => {
      try {
        if (group > 0) process.kill(-group, "SIGKILL")
      } catch {
        // already gone
      }
    }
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
      killGroup(child.pid ?? 0)
      killGroup(pid)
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
        /an erased message has its submission record/,
      ],
      [
        "pending operation",
        `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
           idempotency_key, request_hash, status, created_at)
         values ('${organizationId}', '${tamperId}', 'user:x', 'contact-message.erase', 'contact-message',
           '${keptId}', '${randomUUID()}', 'h', 'pending', now())`,
        `delete from app.operation where id = '${tamperId}'; delete from app.erasure_registry where operation_id = '${tamperId}'`,
        /the registry has an operation that no source knows: operation=/,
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
        "sequence that gives its last number again",
        `select setval('app.erasure_registry_sequence',
           (select max(sequence) from app.erasure_registry), false)`,
        `select setval('app.erasure_registry_sequence',
           (select max(sequence) from app.erasure_registry), true)`,
        /the erasure sequence went back/,
      ],
      [
        "sequence without another number",
        `select setval('app.erasure_registry_sequence', 9223372036854775807, true)`,
        // Not used yet, and above everything: the next request gets it.
        `select setval('app.erasure_registry_sequence',
           (select max(sequence) + 1 from app.erasure_registry), false)`,
        /the erasure sequence has no other number/,
      ],
      [
        "erased message intact",
        `update app.contact_message set erased_at = null, name = 'Synthetic Person',
           email = 'person@example.com', message = 'back' where id = '${erasedId}'`,
        `update app.contact_message set erased_at = now(), name = null, email = null, message = null
           where id = '${erasedId}'`,
        /an erased message has its content/,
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
        /the registry does not contain a known erasure/,
      ],
      [
        "reason of a denied request",
        `update app.erasure_registry set reason = 'failed' where message_id = '${keptId}'`,
        `update app.erasure_registry set reason = 'denied' where message_id = '${keptId}'`,
        /the registry does not contain a known erasure: operation=/,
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

  // Writes a signed batch as the host would, also with entries that no healthy registry has.
  const craftBatch = async (
    entries: ErasureEntry[],
    coverageAt: string,
    recipients = [env.PORTFOLIO_AGE_RECIPIENT!]
  ): Promise<{ envelope: string; ciphertext: Uint8Array }> => {
    const encrypter = new Encrypter()
    for (const recipient of recipients) encrypter.addRecipient(recipient)
    const ciphertext = await encrypter.encrypt(JSON.stringify({ version: 1, entries }))
    const sequence = entries.reduce(
      (max, entry) => (BigInt(entry.sequence) > BigInt(max) ? entry.sequence : max),
      "0"
    )
    const envelope = signJson(
      {
        version: 1,
        sequence,
        coverageAt,
        ciphertextSha256: createHash("sha256").update(ciphertext).digest("hex"),
        ciphertextSize: String(ciphertext.byteLength),
        keyRef: KEY_REF,
      },
      env.PORTFOLIO_SIGNING_PRIVATE_KEY!
    )
    return { envelope: JSON.stringify(envelope), ciphertext }
  }
  const readBatch = async (key: string): Promise<ErasureEntry[]> => {
    const identity = readFileSync(env.PORTFOLIO_AGE_IDENTITY_FILE!, "utf8").split("\n")[1]!
    const clear = await decryptAge(
      new Uint8Array(await bucketStorage().getObject(`erasures/${key}/ciphertext.age`)),
      identity
    )
    return (JSON.parse(new TextDecoder().decode(clear)) as { entries: ErasureEntry[] }).entries
  }

  it("exports an erasure that the registry denies, with an alert, and does not bring it back", async () => {
    const first = await exportErasures()
    const operation = (await readBatch(first.key)).find((entry) => entry.messageId === erasedId)!
    expect(operation.state).toBe("done")
    // The registry was damaged after the export, and the next one takes the operation as witness.
    await database.adminPool.query(
      "update app.erasure_registry set state = 'denied', reason = 'denied' where operation_id = $1",
      [operation.operationId]
    )
    const second = await run("erasure-export", [], { DATABASE_URL: database.backupUrl })
    expect(second.code, second.stderr).toBe(0)
    expect(second.stderr).toContain(
      `erasure evidence: erasure-conflict terminal-state operation=${operation.operationId}`
    )
    expect(second.stderr).toContain(
      `erasure evidence: erasure-registry-contradiction operation=${operation.operationId}`
    )
    const [, coverageAt, key] = /coverage=(\S+) key=(\S+)/.exec(second.stdout)!
    expect((await readBatch(key!)).find((entry) => entry.messageId === erasedId)).toMatchObject({
      state: "done",
      sequence: operation.sequence,
    })
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    authorize({ kind: "available", stoppedAt: coverageAt!, finalBatch: key! })
    await completeRestoration(url)
    await withPool(url, async (pool) => {
      const { rows } = await pool.query(
        `select (select message from app.contact_message where id = $1) as message,
                (select state from app.erasure_registry where operation_id = $2) as state`,
        [erasedId, operation.operationId]
      )
      expect(rows).toEqual([{ message: null, state: "done" }])
    })
    await database.adminPool.query(
      "update app.erasure_registry set state = 'done', reason = null where operation_id = $1",
      [operation.operationId]
    )
  }, 180_000)

  const announceErasure = (message: string, operation: string | null) =>
    database.pool.query(
      `insert into app.domain_event (organization_id, id, type, version, occurred_at, actor_type,
         subject_type, subject_id, operation_id, payload)
       values ($1, $2, 'contact.message-erased', 1, now(), 'system', 'contact-message', $3, $4,
         '{}'::jsonb)`,
      [organizationId, randomUUID(), message, operation]
    )

  // Every table that says something about an erasure. A column that points to a message or to an
  // operation in a table that is not here fails the test below.
  const WITNESSES: Record<string, { knows: true } | { knows: false; why: string }> = {
    erasure_registry: { knows: true },
    operation: { knows: true },
    domain_event: { knows: true },
    contact_message: { knows: true },
    audit_entry: { knows: false, why: "written with the operation, and only repeats its decision" },
    contact_notification: { knows: false, why: "records a message that arrived, never an erasure" },
  }

  it("proves the erasures that only the backup knew, whichever table knew them", async () => {
    const { rows: columns } = await database.pool.query<{ table_name: string }>(
      `select distinct table_name from information_schema.columns
        where table_schema = 'app' and (table_name = 'contact_message'
          or column_name in ('message_id', 'operation_id', 'resource_id', 'subject_id'))`
    )
    expect(columns.map(({ table_name }) => table_name).sort()).toEqual(
      Object.keys(WITNESSES).sort()
    )

    const forget = (operationId: string) =>
      database.adminPool.query("delete from app.erasure_registry where operation_id = $1", [
        operationId,
      ])
    // One message for each witness. The other tables forgot it before the backup.
    const known: Record<string, { message: string; operation?: string }> = {}
    const pending = await insertMessage()
    known.erasure_registry = {
      message: pending,
      operation: await requestErasure(pending, "pending"),
    }
    const closed = await insertMessage()
    known.operation = { message: closed, operation: await requestErasure(closed, "succeeded") }
    await forget(known.operation.operation!)
    const announced = await insertMessage()
    known.domain_event = { message: announced, operation: randomUUID() }
    await announceErasure(announced, known.domain_event.operation!)
    const cleared = await insertMessage()
    known.contact_message = { message: cleared }
    await database.pool.query(
      `update app.contact_message set name = null, email = null, message = null, erased_at = now()
        where id = $1`,
      [cleared]
    )
    // The same event, when it names no operation.
    const nameless = await insertMessage()
    await announceErasure(nameless, null)
    expect(Object.keys(known).sort()).toEqual(
      Object.entries(WITNESSES)
        .filter(([, witness]) => witness.knows)
        .map(([table]) => table)
        .sort()
    )

    // No batch survived the loss: only the backup knows them, and the owner accepted the interval.
    const other = await backupOfYesterday(bucketStorage())
    backupId = other.manifest.id
    expect((await run("fetch-backup", ["--set", `daily/${other.date}`])).code).toBe(0)
    rmSync(join(work, "erasures"), { recursive: true, force: true })
    const url = await newTarget()
    authorize({
      kind: "total-loss",
      lossAt: at(-1),
      acceptUncovered: { reason: "synthetic loss of every batch", confirmedAt: at(-1) },
    })
    await completeRestoration(url)

    // The registry says done, but the worker would find the request open again.
    const reopen = (status: string) =>
      withPool(url, (pool) =>
        pool.query("update app.operation set status = $2 where id = $1", [
          known.erasure_registry!.operation,
          status,
        ])
      )
    await reopen("pending")
    expect((await run("restore-backup", ["verify"])).stderr).toContain(
      `an inherited erasure is still pending: operation=${known.erasure_registry.operation}`
    )
    await reopen("succeeded")

    const bringBack = (message: string) =>
      withPool(url, (pool) =>
        pool.query(
          `update app.contact_message set name = 'Synthetic Person', email = 'person@example.com',
             message = 'back', erased_at = null where id = $1`,
          [message]
        )
      )
    const cases = { ...known, "domain_event without operation": { message: nameless } }
    for (const [table, { message, operation }] of Object.entries<{
      message: string
      operation?: string
    }>(cases)) {
      const rows = await withPool(url, async (pool) => {
        const found = await pool.query<{ row: object }>(
          "delete from app.erasure_registry r where message_id = $1 returning to_jsonb(r) as row",
          [message]
        )
        return found.rows
      })
      expect(rows, table).toHaveLength(operation === undefined ? 0 : 1)
      const named = operation === undefined ? `message=${message}` : `operation=${operation}`
      if (operation !== undefined) {
        const missing = await run("restore-backup", ["verify"])
        expect({ code: missing.code, named: missing.stderr.includes(named) }, table).toEqual({
          code: 1,
          named: true,
        })
      }
      await bringBack(message)
      const returned = await run("restore-backup", ["verify"])
      expect(returned.code, table).toBe(1)
      expect(returned.stderr, table).toContain(named)
      // The registry alone does not hide the content either.
      await withPool(url, async (pool) => {
        for (const { row } of rows) {
          await pool.query(
            "insert into app.erasure_registry select * from jsonb_populate_record(null::app.erasure_registry, $1)",
            [JSON.stringify(row)]
          )
        }
      })
      expect((await run("restore-backup", ["verify"])).stderr, table).toContain(named)
      await withPool(url, (pool) =>
        pool.query(
          `update app.contact_message set name = null, email = null, message = null,
             erased_at = now() where id = $1`,
          [message]
        )
      )
      expect((await run("restore-backup", ["verify"])).code, table).toBe(0)
    }
    // Later exports of this file would keep failing for these two.
    await database.pool.query("delete from app.contact_message where id = any($1::uuid[])", [
      [cleared, nameless],
    ])
    await database.pool.query("delete from app.domain_event where subject_id = $1", [nameless])
  }, 300_000)

  it("erases again what changed in the database between the load and the merge", async () => {
    const message = await insertMessage()
    const operation = await requestErasure(message, "pending")
    const other = await backupOfYesterday(bucketStorage())
    backupId = other.manifest.id
    expect((await run("fetch-backup", ["--set", `daily/${other.date}`])).code).toBe(0)
    rmSync(join(work, "erasures"), { recursive: true, force: true })
    const url = await newTarget()
    authorize({
      kind: "total-loss",
      lossAt: at(-1),
      acceptUncovered: { reason: "synthetic loss of every batch", confirmedAt: at(-1) },
    })
    expect((await execute("load")).code).toBe(0)
    await runMigrations(url)
    await withPool(url, async (pool) => {
      await pool.query("delete from app.erasure_registry where operation_id = $1", [operation])
      await pool.query("delete from app.operation where id = $1", [operation])
    })
    const merged = await execute("merge")
    expect(merged.code, merged.stderr).toBe(0)
    await withPool(url, async (pool) => {
      const { rows } = await pool.query(
        "select message from app.contact_message where id = $1 and erased_at is not null",
        [message]
      )
      expect(rows).toEqual([{ message: null }])
    })
  }, 180_000)

  it("still erases what only a batch knew when that batch disappears after the load", async () => {
    const [operation] = (await readBatch((await exportErasures()).key)).filter(
      (entry) => entry.messageId === erasedId
    )
    await database.adminPool.query("delete from app.erasure_registry where operation_id = $1", [
      operation!.operationId,
    ])
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    expect((await execute("load")).code).toBe(0)
    await runMigrations(url)
    // Only the latest batch stays, and it does not have the erasure.
    for (const key of readdirSync(join(work, "erasures"))) {
      if (key !== last.key) rmSync(join(work, "erasures", key), { recursive: true })
    }
    expect((await execute("merge")).code).toBe(0)
    await restoreOwner(url)
    expect((await run("restore-backup", ["verify"])).code).toBe(0)
    await withPool(url, async (pool) => {
      const { rows } = await pool.query("select message from app.contact_message where id = $1", [
        erasedId,
      ])
      expect(rows).toEqual([{ message: null }])
    })
  }, 180_000)

  // Another original database, with an organization and nothing in its registry.
  const emptySource = async (): Promise<string> => {
    const name = uniqueTestDatabaseName("portfolio_test_empty_source")
    databases.push(name)
    const url = await createEmptyDatabase(inject("adminDatabaseUrl"), name)
    await runMigrations(url)
    await withPool(url, (pool) =>
      pool.query("insert into app.organization (id, name) values ($1, 'Synthetic')", [
        organizationId,
      ])
    )
    return testDatabaseUrlForRole(inject("adminDatabaseUrl"), name, "backup")
  }
  // Brings a backup of a database and leaves in the working directory only its last batch.
  const fetchOnly = async (source: string): Promise<{ key: string; coverageAt: string }> => {
    const backup = await backupOfYesterday(bucketStorage(), source)
    backupId = backup.manifest.id
    const last = await run("erasure-export", [], { DATABASE_URL: source })
    expect(last.code, last.stderr).toBe(0)
    const [, coverageAt, key] = /coverage=(\S+) key=(\S+)/.exec(last.stdout)!
    expect((await run("fetch-backup", ["--set", `daily/${backup.date}`])).code).toBe(0)
    keepOnly(key!)
    return { key: key!, coverageAt: coverageAt! }
  }
  const keepOnly = (key: string): void => {
    for (const other of readdirSync(join(work, "erasures"))) {
      if (other !== key) rmSync(join(work, "erasures", other), { recursive: true })
    }
  }
  const placeBatch = async (entries: ErasureEntry[], coverageAt: string): Promise<void> => {
    const { envelope, ciphertext } = await craftBatch(entries, coverageAt)
    await createLocalErasureDestination(join(work, "erasures")).write({
      envelope: JSON.parse(envelope) as never,
      ciphertext,
    })
  }
  // An erasure of a message that the backup does not have.
  const erasureAt = (sequence: bigint): ErasureEntry => ({
    organizationId,
    ...{ operationId: randomUUID(), messageId: randomUUID(), occurredAt: at(-HOUR) },
    ...{ state: "done", stateVersion: 2, reason: null, sequence: sequence.toString() },
  })
  const numbersOf = (url: string) =>
    withPool(url, async (pool) => {
      const { rows } = await pool.query<{ operation: string; sequence: string }>(
        "select operation_id::text as operation, sequence::text as sequence from app.erasure_registry"
      )
      return new Map(rows.map(({ operation, sequence }) => [operation, BigInt(sequence)]))
    })
  // What the next request of the restored database gets.
  const requestIn = (url: string) =>
    withPool(url, async (pool) => {
      const id = randomUUID()
      await pool.query(
        `insert into app.operation (organization_id, id, actor_key, action, resource_type,
           resource_id, idempotency_key, request_hash, status, created_at)
         values ($1, $2, 'user:x', 'contact-message.erase', 'contact-message', $3, $4, 'h',
           'pending', now())`,
        [organizationId, id, randomUUID(), randomUUID()]
      )
      return (await numbersOf(url)).get(id)
    })

  it("numbers again what two lost batches had under one number, above everything", async () => {
    const source = await emptySource()
    const last = await fetchOnly(source)
    const lost = [erasureAt(1n), erasureAt(1n)]
    for (const entry of lost) await placeBatch([entry], last.coverageAt)
    const url = await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    expect((await execute("load")).code).toBe(0)
    await runMigrations(url)
    // The manifest and the batch that is left say 0, and still cover the backup.
    keepOnly(last.key)
    const merged = await execute("merge")
    expect(merged.code, merged.stderr).toBe(0)
    await restoreOwner(url)
    const verified = await run("restore-backup", ["verify"])
    expect(verified.code, verified.stderr).toBe(0)
    const numbers = await numbersOf(url)
    expect([...numbers.keys()].sort()).toEqual(lost.map((one) => one.operationId).sort())
    expect([...numbers.values()].sort()).toEqual([1n, 2n])
    expect(await requestIn(url)).toBe(3n)
  }, 240_000)

  it("keeps every number of the union and of the generator when it has to give another one", async () => {
    const last = await fetchOnly(await emptySource())
    const [first, second, later] = [erasureAt(1n), erasureAt(1n), erasureAt(2n)]
    await placeBatch([first, later], last.coverageAt)
    await placeBatch([second], last.coverageAt)
    const url = await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    expect((await execute("load")).code).toBe(0)
    await runMigrations(url)
    keepOnly(last.key)
    // Numbers that transactions without effect, or rows that were lost, already used.
    await withPool(url, (pool) =>
      pool.query("select setval('app.erasure_registry_sequence', $1::bigint, true)", ["10"])
    )
    const merged = await execute("merge")
    expect(merged.code, merged.stderr).toBe(0)
    await restoreOwner(url)
    const verified = await run("restore-backup", ["verify"])
    expect(verified.code, verified.stderr).toBe(0)
    const numbers = await numbersOf(url)
    expect(numbers.get(later.operationId)).toBe(2n)
    expect([first, second].map(({ operationId }) => numbers.get(operationId)).sort()).toEqual([
      1n,
      11n,
    ])
    expect(await requestIn(url)).toBe(12n)
  }, 240_000)

  it("releases a database that never had an erasure, whose first number is still free", async () => {
    const last = await fetchOnly(await emptySource())
    const url = await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    await completeRestoration(url)
    const generator = () =>
      withPool(url, async (pool) => {
        const { rows } = await pool.query(
          "select last_value::text as value, is_called as called from app.erasure_registry_sequence"
        )
        return rows as unknown[]
      })
    expect(await generator()).toEqual([{ value: "1", called: false }])
    await withPool(url, (pool) => pool.query("select nextval('app.erasure_registry_sequence')"))
    expect(await generator()).toEqual([{ value: "1", called: true }])
    const verified = await run("restore-backup", ["verify"])
    expect(verified.code, verified.stderr).toBe(0)
  }, 240_000)

  it("publishes no batch and no backup of an operation that names two messages", async () => {
    const storage = bucketStorage()
    const local = join(root, "local")
    const stored = async () => [
      await storage.listKeys("erasures/"),
      await storage.listKeys("daily/"),
      ...[local, `${local}-erasures`].map((path) =>
        existsSync(path) ? readdirSync(path).filter((name) => !name.startsWith(".")) : []
      ),
    ]
    const localBackup = (kind: "manual" | "pre-migration") =>
      createLocalBackup({
        connectionString: database.backupUrl,
        directory: local,
        kind,
        clock: new ManualClock(Date.now()),
        ageRecipient: env.PORTFOLIO_AGE_RECIPIENT!,
        signingPrivateKey: env.PORTFOLIO_SIGNING_PRIVATE_KEY!,
        keyRef: KEY_REF,
        configVersion: 4,
        configSha256: env.PORTFOLIO_CONFIG_SHA256!,
        configSize: env.PORTFOLIO_CONFIG_SIZE!,
        erasureDestination: createLocalErasureDestination(`${local}-erasures`),
        remoteErasureDestination: createS3ErasureDestination(storage),
        pgDumpBinary: tools.pgDump,
        pgRestoreBinary: tools.pgRestore,
      })
    const operation = await requestErasure(keptId, "denied")
    const openFor = (message: string) =>
      database.adminPool.query(
        `update app.erasure_registry set state = 'pending', state_version = 1, reason = null,
           message_id = $2 where operation_id = $1`,
        [operation, message]
      )
    try {
      for (const status of ["denied", "failed"]) {
        await database.adminPool.query("update app.operation set status = $2 where id = $1", [
          operation,
          status,
        ])
        await openFor(randomUUID())
        const before = await stored()
        const refusal = `erasure operation ${operation} names two messages`
        const exported = await run("erasure-export", [], { DATABASE_URL: database.backupUrl })
        expect([exported.code, exported.stderr], status).toEqual([
          1,
          expect.stringContaining(refusal),
        ])
        await expect(backupOfYesterday(storage), status).rejects.toThrow(refusal)
        await expect(localBackup("manual"), status).rejects.toThrow(refusal)
        await expect(localBackup("pre-migration"), status).rejects.toThrow(refusal)
        expect(await stored(), status).toEqual(before)
      }
      // With one message only the state is in doubt, and nothing is held back.
      await openFor(keptId)
      const exported = await run("erasure-export", [], { DATABASE_URL: database.backupUrl })
      expect(exported.code, exported.stderr).toBe(0)
      expect(exported.stderr).toContain(
        `erasure evidence: erasure-registry-contradiction operation=${operation}`
      )
      await localBackup("pre-migration")
      await backupOfYesterday(storage)
      expect((await stored()).map((names) => names.length > 0)).toEqual([true, true, true, true])
    } finally {
      await database.adminPool.query(
        "update app.erasure_registry set state = 'denied', state_version = 2, reason = 'denied', message_id = $2 where operation_id = $1",
        [operation, keptId]
      )
      await database.adminPool.query("update app.operation set status = 'denied' where id = $1", [
        operation,
      ])
    }
  }, 240_000)

  it("does not bring back a message whose only proof is that it has no content", async () => {
    const message = await insertMessage()
    await database.pool.query(
      `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
         idempotency_key, request_hash, status, created_at, completed_at)
       values ($1, gen_random_uuid(), 'anonymous', 'contact-message.submit', 'contact-message', $2,
         gen_random_uuid(), 'hash', 'succeeded', now(), now())`,
      [organizationId, message]
    )
    const other = await backupOfYesterday(bucketStorage())
    backupId = other.manifest.id
    // Erased after the backup. The request is still open in every table that names it.
    const operation = await requestErasure(message, "pending")
    await clearMessage(message)
    const last = await exportErasures()
    const entries = await readBatch(last.key)
    expect(entries.find((entry) => entry.operationId === operation)).toMatchObject({
      messageId: message,
      state: "done",
    })
    expect((await run("fetch-backup", ["--set", `daily/${other.date}`])).code).toBe(0)
    // A valid batch, just as recent, says that the same request was denied.
    await placeBatch(
      entries.map((entry) =>
        entry.operationId === operation
          ? {
              ...entry,
              state: "denied" as const,
              stateVersion: 2 as const,
              reason: "denied" as const,
            }
          : entry
      ),
      last.coverageAt
    )
    const url = await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    const planned = await run("restore-backup", ["load", "--dry-run"])
    expect(planned.stdout).toContain(`conflict: terminal-state operation=${operation}`)
    await completeRestoration(url)
    await withPool(url, async (pool) => {
      const { rows } = await pool.query(
        `select (select json_build_array(name, email, message, erased_at is not null)
                   from app.contact_message where id = $1) as message,
                (select count(*)::int from app.operation
                  where action = 'contact-message.submit' and resource_id = $1) as submissions,
                (select state from app.erasure_registry where operation_id = $2) as state`,
        [message, operation]
      )
      expect(rows).toEqual([{ message: [null, null, null, true], submissions: 0, state: "done" }])
    })
    await database.pool.query("delete from app.operation where id = $1", [operation])
    await database.adminPool.query("delete from app.erasure_registry where operation_id = $1", [
      operation,
    ])
    await database.pool.query("delete from app.contact_message where id = $1", [message])
  }, 240_000)

  it("believes any witness of the backup that knows an erasure against the others", async () => {
    const message = await insertMessage()
    const operation = await requestErasure(message, "succeeded")
    await database.adminPool.query(
      "update app.erasure_registry set state = 'denied', reason = 'denied' where operation_id = $1",
      [operation]
    )
    // The opposite damage: the registry has the erasure and the operation denies it.
    const denied = await requestErasure(await insertMessage(), "denied")
    await database.adminPool.query(
      "update app.erasure_registry set state = 'done', reason = null where operation_id = $1",
      [denied]
    )
    // The operation and the registry deny it, and only the event says that it was erased.
    const announced = await insertMessage()
    const contradicted = await requestErasure(announced, "denied")
    await announceErasure(announced, contradicted)
    const requested = await insertMessage()
    const requestOperation = randomUUID()
    await database.pool.query(
      `insert into app.domain_event (organization_id, id, type, version, occurred_at, actor_type,
         subject_type, subject_id, operation_id, payload)
       values ($1, $2, 'contact.message-erasure-requested', 1, now(), 'user', 'contact-message',
         $3, $4, '{}'::jsonb)`,
      [organizationId, randomUUID(), requested, requestOperation]
    )
    const other = await backupOfYesterday(bucketStorage())
    backupId = other.manifest.id
    expect((await run("fetch-backup", ["--set", `daily/${other.date}`])).code).toBe(0)
    const url = await newTarget()
    authorize({
      kind: "total-loss",
      lossAt: at(-1),
      acceptUncovered: { reason: "synthetic", confirmedAt: at(-1) },
    })
    expect((await execute("load")).code).toBe(0)
    await runMigrations(url)
    const shown = await run("restore-backup", ["merge", "--dry-run"])
    for (const damaged of [operation, denied, contradicted]) {
      expect(shown.stdout).toContain(`conflict: terminal-state operation=${damaged}`)
    }
    expect((await execute("merge")).code).toBe(0)
    await restoreOwner(url)
    const verified = await run("restore-backup", ["verify"])
    expect(verified.code, verified.stderr).toBe(0)
    const clear = [{ message: null }, { message: null }, { message: null }]
    await withPool(url, async (pool) => {
      const { rows } = await pool.query(
        "select message from app.contact_message where id = any($1::uuid[])",
        [[message, announced, requested]]
      )
      expect(rows).toEqual(clear)
    })
  }, 180_000)

  const clearMessage = (message: string) =>
    database.pool.query(
      `update app.contact_message set name = null, email = null, message = null, erased_at = now()
        where id = $1`,
      [message]
    )
  // The four witnesses of a finished erasure, and which of them the original database lost.
  const WITNESSES_OF_ERASURE = ["registry", "operation", "event", "message"] as const
  type Lost = ReadonlyArray<(typeof WITNESSES_OF_ERASURE)[number]>
  const LOSSES: readonly Lost[] = [
    ...WITNESSES_OF_ERASURE.map((one) => [one]),
    ...WITNESSES_OF_ERASURE.flatMap((one, at) =>
      WITNESSES_OF_ERASURE.slice(at + 1).map((other) => [one, other])
    ),
    // The last row of the registry is intact: without it the sequence goes back, which is refused.
    [],
  ]
  const eraseLosing = async (message: string, lost: Lost): Promise<void> => {
    const operation = await requestErasure(message, "succeeded")
    if (!lost.includes("event")) await announceErasure(message, operation)
    if (!lost.includes("message")) await clearMessage(message)
    for (const [witness, statement] of [
      ["registry", "delete from app.erasure_registry where operation_id = $1"],
      ["operation", "delete from app.operation where id = $1"],
    ] as const) {
      if (lost.includes(witness)) await database.adminPool.query(statement, [operation])
    }
  }

  it("never brings back an erasure that lost one or two witnesses, whenever it happened", async () => {
    expect(LOSSES).toHaveLength(11)
    const phase = () => Promise.all(LOSSES.map(() => insertMessage()))
    const beforeBackup = await phase()
    const beforeBatch = await phase()
    const afterBatch = await phase()
    const erase = async (messages: readonly string[]): Promise<void> => {
      for (const [at, message] of messages.entries()) await eraseLosing(message, LOSSES[at]!)
    }
    // Restores the backup in a new working directory and database, and names what came back.
    const restore = async (date: string, source: object, messages: readonly string[]) => {
      rmSync(work, { recursive: true, force: true })
      mkdirSync(work, { mode: 0o700 })
      const fetched = await run("fetch-backup", ["--set", `daily/${date}`])
      expect(fetched.code, fetched.stderr).toBe(0)
      const url = await newTarget()
      authorize(source)
      await completeRestoration(url)
      return withPool(url, async (pool) => {
        const { rows } = await pool.query<{ id: string; clear: boolean }>(
          `select id::text as id, message is null and erased_at is not null as clear
             from app.contact_message where id = any($1::uuid[])`,
          [messages]
        )
        expect(rows).toHaveLength(messages.length)
        return rows
          .filter(({ clear }) => !clear)
          .map(({ id }) => LOSSES[messages.indexOf(id) % LOSSES.length]!.join("+"))
      })
    }

    await erase(beforeBackup)
    const other = await backupOfYesterday(bucketStorage())
    backupId = other.manifest.id
    await erase(beforeBatch)
    const periodic = await exportErasures()
    expect(
      await restore(other.date, { kind: "total-loss", lossAt: periodic.coverageAt }, [
        ...beforeBackup,
        ...beforeBatch,
      ])
    ).toEqual([])
    await erase(afterBatch)
    const final = await exportErasures()
    expect(
      await restore(
        other.date,
        { kind: "available", stoppedAt: final.coverageAt, finalBatch: final.key },
        [...beforeBackup, ...beforeBatch, ...afterBatch]
      )
    ).toEqual([])
    // Some of them are only named by the registry, which another test of this file empties.
    const messages = [...beforeBackup, ...beforeBatch, ...afterBatch]
    for (const [table, column] of [
      ["domain_event", "subject_id"],
      ["operation", "resource_id"],
      ["erasure_registry", "message_id"],
      ["contact_message", "id"],
    ]) {
      await database.adminPool.query(
        `delete from app.${table} where ${column}::text = any($1::text[])`,
        [messages]
      )
    }
  }, 300_000)

  it("refuses to restore when the registry lost its last row, until the export is recomposed", async () => {
    const known = await exportErasures()
    const last = await insertMessage()
    await requestErasure(last, "succeeded")
    const before = await exportErasures()
    await database.adminPool.query(
      "delete from app.erasure_registry where sequence = (select max(sequence) from app.erasure_registry)"
    )
    const regressed = await exportErasures()
    expect(
      (await readBatch(regressed.key)).find((entry) => entry.messageId === last)
    ).toMatchObject({
      state: "done",
      sequence: "0",
    })
    expect(known.key).not.toBe(before.key)
    expect((await fetchBackup()).code).toBe(0)
    await newTarget()
    authorize({ kind: "available", stoppedAt: regressed.coverageAt, finalBatch: regressed.key })
    const refused = await run("restore-backup", ["load", "--dry-run"])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain("final erasure export sequence regressed")
  }, 180_000)

  it("publishes every other erasure and fails when no operation names an erased message", async () => {
    const orphan = await insertMessage()
    await clearMessage(orphan)
    const other = await insertMessage()
    const operation = await requestErasure(other, "succeeded")
    try {
      const exported = await run("erasure-export", [], { DATABASE_URL: database.backupUrl })
      expect(exported.code).toBe(1)
      // No key: the operator has nothing to authorize a restoration with.
      expect(exported.stdout).toBe("")
      expect(exported.stderr).toContain(`erasure evidence: erasure-unexplained message=${orphan}`)
      expect(exported.stderr).toContain(
        "erasure export was published without 1 erased messages that no operation names"
      )
      const stored = await bucketStorage().listKeys("erasures/")
      const keys = stored.map((key) => key.split("/")[1]!).sort()
      const entries = await readBatch(keys.at(-1)!)
      expect(entries.find((entry) => entry.operationId === operation)).toMatchObject({
        state: "done",
      })
      // The backup has the message without its content, so it does not wait for an answer.
      const { manifest } = await backupOfYesterday(bucketStorage())
      expect(manifest.id).toBeTruthy()
    } finally {
      await database.pool.query("delete from app.contact_message where id = $1", [orphan])
    }
  }, 180_000)

  it("erases for good what the backup knows without a request, with its submission record", async () => {
    const submit = (message: string) =>
      database.pool.query(
        `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
           idempotency_key, request_hash, status, created_at, completed_at)
         values ($1, gen_random_uuid(), 'anonymous', 'contact-message.submit', 'contact-message', $2,
           gen_random_uuid(), 'hash', 'succeeded', now(), now())`,
        [organizationId, message]
      )
    // One is only known by itself, and the other by an event that names no operation.
    const [cleared, announced, kept, requested] = [
      await insertMessage(),
      await insertMessage(),
      await insertMessage(),
      await insertMessage(),
    ]
    for (const message of [cleared, announced, kept, requested]) await submit(message)
    await clearMessage(cleared)
    // The request already audits its own decision.
    const operation = await requestErasure(requested, "succeeded")
    await clearMessage(requested)
    await database.pool.query(
      `insert into app.domain_event (organization_id, id, type, version, occurred_at, actor_type,
         subject_type, subject_id, payload)
       values ($1, gen_random_uuid(), 'contact.message-erased', 1, now(), 'system',
         'contact-message', $2, '{}'::jsonb)`,
      [organizationId, announced]
    )
    try {
      const other = await backupOfYesterday(bucketStorage())
      backupId = other.manifest.id
      expect((await run("fetch-backup", ["--set", `daily/${other.date}`])).code).toBe(0)
    } finally {
      await database.pool.query("delete from app.domain_event where subject_id = $1", [announced])
      await database.pool.query("delete from app.contact_message where id = any($1::uuid[])", [
        [cleared, announced, requested],
      ])
    }
    const url = await newTarget()
    authorize({
      kind: "total-loss",
      lossAt: at(-1),
      acceptUncovered: { reason: "synthetic", confirmedAt: at(-1) },
    })
    expect((await execute("load")).code).toBe(0)
    await runMigrations(url)
    const loadedState = readFileSync(join(work, "state", "restoration.json"))
    expect((await execute("merge")).code).toBe(0)
    // The process died before its own record, and the merge is repeated.
    writeFileSync(join(work, "state", "restoration.json"), loadedState)
    expect((await execute("merge")).code).toBe(0)
    await restoreOwner(url)
    const verified = await run("restore-backup", ["verify"])
    expect(verified.code, verified.stderr).toBe(0)
    await withPool(url, async (pool) => {
      const { rows } = await pool.query(
        `select m.id::text as id, m.message is null as clear,
                (select count(*)::int from app.operation o
                  where o.action = 'contact-message.submit' and o.resource_id = m.id) as submissions,
                (select json_agg(json_build_array(a.actor_key, a.decision, a.reason, a.operation_id))
                   from app.audit_entry a where a.resource_id = m.id) as audit
           from app.contact_message m where m.id = any($1::uuid[])`,
        [[cleared, announced, kept, requested]]
      )
      const erased = {
        ...{ clear: true, submissions: 0 },
        audit: [["system:restoration", "allowed", "erased_without_request", null]],
      }
      expect(new Map(rows.map(({ id, ...rest }) => [id, rest]))).toEqual(
        new Map<string, object>([
          [cleared, erased],
          [announced, erased],
          [kept, { clear: false, submissions: 1, audit: null }],
          [requested, { ...erased, audit: [["user:example-owner", "allowed", null, operation]] }],
        ])
      )
    })
  }, 180_000)

  it("refuses a signed batch that lost its ciphertext under the lock, until the owner sets it aside", async () => {
    const first = await exportErasures()
    const envelope = await bucketStorage().getObject(`erasures/${first.key}/envelope.json`)
    const key = `${first.key.split("-")[0]}-lost`
    await bucketStorage().putObject(`erasures/${key}/envelope.json`, new Uint8Array(envelope))
    const last = await exportErasures()
    const fetched = await fetchBackup()
    expect(fetched.code).toBe(1)
    expect(fetched.stderr).toContain(`erasures/${key} (it had a signed envelope and lost a part`)
    await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    const blocked = await run("restore-backup", ["load", "--dry-run"])
    expect(blocked.code).toBe(1)
    expect(blocked.stderr).toContain(key)
    const aside = ["--set-aside", `erasures/${key}`]
    const code = codeOf(await run("fetch-backup", [...aside, "--dry-run"]))
    expect((await run("fetch-backup", [...aside, "--confirm", code])).code).toBe(0)
    const again = await fetchBackup()
    expect(again.code, again.stderr).toBe(0)
    expect(again.stdout).toContain(`\nerasure batch already set aside: erasures/${key}`)
    codeOf(await run("restore-backup", ["load", "--dry-run"]))
  }, 180_000)

  // Sequence above every batch of the bucket, with one more erasure than all of them.
  const batchOfAnErasureKnownNowhereElse = async (from: string, coverageAt: string) => {
    const entries = await readBatch(from)
    const sequence = String(Math.max(...entries.map((entry) => Number(entry.sequence))) + 1)
    const known = entries.find((entry) => entry.state === "done")!
    return craftBatch(
      [...entries, { ...known, operationId: randomUUID(), messageId: keptId, sequence }],
      coverageAt
    )
  }
  // Until the owner takes it out of the union, and then until something answers for what it knew.
  const refusesWithout = async (
    name: string,
    lossAt: string,
    // A later batch may reach what that one says of itself; the owner still takes it away.
    says = "NOT covered"
  ): Promise<void> => {
    await newTarget()
    authorize({ kind: "total-loss", lossAt })
    const blocked = await run("restore-backup", ["load", "--dry-run"])
    expect(blocked.code).toBe(1)
    expect(blocked.stderr).toContain(name.split("/")[1]!.split(".")[0])
    const aside = ["--set-aside", name]
    const shown = await run("fetch-backup", [...aside, "--dry-run"])
    expect(shown.stdout).toContain(says)
    expect((await run("fetch-backup", [...aside, "--confirm", codeOf(shown)])).code).toBe(0)
    if (says !== "NOT covered") {
      codeOf(await run("restore-backup", ["load", "--dry-run"]))
      return
    }
    expect((await fetchBackup()).code).toBe(0)
    const uncovered = await run("restore-backup", ["load", "--dry-run"])
    expect(uncovered.code).toBe(1)
    expect(uncovered.stderr).toContain("covers one that was set aside")
    // An export of a database whose registry went back is not an answer, and has no exception.
    const stoppedAt = at(0)
    const final = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    authorize({ kind: "available", stoppedAt, finalBatch: final.key })
    const regressed = await run("restore-backup", ["load", "--dry-run"])
    expect(regressed.code).toBe(1)
    expect(regressed.stderr).toContain("covers one that was set aside")
    authorize({
      ...{ kind: "total-loss", lossAt },
      acceptUncovered: { reason: "synthetic", confirmedAt: at(-60_000) },
    })
    codeOf(await run("restore-backup", ["load", "--dry-run"]))
  }

  // With a storage that answers what the test needs, over the same working directory.
  const downloadInProcess = async (storage: S3ObjectStorage) => {
    const sets = await run("fetch-backup", ["--list"])
    return downloadRestoration({
      ...{ storage, directory: work },
      set: sets.stdout.split("\n").find((set) => set.startsWith("daily/"))!,
      signingPublicKeys: JSON.parse(env.PORTFOLIO_SIGNING_PUBLIC_KEYS!) as Record<string, string>,
      inventory: JSON.parse(
        readFileSync(env.PORTFOLIO_CONFIG_INVENTORY_FILE!, "utf8")
      ) as ConfigInventory,
    })
  }

  it("does not restore over another signed version of a batch that is already here", async () => {
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const other = await batchOfAnErasureKnownNowhereElse(last.key, last.coverageAt)
    const storage = bucketStorage()
    const encoded = new TextEncoder().encode(other.envelope)
    await storage.putObject(`erasures/${last.key}/envelope.json`, encoded)
    await storage.putObject(`erasures/${last.key}/ciphertext.age`, other.ciphertext)
    for (const _ of ["first", "second"]) {
      const conflict = await fetchBackup()
      expect(conflict.code).toBe(1)
      expect(conflict.stderr).toContain(`erasure batch ${last.key} has two signed versions`)
    }
    await refusesWithout(`erasures/${last.key}.2`, last.coverageAt)
  }, 180_000)

  it("does not restore over an envelope that arrived while its ciphertext was unavailable", async () => {
    const last = await exportErasures()
    const other = await batchOfAnErasureKnownNowhereElse(last.key, last.coverageAt)
    const storage = bucketStorage()
    const name = `erasures/${last.key.split("-")[0]}-another`
    await storage.putObject(`${name}/ciphertext.age`, new TextEncoder().encode("damaged"))
    await storage.putObject(`${name}/envelope.json`, new TextEncoder().encode(other.envelope))
    const failing: S3ObjectStorage = {
      putObject: async () => undefined,
      listKeys: (prefix) => storage.listKeys(prefix),
      listObjects: (prefix) => storage.listObjects(prefix),
      listedAt: () => storage.listedAt(),
      getObject: async (key) => {
        if (key === `${name}/ciphertext.age`) throw new ObjectStorageError(503)
        return storage.getObject(key)
      },
    }
    await expect(downloadInProcess(failing)).rejects.toThrow("object storage is unavailable")
    // The storage loses the envelope, and only a ciphertext is left, like in an upload that stopped.
    await removeFromBucket(`${name}/envelope.json`)
    const again = await fetchBackup()
    expect(again.code).toBe(1)
    expect(again.stderr).toContain(`${name} (it had a signed envelope`)
    await refusesWithout(name, last.coverageAt)
  }, 180_000)

  it("does not let the end of the lock hide another version of a batch from the restoration", async () => {
    const first = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const other = await batchOfAnErasureKnownNowhereElse(first.key, first.coverageAt)
    const storage = bucketStorage()
    const name = `erasures/${first.key}`
    // Older than its lock, and without its ciphertext, as the lifecycle leaves a batch for a moment.
    await storage.putObject(`${name}/envelope.json`, new TextEncoder().encode(other.envelope))
    await removeFromBucket(`${name}/ciphertext.age`)
    // A newer batch, with the same sequence as the other version.
    await requestErasure(await insertMessage(), "succeeded")
    const last = await exportErasures()
    const aged: S3ObjectStorage = {
      putObject: async () => undefined,
      getObject: (key) => storage.getObject(key),
      listKeys: (prefix) => storage.listKeys(prefix),
      listObjects: (prefix) => storage.listObjects(prefix),
      listedAt: () => new Date(Date.now() + 200 * 24 * HOUR),
    }
    for (const _ of ["first", "second"]) {
      await expect(downloadInProcess(aged)).rejects.toThrow("has two signed versions")
    }
    await refusesWithout(`${name}.2`, last.coverageAt, "covered: ")
  }, 180_000)

  it("does not restore over a copy of hold/ that knows more than the canonical one", async () => {
    const last = await exportErasures()
    const storage = bucketStorage()
    const other = await batchOfAnErasureKnownNowhereElse(last.key, last.coverageAt)
    for (const file of ["ciphertext.age", "envelope.json"]) {
      const bytes = await storage.getObject(`erasures/${last.key}/${file}`)
      await storage.putObject(`hold/kept-batch/${file}`, new Uint8Array(bytes))
    }
    await storage.putObject("hold/incident/kept-batch/ciphertext.age", other.ciphertext)
    await storage.putObject(
      "hold/incident/kept-batch/envelope.json",
      new TextEncoder().encode(other.envelope)
    )
    const conflict = await fetchBackup()
    expect(conflict.code).toBe(1)
    expect(conflict.stderr).toContain("erasure batch kept-batch has two signed versions")
    await refusesWithout("hold/kept-batch.2", last.coverageAt)
  }, 180_000)

  it("does not restore while a copy of hold/ lost its envelope, even with an intact one", async () => {
    const last = await exportErasures()
    const storage = bucketStorage()
    const other = await batchOfAnErasureKnownNowhereElse(last.key, last.coverageAt)
    for (const file of ["ciphertext.age", "envelope.json"]) {
      const bytes = await storage.getObject(`erasures/${last.key}/${file}`)
      await storage.putObject(`hold/kept-batch/${file}`, new Uint8Array(bytes))
    }
    await storage.putObject("hold/incident/kept-batch/ciphertext.age", other.ciphertext)
    await storage.putObject("hold/incident/kept-batch/envelope.json", new Uint8Array())
    for (const _ of ["first", "second"]) {
      const lost = await fetchBackup()
      expect(lost.code).toBe(1)
      expect(lost.stderr).toContain(
        "hold/kept-batch.2 (its envelope at hold/incident/kept-batch was listed and came missing or empty"
      )
    }
    await refusesWithout("hold/kept-batch.2", last.coverageAt)
  }, 180_000)

  it("goes on after the owner rejects the copy of hold/ that contradicts erasures/", async () => {
    const last = await exportErasures()
    const storage = bucketStorage()
    const other = await batchOfAnErasureKnownNowhereElse(last.key, last.coverageAt)
    const envelope = new TextEncoder().encode(other.envelope)
    await storage.putObject(`hold/incident/${last.key}/ciphertext.age`, other.ciphertext)
    await storage.putObject(`hold/incident/${last.key}/envelope.json`, envelope)
    const conflict = await fetchBackup()
    expect(conflict.code).toBe(1)
    expect(conflict.stderr).toContain(`erasures/${last.key} and hold/${last.key}`)
    await refusesWithout(`hold/${last.key}`, last.coverageAt)
    expect((await fetchBackup()).stdout).toContain(
      "hold/: 1 in the storage = 0 in the union + 1 only set aside + 0 expired meanwhile"
    )
  }, 180_000)

  // A backup of the host as the Compose job makes it, which has no way to the storage.
  const localBackup = async (): Promise<{ id: string; batches: string; directory: string }> => {
    const [backups, batches] = [join(root, "backups"), join(root, "host-erasures")]
    const made = await run("local-backup", [], {
      DATABASE_URL: database.backupUrl,
      PORTFOLIO_BACKUP_KIND: "manual",
      PORTFOLIO_BACKUP_DIRECTORY: backups,
      PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: batches,
      ...withoutR2,
    })
    expect(made.code, made.stderr).toBe(0)
    const id = /completed: (\S+)/.exec(made.stdout)![1]!
    return { id, batches, directory: join(backups, id) }
  }
  const withoutR2 = {
    PORTFOLIO_R2_ENDPOINT: undefined,
    PORTFOLIO_R2_BUCKET: undefined,
    PORTFOLIO_R2_ACCESS_KEY_ID: undefined,
    PORTFOLIO_R2_SECRET_ACCESS_KEY: undefined,
  }
  const isErased = (url: string, id: string): Promise<boolean> =>
    withPool(url, async (pool) => {
      const { rows } = await pool.query<{ erased: boolean }>(
        `select erased_at is not null and message is null as erased
           from app.contact_message where id = $1`,
        [id]
      )
      return rows[0]!.erased
    })

  it("applies an erasure that only a batch of the host knows, also with a set of the storage", async () => {
    // The local backup sees it, and then the registry goes back and forgets it.
    const operation = await requestErasure(keptId, "succeeded")
    const { batches } = await localBackup()
    await database.pool.query("delete from app.operation where id = $1", [operation])
    await database.pool.query("delete from app.erasure_registry where operation_id = $1", [
      operation,
    ])
    const stoppedAt = at(0)
    const last = await exportErasures()
    // What the storage has is enough by itself, and says nothing of the other one.
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    const without = codeOf(await run("restore-backup", ["load", "--dry-run"]))

    env.PORTFOLIO_HOST_ERASURE_DIRECTORY = batches
    for (const _ of ["chosen", "right before the load"]) {
      const fetched = await fetchBackup()
      expect(fetched.code, fetched.stderr).toBe(0)
      expect(fetched.stdout).toContain("erasure batches of this host: local=1")
    }
    expect((await run("restore-backup", ["load", "--confirm", without])).stderr).toMatch(MISMATCH)
    // The original database went back, so its export is refused while the batch says more.
    authorize({ kind: "available", stoppedAt, finalBatch: last.key })
    const regressed = await run("restore-backup", ["load", "--dry-run"])
    expect(regressed.stderr).toContain("final erasure export sequence regressed")
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    await completeRestoration(url)
    expect(await isErased(url, keptId)).toBe(true)
  }, 180_000)

  it("restores a local backup whose coverage only its own batch in the host has", async () => {
    await requestErasure(keptId, "succeeded")
    const { id, batches, directory } = await localBackup()
    backupId = id
    cpSync(directory, join(work, "backup"), { recursive: true })
    const set = ["--set", `local/${id}`]
    const url = await newTarget()
    const lossAt = at(0)
    authorize({ kind: "total-loss", lossAt })
    // Every batch of the storage was made before the snapshot.
    expect((await run("fetch-backup", set)).code).toBe(0)
    const before = await run("restore-backup", ["load", "--dry-run"])
    expect(before.code).toBe(1)
    expect(before.stderr).toContain("erasure batch coverage precedes the backup snapshot")

    env.PORTFOLIO_HOST_ERASURE_DIRECTORY = batches
    // Without the storage, the packages of config/ and the batches come from where they are.
    const offline = await run("fetch-backup", [...set, "--offline"], withoutR2)
    expect(offline.code, offline.stderr).toBe(0)
    expect(offline.stdout).toContain("the storage was not asked")
    expect(
      (await run("fetch-backup", ["--set", "daily/2026-12-25", "--offline"], withoutR2)).stderr
    ).toContain("only a set of this host")
    expect((await run("fetch-backup", ["--list", "--offline"], withoutR2)).stderr).toContain(
      "Usage"
    )
    // A file that is there and cannot be read is not a host without batches.
    const [batch] = readdirSync(batches).filter((name) => !name.startsWith("."))
    chmodSync(join(batches, batch!), 0o000)
    const unreadable = await run("fetch-backup", set)
    chmodSync(join(batches, batch!), 0o700)
    expect(unreadable.code).toBe(1)
    expect(unreadable.stderr).toContain("EACCES")
    const fetched = await run("fetch-backup", set)
    expect(fetched.code, fetched.stderr).toBe(0)
    await completeRestoration(url)
    expect(await isErased(url, keptId)).toBe(true)
  }, 180_000)

  // The bucket after every rotation expired: what the owner copied to hold/, and config/.
  const heldBucket = async (from: string): Promise<S3Storage> => {
    const storage = bucketStorage()
    const kept = await createTestBucket(s3, `portfolio-cli-${randomUUID().slice(0, 8)}`)
    env.PORTFOLIO_R2_BUCKET = kept.bucket
    const target = bucketStorage()
    const copy = async (key: string, to: string): Promise<void> =>
      target.putObject(to, new Uint8Array(await storage.getObject(key)))
    for (const key of await storage.listKeys("daily/")) await copy(key, `hold/incident/${key}`)
    for (const key of await storage.listKeys(`erasures/${from}/`)) {
      await copy(key, key.replace("erasures/", "hold/"))
    }
    await copy("config/config-v4.json.enc", "config/config-v4.json.enc")
    return target
  }
  const publishV5 = async (storage: S3Storage): Promise<void> => {
    const v5 = await uploadConfigPackage({
      storage,
      payload: { version: 5, secrets: { BETTER_AUTH_SECRET: secrets[3]! } },
      ageRecipient: env.PORTFOLIO_AGE_RECIPIENT!,
    })
    env.PORTFOLIO_CONFIG_INVENTORY_FILE = privateFile("inventory-v5.json", {
      ...{ activeVersion: 5, minimumVersion: 5, pendingPublication: false },
      packages: {
        "4": { sha256: env.PORTFOLIO_CONFIG_SHA256!, size: env.PORTFOLIO_CONFIG_SIZE! },
        "5": { sha256: v5.sha256, size: v5.size },
      },
    })
  }

  it("restores what is only left in hold/, with the package of its time and the active one", async () => {
    const last = await exportErasures()
    const storage = await heldBucket(last.key)
    await publishV5(storage)
    const sets = await run("fetch-backup", ["--list"])
    expect(sets.code, sets.stderr).toBe(0)
    const [set, counts] = sets.stdout.trim().split("\n")
    expect(set).toMatch(/^hold\/incident\/daily\/\d{4}-\d\d-\d\d$/)
    expect(counts).toBe("batches in the storage: erasures=0 hold=1")
    for (const _ of ["chosen", "right before the load"]) {
      const fetched = await run("fetch-backup", ["--set", set!])
      expect(fetched.code, fetched.stderr).toBe(0)
      expect(fetched.stdout).toContain(`id=${backupId} `)
      expect(fetched.stdout).toContain("config packages: v4, v5")
      expect(fetched.stdout).toContain("erasure batches: erasures=0 hold=1")
    }
    const url = await newTarget()
    // The later batches expired: what the kept one covers ends at its own coverage.
    env.PORTFOLIO_MAX_COVERAGE_GAP_SECONDS = "0"
    authorize({ kind: "total-loss" })
    const gap = await run("restore-backup", ["load", "--dry-run"])
    expect(gap.code).toBe(1)
    expect(gap.stderr).toContain("coverage gap exceeds")
    delete env.PORTFOLIO_MAX_COVERAGE_GAP_SECONDS
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    await completeRestoration(url)
  }, 180_000)

  it("restores a local backup of an older configuration without any set of the day", async () => {
    const backups = join(root, "backups")
    const made = await run("local-backup", [], {
      DATABASE_URL: database.backupUrl,
      PORTFOLIO_BACKUP_KIND: "manual",
      PORTFOLIO_BACKUP_DIRECTORY: backups,
      PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: join(root, "local-erasures"),
      PORTFOLIO_R2_ENDPOINT: undefined,
      PORTFOLIO_R2_BUCKET: undefined,
      PORTFOLIO_R2_ACCESS_KEY_ID: undefined,
      PORTFOLIO_R2_SECRET_ACCESS_KEY: undefined,
    })
    expect(made.code, made.stderr).toBe(0)
    backupId = /completed: (\S+)/.exec(made.stdout)![1]!
    const last = await exportErasures()
    await publishV5(bucketStorage())
    for (const key of await bucketStorage().listKeys("daily/")) await removeFromBucket(key)
    for (const prefix of ["weekly/", "monthly/"]) {
      for (const key of await bucketStorage().listKeys(prefix)) await removeFromBucket(key)
    }
    const sets = await run("fetch-backup", ["--list"])
    expect(sets.stdout).toContain("backup sets in the storage: none\nbatches in the storage: ")
    const set = `local/${backupId}`
    expect((await run("fetch-backup", ["--set", set])).stderr).toContain("put it in backup/ first")
    cpSync(join(backups, backupId), join(work, "backup"), { recursive: true })
    for (const _ of ["chosen", "right before the load"]) {
      const fetched = await run("fetch-backup", ["--set", set])
      expect(fetched.code, fetched.stderr).toBe(0)
      expect(fetched.stdout).toContain("config packages: v4, v5")
    }
    const url = await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    // Only its integrity counts, and without it nothing is restored.
    const historical = join(work, "config", "config-v4.json.enc")
    const bytes = readFileSync(historical)
    writeFileSync(historical, "tampered", { mode: 0o600 })
    expect((await run("restore-backup", ["load", "--dry-run"])).code).toBe(1)
    rmSync(historical)
    expect((await run("restore-backup", ["load", "--dry-run"])).code).toBe(1)
    writeFileSync(historical, bytes, { mode: 0o600 })
    await completeRestoration(url)
  }, 180_000)

  it("does not bring back an erased message that nothing named, once the owner asks for it", async () => {
    const unnamed = "Uma mensagem eliminada que nenhum pedido nomeia"
    const inspect = async () => (await runGuideSql(database.backupUrl, unnamed))[0]!
    const batches = async (): Promise<Set<string>> =>
      new Set((await bucketStorage().listKeys("erasures/")).map((key) => key.split("/")[1]!))
    // The backup has the message with its content, and no batch ever named it.
    for (const statement of [
      "delete from app.operation where action = 'contact-message.erase' and resource_id = $1",
      "delete from app.erasure_registry where message_id = $1",
    ]) {
      await database.adminPool.query(statement, [keptId])
    }
    await clearMessage(keptId)
    let isNamed = false
    try {
      const before = await batches()
      const failed = await run("erasure-export", [], { DATABASE_URL: database.backupUrl })
      expect(failed.code).toBe(1)
      expect(failed.stderr).toContain(`erasure evidence: erasure-unexplained message=${keptId}`)
      const published = [...(await batches())].filter((key) => !before.has(key))
      expect(published).toHaveLength(1)
      const others = (await readBatch(published[0]!)).map((entry) => entry.messageId)
      expect(others).toContain(erasedId)
      expect(others).not.toContain(keptId)

      expect(await inspect()).toEqual([
        { organization_id: organizationId, id: keptId, erased_at: expect.any(Date) as Date },
      ])
      const request = await requestErasureAsOwner({
        apiUrl: database.apiUrl,
        fixtures: database.pool,
        organizationId,
        messageId: keptId,
      })
      expect(request).toMatchObject({ statusCode: 202, status: "succeeded" })
      isNamed = true
      expect(await inspect()).toEqual([])
      const last = await exportErasures()
      expect((await readBatch(last.key)).filter((entry) => entry.messageId === keptId)).toEqual([
        expect.objectContaining({ operationId: request.operationId, state: "done" }),
      ])

      expect((await fetchBackup()).code).toBe(0)
      const url = await newTarget()
      authorize({ kind: "total-loss", lossAt: last.coverageAt })
      const restored = () =>
        withPool(url, async (pool) => {
          const { rows } = await pool.query(
            `select name, email, message, erased_at is not null as erased
               from app.contact_message where id = $1`,
            [keptId]
          )
          return rows
        })
      const loaded = await execute("load")
      expect(loaded.code, loaded.stderr).toBe(0)
      // The old backup does have what must not come back.
      expect(await restored()).toEqual([
        expect.objectContaining({ message: "Synthetic text", erased: false }),
      ])
      await runMigrations(url)
      const merged = await execute("merge")
      expect(merged.code, merged.stderr).toBe(0)
      await restoreOwner(url)
      const verified = await run("restore-backup", ["verify"])
      expect(verified.code, verified.stderr).toBe(0)
      expect(await restored()).toEqual([{ name: null, email: null, message: null, erased: true }])
    } finally {
      // Left without a name, it would fail every export of the tests that follow.
      if (!isNamed) {
        await database.pool.query("delete from app.contact_message where id = $1", [keptId])
      }
    }
  }, 180_000)

  it("takes a damaged batch out of the union only with its coverage and its code", async () => {
    const first = await exportErasures()
    const last = await exportErasures()
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    const damage = (coverageAt: string, sequence: string, isSigned = true): string => {
      const key = `${coverageAt.replace(/[-:.]/g, "")}-local`
      const directory = join(work, "erasures", key)
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const { signature, ...envelope } = JSON.parse(
        readFileSync(join(work, "erasures", first.key, "envelope.json"), "utf8")
      ) as { signature: string }
      const claims = { ...envelope, coverageAt, sequence }
      writeFileSync(
        join(directory, "envelope.json"),
        JSON.stringify(
          isSigned ? signJson(claims, env.PORTFOLIO_SIGNING_PRIVATE_KEY!) : { ...claims, signature }
        ),
        { mode: 0o600 }
      )
      writeFileSync(join(directory, "ciphertext.age"), "partial", { mode: 0o600 })
      return `erasures/${key}`
    }
    const aside = (name: string, ...args: string[]) =>
      run("fetch-backup", ["--set-aside", name, ...args])
    authorize({ kind: "total-loss", lossAt: last.coverageAt })

    // Kept by another download, and it blocks the restoration.
    const covered = damage("2026-01-01T00:00:00.000Z", "1")
    const key = covered.split("/")[1]!
    const kept = await fetchBackup()
    expect(kept.code).toBe(1)
    expect(kept.stderr).toContain(`${covered} (it had a signed envelope and lost a part`)
    const blocked = await run("restore-backup", ["load", "--dry-run"])
    expect(blocked.stderr).toMatch(
      new RegExp(`erasure batch ${key} is invalid[\\s\\S]*--set-aside`)
    )

    // A valid batch, one that the storage has and one that needs another key are not damaged.
    expect((await aside(`erasures/${first.key}`, "--dry-run")).stderr).toContain("is not damaged")
    const keys = env.PORTFOLIO_SIGNING_PUBLIC_KEYS!
    env.PORTFOLIO_SIGNING_PUBLIC_KEYS = JSON.stringify({
      "other:1": generateEd25519KeyPair().publicKey,
    })
    expect((await aside(`erasures/${first.key}`, "--dry-run")).stderr).toContain(
      "signing key is not in the inventory"
    )
    env.PORTFOLIO_SIGNING_PUBLIC_KEYS = keys
    const stored = join(work, "erasures", first.key, "ciphertext.age")
    const bytes = readFileSync(stored)
    writeFileSync(stored, "partial")
    expect((await aside(`erasures/${first.key}`, "--dry-run")).stderr).toContain(
      "is still in the storage"
    )
    writeFileSync(stored, bytes)

    const plannedEnv = { ...env }
    const evidence = join(work, "erasures", key, "ciphertext.age")
    const extra = join(work, "hold", "20260101T000000000Z-newer")
    const extraLocal = join(work, "local", "20260101T000000000Z-newer")
    const putNewer = async (directory: string): Promise<void> => {
      const newer = await craftBatch(await readBatch(last.key), at(HOUR))
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      writeFileSync(join(directory, "envelope.json"), newer.envelope, { mode: 0o600 })
      writeFileSync(join(directory, "ciphertext.age"), newer.ciphertext, { mode: 0o600 })
    }
    const copy = join(root, "copy")
    const code = await proveInputs(
      "fetch-backup --set-aside",
      ["--set-aside", covered],
      {
        "arguments:batch": {
          args: ["--set-aside", `hold/${key}`],
          refusal: /is not in the working directory/,
        },
        "env:PORTFOLIO_R2_ENDPOINT": {
          apply: () => {
            env.PORTFOLIO_R2_ENDPOINT = env.PORTFOLIO_R2_ENDPOINT!.replace("127.0.0.1", "localhost")
          },
        },
        "env:PORTFOLIO_R2_BUCKET": {
          apply: () => {
            env.PORTFOLIO_R2_BUCKET = `${env.PORTFOLIO_R2_BUCKET}-other`
          },
          refusal: /object storage/,
        },
        "env:PORTFOLIO_R2_ACCESS_KEY_ID": {},
        "env:PORTFOLIO_R2_SECRET_ACCESS_KEY": {},
        "env:PORTFOLIO_R2_REGION": {},
        "env:PORTFOLIO_R2_CHECKSUM": {
          apply: () => {
            env.PORTFOLIO_R2_CHECKSUM = "sha256"
          },
        },
        "env:PORTFOLIO_RESTORATION_DIRECTORY": {
          apply: () => {
            cpSync(work, copy, { recursive: true })
            env.PORTFOLIO_RESTORATION_DIRECTORY = copy
          },
        },
        "env:PORTFOLIO_SIGNING_PUBLIC_KEYS": {
          apply: () => {
            env.PORTFOLIO_SIGNING_PUBLIC_KEYS = JSON.stringify({
              ...(JSON.parse(keys) as object),
              "other:1": generateEd25519KeyPair().publicKey,
            })
          },
        },
        ...alternateKeyChanges(),
        "work:erasures": { apply: () => writeFileSync(evidence, "partial, changed") },
        // A newer valid batch changes what covers the damaged one.
        "work:hold": { apply: () => putNewer(extra) },
        "work:local": { apply: () => putNewer(extraLocal) },
        "work:rejected": {
          apply: () => mkdirSync(join(work, "rejected", "hold"), { recursive: true }),
        },
        "work:state": {},
        "world:bucket": {},
        "world:clock": {},
      },
      {
        restore: () => {
          env = { ...plannedEnv }
          writeFileSync(evidence, "partial")
          for (const path of [extra, extraLocal, copy])
            rmSync(path, { recursive: true, force: true })
        },
        unchanged: async () => readFileSync(evidence, "utf8"),
      }
    )
    const done = await aside(covered, "--confirm", code)
    expect(done.code, done.stderr).toBe(0)
    expect(done.stdout).toContain("covered: the latest valid batch")
    expect(readFileSync(join(work, "rejected", covered, "ciphertext.age"), "utf8")).toBe("partial")
    const audit = readFileSync(join(work, "state", "audit.jsonl"), "utf8")
    expect(audit).toContain(`"batch":"${covered}"`)
    codeOf(await run("restore-backup", ["load", "--dry-run"]))
    // What was set aside and cannot be read is neither covered nor missing.
    const claimed = join(work, "rejected", covered, "envelope.json")
    chmodSync(claimed, 0o000)
    const unreadable = await run("restore-backup", ["load", "--dry-run"])
    expect(unreadable.code).toBe(1)
    expect(unreadable.stdout).not.toContain("--confirm")
    chmodSync(claimed, 0o600)

    // What a valid batch does not reach is still an interval without coverage, by date or sequence,
    // and so is a claim that nobody signed.
    for (const claims of [
      ["2098-01-01T00:00:00.000Z", "1", true],
      ["2026-01-02T00:00:00.000Z", "999999", true],
      ["2026-01-02T00:00:00.000Z", "1", false],
    ] as const) {
      const name = damage(claims[0], claims[1], claims[2])
      const shown = await aside(name, "--dry-run")
      expect(shown.stdout).toContain("NOT covered")
      expect((await aside(name, "--confirm", codeOf(shown))).code).toBe(0)
      const uncovered = await run("restore-backup", ["load", "--dry-run"])
      expect(uncovered.code).toBe(1)
      expect(uncovered.stderr).toContain(name)
      rmSync(join(work, "rejected", name), { recursive: true })
    }
    // The bucket never had them, so another download does not bring them back.
    expect((await fetchBackup()).code).toBe(0)
    await completeRestoration(url)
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

    // Batches that a second key of the owner also opens: nothing but the code can tell the two
    // identities apart.
    const second = await generateAgeIdentity()
    for (const key of readdirSync(join(work, "erasures"))) {
      const path = (file: string): string => join(work, "erasures", key, file)
      const { coverageAt } = JSON.parse(readFileSync(path("envelope.json"), "utf8")) as {
        coverageAt: string
      }
      const batch = await craftBatch(await readBatch(key), coverageAt, [
        env.PORTFOLIO_AGE_RECIPIENT!,
        second.recipient,
      ])
      writeFileSync(path("envelope.json"), batch.envelope)
      writeFileSync(path("ciphertext.age"), batch.ciphertext)
    }
    secrets.push(second.identity)
    const pristine = join(root, "pristine")
    cpSync(join(work, "erasures"), join(pristine, "erasures"), { recursive: true })
    cpSync(join(work, "backup"), join(pristine, "backup"), { recursive: true })
    const plannedEnv = { ...env }
    const request = join(work, "recompose", "request.json")
    const code = await proveInputs(
      "restore-backup recompose",
      ["recompose"],
      {
        "env:PORTFOLIO_RESTORATION_DIRECTORY": {
          apply: () => {
            cpSync(work, join(root, "copy"), { recursive: true })
            env.PORTFOLIO_RESTORATION_DIRECTORY = join(root, "copy")
          },
        },
        "env:PORTFOLIO_SIGNING_PUBLIC_KEYS": {
          apply: () => {
            env.PORTFOLIO_SIGNING_PUBLIC_KEYS = JSON.stringify({
              ...(JSON.parse(env.PORTFOLIO_SIGNING_PUBLIC_KEYS!) as object),
              "other:1": generateEd25519KeyPair().publicKey,
            })
          },
        },
        ...alternateKeyChanges(),
        "env:PORTFOLIO_AGE_IDENTITY_FILE": {
          apply: () => {
            env.PORTFOLIO_AGE_IDENTITY_FILE = privateFile("second.txt", second.identity)
          },
        },
        "env:PORTFOLIO_RESTORATION_AUTHORIZATION_FILE": {
          apply: () =>
            authorize(source, { ...fixed, window: { from: at(-2 * HOUR), to: at(2 * HOUR) } }),
        },
        "env:PORTFOLIO_RESTORE_DATABASE_URL": {
          apply: async () => {
            await newTarget()
          },
        },
        "work:backup": {
          apply: () => {
            const path = join(work, "backup", "backup-manifest.json")
            const manifest = JSON.parse(readFileSync(path, "utf8")) as { id: string }
            writeFileSync(path, JSON.stringify({ ...manifest, id: "other" }))
          },
          refusal: /backup manifest/,
        },
        "work:erasures": {
          apply: () =>
            cpSync(
              join(work, "erasures", complete.key),
              join(work, "erasures", `${complete.key}-copy`),
              { recursive: true }
            ),
        },
        "work:hold": {
          apply: () =>
            cpSync(join(work, "erasures", complete.key), join(work, "hold", complete.key), {
              recursive: true,
            }),
        },
        "work:local": {
          apply: () =>
            cpSync(join(work, "erasures", complete.key), join(work, "local", complete.key), {
              recursive: true,
            }),
        },
        "work:recompose": { apply: () => mkdirSync(join(work, "recompose"), { recursive: true }) },
        "work:state": {},
        "world:clock": {},
      },
      {
        restore: () => {
          env = { ...plannedEnv }
          authorize(source, fixed)
          for (const name of ["erasures", "backup"]) {
            rmSync(join(work, name), { recursive: true, force: true })
            cpSync(join(pristine, name), join(work, name), { recursive: true })
          }
          rmSync(join(work, "hold"), { recursive: true, force: true })
          rmSync(join(work, "local"), { recursive: true, force: true })
          mkdirSync(join(work, "hold"), { mode: 0o700 })
        },
        unchanged: async () => existsSync(request),
      }
    )
    expect(existsSync(request)).toBe(false)
    const requested = await run("restore-backup", ["recompose", "--confirm", code])
    expect(requested.code, requested.stderr).toBe(0)
    expect(statSync(request).mode & 0o777).toBe(0o600)

    // The job that signs sees neither the age identity nor the rest of the working directory.
    env = { ...env, PORTFOLIO_RECOMPOSITION_DIRECTORY: join(work, "recompose") }
    for (const name of [
      "PORTFOLIO_RESTORATION_DIRECTORY",
      "PORTFOLIO_AGE_IDENTITY_FILE",
      "PORTFOLIO_RESTORE_DATABASE_URL",
      "PORTFOLIO_RESTORATION_AUTHORIZATION_FILE",
    ]) {
      delete env[name]
    }
    const signerEnv = { ...env }
    const storage = bucketStorage()
    const batches = await storage.listKeys("erasures/")
    const original = readFileSync(request)
    const signCode = await proveInputs(
      "erasure-recompose",
      [],
      {
        "env:PORTFOLIO_R2_ENDPOINT": {
          apply: () => {
            env.PORTFOLIO_R2_ENDPOINT = env.PORTFOLIO_R2_ENDPOINT!.replace("127.0.0.1", "localhost")
          },
        },
        "env:PORTFOLIO_R2_BUCKET": {
          apply: () => {
            env.PORTFOLIO_R2_BUCKET = `${env.PORTFOLIO_R2_BUCKET}-other`
          },
        },
        "env:PORTFOLIO_R2_ACCESS_KEY_ID": {
          apply: () => {
            env.PORTFOLIO_R2_ACCESS_KEY_ID = "rotated"
          },
        },
        "env:PORTFOLIO_R2_SECRET_ACCESS_KEY": {
          apply: () => {
            env.PORTFOLIO_R2_SECRET_ACCESS_KEY = "rotated"
          },
        },
        "env:PORTFOLIO_R2_REGION": {
          apply: () => {
            env.PORTFOLIO_R2_REGION = "other"
          },
        },
        "env:PORTFOLIO_R2_CHECKSUM": {
          apply: () => {
            env.PORTFOLIO_R2_CHECKSUM = "sha256"
          },
        },
        "env:PORTFOLIO_RECOMPOSITION_DIRECTORY": {
          apply: () => {
            cpSync(join(work, "recompose"), join(root, "recompose-copy"), { recursive: true })
            env.PORTFOLIO_RECOMPOSITION_DIRECTORY = join(root, "recompose-copy")
          },
        },
        "env:PORTFOLIO_AGE_RECIPIENT": {
          apply: () => {
            env.PORTFOLIO_AGE_RECIPIENT = second.recipient
          },
          refusal: /another owner key/,
        },
        "env:PORTFOLIO_SIGNING_PRIVATE_KEY": {
          apply: () => {
            env.PORTFOLIO_SIGNING_PRIVATE_KEY = generateEd25519KeyPair().privateKey
          },
        },
        "env:PORTFOLIO_SIGNING_KEY_REF": {
          apply: () => {
            env.PORTFOLIO_SIGNING_KEY_REF = "host-ed25519:test-2"
          },
        },
        "work:recompose": {
          apply: () => {
            const value = JSON.parse(original.toString()) as { entries: ErasureEntry[] }
            writeFileSync(request, JSON.stringify({ ...value, entries: value.entries.slice(1) }))
          },
          refusal: /recomposition request does not match its content/,
        },
        "world:bucket": {},
        "world:clock": {},
      },
      {
        restore: () => {
          env = { ...signerEnv }
          writeFileSync(request, original)
        },
        unchanged: () => storage.listKeys("erasures/"),
      }
    )
    expect(await storage.listKeys("erasures/")).toEqual(batches)

    // The network fails between the two uploads, and the ciphertext alone reaches the storage.
    const failing = new Proxy(storage, {
      get: (target, name) =>
        name === "putObject"
          ? async (key: string, ...rest: [Uint8Array, object]) => {
              if (key.endsWith("envelope.json")) throw new Error("connection lost")
              return target.putObject(key, ...rest)
            }
          : (Reflect.get(target, name) as (...args: unknown[]) => unknown).bind(target),
    })
    const direct = {
      requestDirectory: join(work, "recompose"),
      storage: failing,
      target: { endpoint: env.PORTFOLIO_R2_ENDPOINT!, bucket: env.PORTFOLIO_R2_BUCKET! },
      signingPrivateKey: env.PORTFOLIO_SIGNING_PRIVATE_KEY!,
      keyRef: KEY_REF,
      ageRecipient: env.PORTFOLIO_AGE_RECIPIENT!,
      clock: new ManualClock(Date.now()),
      confirmationCode: signCode,
    }
    await expect(signRecomposition(direct)).rejects.toThrow("connection lost")
    const half = (await storage.listKeys("erasures/")).filter((key) => !batches.includes(key))
    expect(half).toEqual([expect.stringMatching(/ciphertext\.age$/)])
    const newKey = half[0]!.split("/")[1]!
    // The interrupted publication is part of the plan: completing it is a new simulation.
    expect((await run("erasure-recompose", ["--confirm", signCode])).stderr).toMatch(MISMATCH)
    const resume = await run("erasure-recompose", ["--dry-run"])
    expect(resume.stdout).toContain(`resuming=${newKey}`)
    const signed = await run("erasure-recompose", ["--confirm", codeOf(resume)])
    expect(signed.code, signed.stderr).toBe(0)
    expect(signed.stdout).toContain(`final batch published: key=${newKey}`)
    // Repeating it again publishes nothing else.
    const again = await run("erasure-recompose", [
      "--confirm",
      codeOf(await run("erasure-recompose", ["--dry-run"])),
    ])
    expect(again.stdout).toContain(`final batch published: key=${newKey}`)
    expect((await storage.listKeys("erasures/")).filter((key) => !batches.includes(key))).toEqual([
      `erasures/${newKey}/ciphertext.age`,
      `erasures/${newKey}/envelope.json`,
    ])
    // The owner can read it: it was encrypted to the confirmed key.
    env = { ...plannedEnv }
    expect(canonicalJson(await readBatch(newKey))).toBe(
      canonicalJson((JSON.parse(original.toString()) as { entries: unknown }).entries)
    )

    // Above, the test encrypted the copies again for two owners: the storage has other ones.
    rmSync(join(work, "erasures"), { recursive: true })
    const finalFetch = await fetchBackup()
    expect(finalFetch.stdout, finalFetch.stderr).toContain(`latest erasure batch: key=${newKey}`)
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
  }, 300_000)

  it("takes the public key from the single pair in every command, and it enters the code", async () => {
    const last = await exportErasures()
    const history = JSON.parse(env.PORTFOLIO_SIGNING_PUBLIC_KEYS!) as Record<string, string>
    delete env.PORTFOLIO_SIGNING_PUBLIC_KEYS
    env.PORTFOLIO_SIGNING_KEY_REF = KEY_REF
    env.PORTFOLIO_SIGNING_PUBLIC_KEY = history[KEY_REF]!
    expect((await fetchBackup()).code).toBe(0)
    const url = await newTarget()
    authorize({ kind: "total-loss", lossAt: last.coverageAt })
    env.PORTFOLIO_RESTORED_CONFIG_FILE = join(memory(), "config.json")
    const configured = await run("restore-backup", ["config"])
    expect(configured.code, configured.stderr).toBe(0)
    const code = codeOf(await run("restore-backup", ["load", "--dry-run"]))
    // Each half of the pair on its own makes the signatures of this backup worthless.
    for (const wrong of [
      { PORTFOLIO_SIGNING_KEY_REF: "other:1" },
      { PORTFOLIO_SIGNING_PUBLIC_KEY: generateEd25519KeyPair().publicKey },
    ]) {
      const refused = await run("restore-backup", ["load", "--confirm", code], wrong)
      expect(refused.code, JSON.stringify(wrong)).toBe(1)
    }
    await completeRestoration(url)
    // Nothing to do for these here, but they read the keys before they say so.
    for (const [cli, args] of [
      ["restore-backup", ["recompose", "--dry-run"]],
      ["fetch-backup", ["--set-aside", `erasures/${last.key}`, "--dry-run"]],
      ["fetch-backup", ["--set", "local/other", "--offline"]],
    ] as const) {
      expect((await run(cli, [...args])).code, args[0]).toBe(1)
    }
  }, 180_000)

  // Runs last: every process of this file wrote down what it read.
  it("reads nothing that the table of inputs does not have", () => {
    const seen = new Map<Command, Set<string>>()
    for (const line of readFileSync(recorded, "utf8").trim().split("\n")) {
      const { argv, kind, name } = JSON.parse(line) as {
        argv: string[]
        kind: "env" | "read" | "write"
        name: string
      }
      const cli = /([a-z-]+)\.ts$/.exec(argv[0]!)![1]!
      const command = commandOf(cli, argv.slice(1))
      // The PostgreSQL tools of the tests run in Docker, and only they use these two.
      const wrapper = ["PORTFOLIO_DOCKER_CONTEXT", "PORTFOLIO_BACKUP_POSTGRES_IMAGE"]
      if (command === null || wrapper.includes(name)) continue
      const inputs: CommandInputs = COMMANDS[command]
      if (kind === "env") {
        expect(Object.keys(inputs.env), `${command} reads ${name}`).toContain(name)
      } else if (command !== "erasure-recompose") {
        expect(Object.keys(inputs.work), `${command} uses ${name}`).toContain(name)
        if (kind === "write") {
          expect(inputs.work[name]!.access, `${command} writes ${name}`).toBe("rw")
        }
      }
      seen.set(command, (seen.get(command) ?? new Set()).add(`${kind}:${name}`))
    }
    const restoring = (Object.keys(COMMANDS) as Command[]).filter(
      (command) => !command.startsWith("isolated-origin")
    )
    expect([...seen.keys()].sort()).toEqual(restoring.sort())
    // And the table has nothing that no process reads.
    for (const [command, names] of seen) {
      for (const name of Object.keys((COMMANDS[command] as CommandInputs).env)) {
        expect([...names], `${command} never reads ${name}`).toContain(`env:${name}`)
      }
    }
  })
})
