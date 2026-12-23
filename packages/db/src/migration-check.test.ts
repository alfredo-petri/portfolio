import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { text, uuid } from "drizzle-orm/pg-core"
import { describe, expect, it } from "vitest"

import { MIGRATIONS_FOLDER } from "./migrate.ts"
import { loggedByMistake, pendingMigrationStatements } from "./migration-check.ts"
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

describe("loggedByMistake", () => {
  const RATE_LIMIT_MIGRATION = "0001_contact_rate_limit.sql"

  const withMigrations = (edit: (sql: string) => string): string[] => {
    const folder = mkdtempSync(join(tmpdir(), "portfolio-migrations-"))
    try {
      cpSync(MIGRATIONS_FOLDER, folder, { recursive: true })
      const file = join(folder, RATE_LIMIT_MIGRATION)
      writeFileSync(file, edit(readFileSync(file, "utf8")))
      return loggedByMistake(folder)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  }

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
    expect(withMigrations(edit)).toEqual(["app.contact_rate_limit"])
  })
})
