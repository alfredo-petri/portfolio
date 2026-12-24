import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import pg from "pg"

import { createEmptyDatabase } from "@portfolio/db/testing"
import { provisionDatabaseRoles, testRolePasswords } from "../../../db/src/roles.ts"
import { testDatabaseUrlForRole } from "../../../db/src/roles.ts"

const MIGRATIONS = fileURLToPath(new URL("../../../db/migrations", import.meta.url))
const INITIAL_SQL = readFileSync(`${MIGRATIONS}/0000_initial.sql`, "utf8")
const JOURNAL = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as {
  entries: { tag: string; when: number }[]
}
const INITIAL_WHEN = JOURNAL.entries.find((entry) => entry.tag === "0000_initial")?.when ?? 0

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
  await provisionDatabaseRoles(adminForDatabase(adminUrl, name), testRolePasswords(adminUrl))
  return {
    migrationUrl,
    backupUrl: testDatabaseUrlForRole(adminUrl, name, "backup"),
  }
}

// Simulates Drizzle having created the drizzle schema and migration table before the very first
// migration failed, leaving no rows and no application objects.
export const simulateInterruptedFirstMigration = async (
  adminUrl: string,
  name: string,
  migrationUrl: string
): Promise<void> => {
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
  } finally {
    await client.end().catch(() => undefined)
  }
}
