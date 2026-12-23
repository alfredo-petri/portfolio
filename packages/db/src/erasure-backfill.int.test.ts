import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { drizzle } from "drizzle-orm/node-postgres"
import { migrate } from "drizzle-orm/node-postgres/migrator"
import pg from "pg"
import { PgBoss } from "pg-boss"
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest"

import { recoverStalledErasures } from "@portfolio/contact"
import { uuidv7 } from "@portfolio/shared-kernel"

import { createContactErasureRecoveryUnitOfWork } from "./adapters/unit-of-work.ts"
import { createDatabase } from "./database.ts"
import { MIGRATIONS_FOLDER, runMigrations } from "./migrate.ts"
import { listenPoolErrors } from "./pool.ts"
import { PGBOSS_SCHEMA, QUEUES, QUEUE_DEFINITIONS } from "./queues.ts"
import { createEmptyDatabase, uniqueTestDatabaseName } from "./testing/index.ts"
import { closeTestDatabase, waitForBlocked } from "./testing/test-database.ts"

type OperationStatus = "pending" | "succeeded" | "denied" | "failed"

const REQUESTED = "contact.message-erasure-requested"
const ERASED = "contact.message-erased"

// Only the first migration, the whole schema of 0.4.2.
const migrateTo042 = async (pool: pg.Pool): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "portfolio-migrations-"))
  try {
    cpSync(MIGRATIONS_FOLDER, folder, { recursive: true })
    const file = join(folder, "meta", "_journal.json")
    const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] }
    journal.entries = journal.entries.slice(0, 1)
    expect(journal.entries).toMatchObject([{ tag: "0000_initial" }])
    writeFileSync(file, JSON.stringify(journal))
    await migrate(drizzle({ client: pool }), { migrationsFolder: folder })
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

const setup042Database = () => {
  const adminUrl = inject("adminDatabaseUrl")
  const name = uniqueTestDatabaseName()
  const state = {} as { url: string; pool: pg.Pool }

  beforeAll(async () => {
    state.url = await createEmptyDatabase(adminUrl, name)
    state.pool = new pg.Pool({ connectionString: state.url, max: 4 })
    listenPoolErrors(state.pool, () => undefined)
    await migrateTo042(state.pool)
  })

  afterAll(() => closeTestDatabase(adminUrl, name, state.pool))

  return state
}

const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 10, minute))

const insertOrganization = async (pool: pg.Pool): Promise<string> => {
  const id = uuidv7()
  await pool.query("insert into app.organization (id, name) values ($1, 'Example')", [id])
  return id
}

type Target = { organizationId: string; operationId: string; messageId: string }

const insertOperation = (
  executor: Pick<pg.Pool, "query">,
  { organizationId, operationId, messageId }: Target,
  status: OperationStatus,
  createdAt: Date,
  completedAt: Date | null = null,
  action = "contact-message.erase"
) =>
  executor.query(
    `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
        idempotency_key, request_hash, status, created_at, completed_at)
      values ($1, $2, 'user:example-owner', $3, 'contact-message', $4, $5, 'hash', $6, $7, $8)`,
    [organizationId, operationId, action, messageId, randomUUID(), status, createdAt, completedAt]
  )

const insertEvent = (
  pool: pg.Pool,
  { organizationId, operationId, messageId }: Target,
  type: string,
  occurredAt: Date
) =>
  pool.query(
    `insert into app.domain_event (organization_id, id, type, version, occurred_at, actor_type,
        subject_type, subject_id, operation_id, payload)
      values ($1, $2, $3, 1, $4, 'user', 'contact-message', $5, $6, '{}')`,
    [organizationId, uuidv7(), type, occurredAt, messageId, operationId]
  )

const registry = async (pool: pg.Pool) => {
  const { rows } = await pool.query(
    `select organization_id as "organizationId", operation_id as "operationId",
        message_id as "messageId", state, state_version as version, reason,
        occurred_at as "occurredAt", sequence::int
      from app.erasure_registry order by sequence`
  )
  return rows
}

