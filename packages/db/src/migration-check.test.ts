import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { text, uuid } from "drizzle-orm/pg-core"
import { describe, expect, it } from "vitest"

import { MIGRATIONS_FOLDER } from "./migrate.ts"
import {
  loggedByMistake,
  missingErasureObjects,
  pendingMigrationStatements,
} from "./migration-check.ts"
import * as appSchema from "./schema/app.ts"
import * as authSchema from "./schema/auth.ts"

const schema = { ...appSchema, ...authSchema }

describe("pendingMigrationStatements", () => {
  it("finds nothing pending for the committed schema", async () => {
    expect(await pendingMigrationStatements(schema, MIGRATIONS_FOLDER)).toEqual([])
  })

  it("reports the statements of a schema change without a migration", async () => {
    const changed = {
      ...schema,
      example: appSchema.app.table("example", {
        id: uuid("id").primaryKey(),
        label: text("label"),
      }),
    }

    const statements = await pendingMigrationStatements(changed, MIGRATIONS_FOLDER)

    expect(statements).toHaveLength(1)
    expect(statements[0]).toContain('CREATE TABLE "app"."example"')
  })
})

// Runs a check on a copy of the migrations with one of them changed.
const withMigration = (
  name: string,
  edit: (sql: string) => string,
  check: (folder: string) => string[]
): string[] => {
  const folder = mkdtempSync(join(tmpdir(), "portfolio-migrations-"))
  try {
    cpSync(MIGRATIONS_FOLDER, folder, { recursive: true })
    const file = join(folder, name)
    writeFileSync(file, edit(readFileSync(file, "utf8")))
    return check(folder)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

describe("loggedByMistake", () => {
  const RATE_LIMIT_MIGRATION = "0001_contact_rate_limit.sql"

  it("accepts the committed migrations", () => {
    expect(loggedByMistake(MIGRATIONS_FOLDER)).toEqual([])
  })

  it.each([
    ["is generated again without UNLOGGED", (sql: string) => sql.replace("UNLOGGED ", "")],
    ["is not created", () => "select 1;"],
    [
      "becomes logged later",
      (sql: string) => `${sql}--> statement-breakpoint
ALTER TABLE "app"."contact_rate_limit" SET LOGGED;`,
    ],
    [
      "is created again as a logged table",
      (sql: string) => `${sql}--> statement-breakpoint
DROP TABLE "app"."contact_rate_limit";--> statement-breakpoint
CREATE TABLE IF NOT EXISTS app.contact_rate_limit ("client_key" text);`,
    ],
  ])("reports the rate limit table when it %s", (_case, edit) => {
    expect(withMigration(RATE_LIMIT_MIGRATION, edit, loggedByMistake)).toEqual([
      "app.contact_rate_limit",
    ])
  })
})

describe("missingErasureObjects", () => {
  const FUNCTION = "function app.register_erasure"
  const TRIGGER = "trigger register_erasure on app.operation"
  const append = (statement: string) => (sql: string) =>
    `${sql}--> statement-breakpoint\n${statement}`

  it("accepts the committed migrations", () => {
    expect(missingErasureObjects(MIGRATIONS_FOLDER)).toEqual([])
  })

  it.each<[string, (sql: string) => string, string[]]>([
    ["is commented out", (sql) => sql.replace(/^/gm, "-- "), [FUNCTION, TRIGGER]],
    [
      "is no longer deferred",
      (sql) => sql.replace("DEFERRABLE INITIALLY DEFERRED", "NOT DEFERRABLE"),
      [TRIGGER],
    ],
    [
      "is dropped later",
      append('select 1;\nDROP TRIGGER IF EXISTS "register_erasure" ON "app"."operation";'),
      [TRIGGER],
    ],
    [
      "goes with its function",
      append("drop function app.register_erasure() cascade;"),
      [FUNCTION, TRIGGER],
    ],
    ["goes with its table", append('DROP TABLE "app"."operation" CASCADE;'), [TRIGGER]],
    [
      "is disabled",
      append('ALTER TABLE "app"."operation" DISABLE TRIGGER "register_erasure";'),
      [TRIGGER],
    ],
    ["is disabled with all", append("alter table app.operation disable trigger all;"), [TRIGGER]],
  ])("reports the trigger when it %s", (_case, edit, missing) => {
    expect(withMigration("0002_erasure_registry.sql", edit, missingErasureObjects)).toEqual(missing)
  })
})
