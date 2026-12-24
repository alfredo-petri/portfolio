import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import pg from "pg"
import { PgBoss } from "pg-boss"

import { PGBOSS_SCHEMA, PGBOSS_SEND_IT_QUEUE, QUEUE_DEFINITIONS, SCHEDULES } from "@portfolio/db"
import { createEmptyDatabase } from "@portfolio/db/testing"
import { provisionDatabaseRoles, testRolePasswords } from "../../../db/src/roles.ts"
import { testDatabaseUrlForRole } from "../../../db/src/roles.ts"

const MIGRATIONS = fileURLToPath(new URL("../../../db/migrations", import.meta.url))
const INITIAL_SQL = readFileSync(`${MIGRATIONS}/0000_initial.sql`, "utf8")
const JOURNAL = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as {
  entries: { tag: string; when: number }[]
}
const INITIAL_WHEN = JOURNAL.entries.find((entry) => entry.tag === "0000_initial")?.when ?? 0

const installLegacyPgBoss = async (connectionString: string): Promise<void> => {
  const boss = new PgBoss({
    connectionString,
    schema: PGBOSS_SCHEMA,
    migrate: true,
    supervise: false,
    schedule: false,
    registerInstance: false,
    max: 2,
    connectionTimeoutMillis: 2_000,
  })
  boss.on("error", () => undefined)
  await boss.start()
  try {
    for (const { name, ...options } of QUEUE_DEFINITIONS) {
      const existing = await boss.getQueue(name)
      if (existing) {
        const { retryLimit, retryDelay, retryBackoff, deadLetter } = options
        await boss.updateQueue(name, { retryLimit, retryDelay, retryBackoff, deadLetter })
      } else {
        await boss.createQueue(name, options)
      }
    }
    for (const { name, cron } of SCHEDULES) {
      await boss.schedule(name, cron, {}, { tz: "UTC" })
    }
    await boss.createQueue(PGBOSS_SEND_IT_QUEUE)
  } finally {
    await boss.stop({ graceful: false })
  }
}

const createMigrationTable = async (client: pg.Client): Promise<void> => {
  await client.query("create schema if not exists drizzle")
  await client.query(`
    create table if not exists drizzle.__drizzle_migrations (
      id serial primary key,
      hash text not null,
      created_at bigint
    )
  `)
}

const adminForDatabase = (adminUrl: string, name: string): string => {
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  return url.toString()
}

// A real 0.4.2 database for tests: only migration 0000, then provision-roles (without the later
// grants.sql that only db:migrate applies), so portfolio_backup receives only provisioning access.
export const createLegacy042Database = async (
  adminUrl: string,
  name: string
): Promise<{ migrationUrl: string; backupUrl: string }> => {
  const migrationUrl = await createEmptyDatabase(adminUrl, name)
  const client = new pg.Client({ connectionString: migrationUrl })
  client.on("error", () => undefined)
  await client.connect()
  try {
    await client.query("create schema if not exists drizzle")
    await client.query(`
      create table if not exists drizzle.__drizzle_migrations (
        id serial primary key,
        hash text not null,
        created_at bigint
      )
    `)
    await client.query("begin")
    for (const statement of INITIAL_SQL.split("--> statement-breakpoint")) {
      if (statement.trim()) await client.query(statement)
    }
    await client.query(
      `insert into drizzle.__drizzle_migrations ("hash", "created_at") values ($1, $2)`,
      [createHash("sha256").update(INITIAL_SQL).digest("hex"), INITIAL_WHEN]
    )
    await client.query("commit")
  } finally {
    await client.end().catch(() => undefined)
  }
  await installLegacyPgBoss(migrationUrl)
  await provisionDatabaseRoles(adminForDatabase(adminUrl, name), testRolePasswords(adminUrl))
  return {
    migrationUrl,
    backupUrl: testDatabaseUrlForRole(adminUrl, name, "backup"),
  }
}

// Simulates Drizzle having created the drizzle schema and migration table before the very first
// migration failed. The retry deploy runs provision-roles again, which now grants backup read
// access on the existing drizzle objects.
export const simulateInterruptedFirstMigration = async (
  adminUrl: string,
  name: string,
  migrationUrl: string
): Promise<void> => {
  const client = new pg.Client({ connectionString: migrationUrl })
  client.on("error", () => undefined)
  await client.connect()
  try {
    await createMigrationTable(client)
  } finally {
    await client.end().catch(() => undefined)
  }
  await provisionDatabaseRoles(adminForDatabase(adminUrl, name), testRolePasswords(adminUrl))
}

// Simulates a first migration that committed the Drizzle migrations but failed before installQueues
// and grants.sql: the database is no longer empty and portfolio_backup has no relations access yet.
export const simulateDrizzleCommittedBeforeGrants = async (
  adminUrl: string,
  name: string
): Promise<{ migrationUrl: string; backupUrl: string }> => {
  const migrationUrl = await createEmptyDatabase(adminUrl, name)
  await provisionDatabaseRoles(adminForDatabase(adminUrl, name), testRolePasswords(adminUrl))
  const client = new pg.Client({ connectionString: migrationUrl })
  client.on("error", () => undefined)
  await client.connect()
  try {
    await createMigrationTable(client)
    await client.query("begin")
    for (const entry of JOURNAL.entries) {
      const sql = readFileSync(`${MIGRATIONS}/${entry.tag}.sql`, "utf8")
      for (const statement of sql.split("--> statement-breakpoint")) {
        if (statement.trim()) await client.query(statement)
      }
      await client.query(
        `insert into drizzle.__drizzle_migrations ("hash", "created_at") values ($1, $2)`,
        [createHash("sha256").update(sql).digest("hex"), entry.when]
      )
    }
    await client.query("commit")
  } catch (error) {
    await client.query("rollback").catch(() => undefined)
    throw error
  } finally {
    await client.end().catch(() => undefined)
  }
  return {
    migrationUrl,
    backupUrl: testDatabaseUrlForRole(adminUrl, name, "backup"),
  }
}