describe("registry of a 0.4.2 database with data (Spec 004, 8.1)", () => {
  const database = setup042Database()

  it("creates one entry per operation, in order, and the next request continues the sequence", async () => {
    const { pool, url } = database
    const organizationId = await insertOrganization(pool)
    const other = await insertOrganization(pool)
    const target = (overrides: Partial<Target> = {}): Target => ({
      organizationId,
      operationId: uuidv7(),
      messageId: uuidv7(),
      ...overrides,
    })
    const pending = { state: "pending", version: 1, reason: null }
    const done = { state: "done", version: 2, reason: null }
    const denied = { state: "denied", version: 2, reason: "denied" }
    const failed = { state: "denied", version: 2, reason: "failed" }
    const expected: unknown[] = []

    const succeeded = target()
    await insertOperation(pool, succeeded, "succeeded", at(0), at(1))
    await insertEvent(pool, succeeded, REQUESTED, at(0))
    await insertEvent(pool, succeeded, ERASED, at(1))
    expected.push({ ...succeeded, ...done, occurredAt: at(1) })

    // The same ids in another organization, with another outcome.
    const homonym = target({ ...succeeded, organizationId: other })
    await insertOperation(pool, homonym, "denied", at(0), at(2))
    await insertEvent(pool, homonym, REQUESTED, at(0))
    expected.push({ ...homonym, ...denied, occurredAt: at(2) })

    // The terminal state of the operation prevails over the events.
    const exhausted = target()
    await insertOperation(pool, exhausted, "failed", at(0), at(3))
    await insertEvent(pool, exhausted, ERASED, at(30))
    expected.push({ ...exhausted, ...failed, occurredAt: at(3) })

    const waiting = target()
    await insertOperation(pool, waiting, "pending", at(4))
    await insertEvent(pool, waiting, REQUESTED, at(4))
    expected.push({ ...waiting, ...pending, occurredAt: at(4) })

    // Without a terminal operation the events decide, whatever the clocks of API and worker say.
    const erasedOnly = target()
    await insertOperation(pool, erasedOnly, "pending", at(4))
    await insertEvent(pool, erasedOnly, REQUESTED, at(6))
    await insertEvent(pool, erasedOnly, ERASED, at(5))
    expected.push({ ...erasedOnly, ...done, occurredAt: at(5) })

    const lostOperation = target()
    await insertEvent(pool, lostOperation, REQUESTED, at(7))
    expected.push({ ...lostOperation, ...pending, occurredAt: at(7) })

    const withoutEvent = target()
    await insertOperation(pool, withoutEvent, "pending", at(8))
    expected.push({ ...withoutEvent, ...pending, occurredAt: at(8) })

    const submission = target()
    await insertOperation(pool, submission, "succeeded", at(9), at(9), "contact-message.submit")
    await insertEvent(pool, submission, "contact.message-received", at(9))

    await runMigrations(url)

    const entries = expected.map((entry, index) => ({ ...(entry as object), sequence: index + 1 }))
    expect(await registry(pool)).toEqual(entries)

    await runMigrations(url)
    expect(await registry(pool)).toEqual(entries)

    const next = target()
    await insertOperation(pool, next, "pending", at(10))
    await pool.query(
      "update app.operation set status = 'succeeded', completed_at = $2 where id = $1",
      [waiting.operationId, at(11)]
    )
    expect(await registry(pool)).toEqual([
      ...entries.filter((_, index) => index !== 3),
      { ...next, ...pending, occurredAt: at(10), sequence: 8 },
      { ...waiting, ...done, occurredAt: at(11), sequence: 9 },
    ])
  })
})

describe("requests in progress while a 0.4.2 database is migrated (Spec 004, 8.1)", () => {
  const database = setup042Database()

  it("registers the one not committed yet and the one that starts meanwhile", async () => {
    const { pool, url } = database
    const organizationId = await insertOrganization(pool)
    const [early, late] = [uuidv7(), uuidv7()].map((operationId) => ({
      organizationId,
      operationId,
      messageId: uuidv7(),
    })) as [Target, Target]
    const running: Promise<unknown>[] = []

    const client = await pool.connect()
    try {
      await client.query("begin")
      await insertOperation(client, early, "pending", at(0))
      running.push(runMigrations(url))
      await waitForBlocked(pool, 1)
      running.push(insertOperation(pool, late, "pending", at(1)))
      await waitForBlocked(pool, 2)
      await client.query("commit")
    } finally {
      await client.query("rollback")
      client.release()
      await Promise.allSettled(running)
    }

    await Promise.all(running)
    expect(await registry(pool)).toMatchObject([
      { ...early, state: "pending", sequence: 1 },
      { ...late, state: "pending", sequence: 2 },
    ])
  })
})

describe("erasures already exhausted in a 0.4.2 database (Spec 004, 8.1)", () => {
  const database = setup042Database()

  it("marks the ones with a trace in the first cycle and gives the others a new job", async () => {
    const { pool, url } = database
    const organizationId = await insertOrganization(pool)
    const boss = new PgBoss({
      connectionString: url,
      schema: PGBOSS_SCHEMA,
      migrate: true,
      supervise: false,
      schedule: false,
      registerInstance: false,
      max: 2,
    })
    boss.on("error", () => undefined)
    await boss.start()
    try {
      for (const { name, ...options } of QUEUE_DEFINITIONS) await boss.createQueue(name, options)
      const request = async (): Promise<string> => {
        const target = { organizationId, operationId: uuidv7(), messageId: uuidv7() }
        await insertOperation(pool, target, "pending", at(0))
        await boss.send(QUEUES.contactErase, target, { id: target.operationId })
        return target.operationId
      }
      const exhaust = async (id: string) => {
        await pool.query(
          "update pgboss.job set state = 'active', retry_count = retry_limit where id = $1",
          [id]
        )
        await boss.fail(QUEUES.contactErase, id, new Error("forced failure"))
      }
      const deleteFailedJob = (id: string) =>
        pool.query("delete from pgboss.job where id = $1", [id])
      const deleteDeadLetter = (id: string) =>
        pool.query("delete from pgboss.job where name = $1 and data->>'operationId' = $2", [
          QUEUES.contactEraseDead,
          id,
        ])

      const withFailedJob = await request()
      await exhaust(withFailedJob)
      await deleteDeadLetter(withFailedJob)
      const withDeadLetter = await request()
      await exhaust(withDeadLetter)
      await deleteFailedJob(withDeadLetter)
      const withoutTrace = await request()
      await exhaust(withoutTrace)
      await deleteFailedJob(withoutTrace)
      await deleteDeadLetter(withoutTrace)
      const waiting = await request()

      await runMigrations(url)
      const recover = recoverStalledErasures({
        unitOfWork: createContactErasureRecoveryUnitOfWork(createDatabase({ client: pool }), boss),
      })
      expect(await recover()).toEqual({ requeued: 1, exhausted: 2, exhaustedPending: 2 })
      expect(await recover()).toEqual({ requeued: 0, exhausted: 0, exhaustedPending: 2 })

      const { rows } = await pool.query(
        `select o.id, o.exhausted_at is not null as exhausted, o.status,
            (select count(*)::int from pgboss.job j where j.name = $1 and j.state = 'created'
              and j.data->>'operationId' = o.id::text) as queued
          from app.operation o`,
        [QUEUES.contactErase]
      )
      expect(Object.fromEntries(rows.map((row) => [row.id, row]))).toEqual({
        [withFailedJob]: { id: withFailedJob, exhausted: true, status: "pending", queued: 0 },
        [withDeadLetter]: { id: withDeadLetter, exhausted: true, status: "pending", queued: 0 },
        [withoutTrace]: { id: withoutTrace, exhausted: false, status: "pending", queued: 1 },
        [waiting]: { id: waiting, exhausted: false, status: "pending", queued: 1 },
      })
    } finally {
      await boss.stop({ graceful: false })
    }
  })
})

describe("migration of a 0.4.2 database behind a stuck transaction (Spec 004, 6.2)", () => {
  const database = setup042Database()

  const runCli = async () => {
    const cli = fileURLToPath(new URL("./cli/migrate.ts", import.meta.url))
    const child = spawn(process.execPath, [cli], {
      env: { ...process.env, DATABASE_URL: database.url },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const output = { stdout: "", stderr: "" }
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output.stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (output.stderr += chunk))
    const kill = setTimeout(() => child.kill("SIGKILL"), 12_000)
    const [code] = (await once(child, "close")) as [number | null]
    clearTimeout(kill)
    return { code, ...output }
  }

  it("gives up without effect, lets submissions go on and works when repeated", async () => {
    const { pool } = database
    const organizationId = await insertOrganization(pool)
    const target = () => ({ organizationId, operationId: uuidv7(), messageId: uuidv7() })
    const state = async () => {
      const { rows } = await pool.query(
        `select to_regclass('app.erasure_registry')::text as registry,
            to_regclass('app.contact_rate_limit')::text as "rateLimit",
            (select count(*)::int from information_schema.columns
              where table_schema = 'app' and column_name = 'exhausted_at') as columns,
            (select count(*)::int from drizzle.__drizzle_migrations) as migrations`
      )
      return rows[0]
    }
    const before = await state()
    expect(before).toEqual({ registry: null, rateLimit: null, columns: 0, migrations: 1 })

    const stuck = await pool.connect()
    try {
      await stuck.query("begin")
      await insertOperation(stuck, target(), "pending", at(0))
      const migrating = runCli()
      await waitForBlocked(pool, 1)
      const submission = target()
      const submitting = insertOperation(
        pool,
        submission,
        "succeeded",
        at(1),
        at(1),
        "contact-message.submit"
      )
      await waitForBlocked(pool, 2)

      expect(await migrating).toEqual({
        code: 1,
        stdout: "",
        stderr: "migrate failed: database operation failed (55P03)\n",
      })
      // The stuck transaction is still open.
      await submitting
      expect(await state()).toEqual(before)
      await stuck.query("commit")
    } finally {
      stuck.release(true)
    }

    expect(await runCli()).toEqual({ code: 0, stdout: "Migrations applied.\n", stderr: "" })
    expect(await registry(pool)).toMatchObject([{ state: "pending", sequence: 1 }])
  })
})
