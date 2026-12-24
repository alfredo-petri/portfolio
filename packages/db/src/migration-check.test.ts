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
  const FUNCTION_BODY = "function app.register_erasure body"
  const TRIGGER_WHEN = "trigger register_erasure WHEN clause"
  const TRIGGER_CALLS = "trigger register_erasure calls app.register_erasure"
  const BACKFILL = "erasure registry backfill"
  const STATE_FUNCTION = "function app.erasure_registry_state"
  const STATE_FUNCTION_BODY = "function app.erasure_registry_state body"
  const append = (statement: string) => (sql: string) =>
    `${sql}--> statement-breakpoint\n${statement}`
  const replace = (from: string | RegExp, to: string) => (sql: string) => sql.replace(from, to)

  it("accepts the committed migrations", () => {
    expect(missingErasureObjects(MIGRATIONS_FOLDER)).toEqual([])
  })

  it.each<[string, (sql: string) => string, string[]]>([
    ["is commented out", (sql) => sql.replace(/^/gm, "-- "), [TRIGGER, BACKFILL]],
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
    ["goes with its function", append("drop function app.register_erasure() cascade;"), [TRIGGER]],
    ["goes with its table", append('DROP TABLE "app"."operation" CASCADE;'), [TRIGGER]],
    [
      "is disabled",
      append('ALTER TABLE "app"."operation" DISABLE TRIGGER "register_erasure";'),
      [TRIGGER],
    ],
    ["is disabled with all", append("alter table app.operation disable trigger all;"), [TRIGGER]],
    [
      "no longer filters by action",
      replace("NEW.\"action\" = 'contact-message.erase'", "NEW.\"action\" <> ''"),
      [TRIGGER_WHEN],
    ],
    [
      "calls another function",
      replace('EXECUTE FUNCTION "app"."register_erasure"()', 'EXECUTE FUNCTION "app"."other"()'),
      [TRIGGER_CALLS],
    ],
  ])("reports the trigger when it %s", (_case, edit, missing) => {
    expect(withMigration("0002_erasure_registry.sql", edit, missingErasureObjects)).toEqual(missing)
  })

  it.each<[string, (sql: string) => string]>([
    [
      "drops the lock that orders the sequence",
      replace(/PERFORM pg_advisory_xact_lock\(7303004\);/, ""),
    ],
    [
      "overwrites a terminal state",
      replace("WHERE registered.state_version < excluded.state_version;", ";"),
    ],
    [
      "loses the failed reason",
      replace("CASE WHEN o.status IN ('denied', 'failed') THEN o.status END", "NULL"),
    ],
    ["runs as whoever fires the trigger", replace(" SECURITY DEFINER", "")],
    [
      "becomes SECURITY INVOKER later",
      append('ALTER FUNCTION "app"."register_erasure"() SECURITY INVOKER;'),
    ],
  ])("reports the function body when it %s", (_case, edit) => {
    expect(withMigration("0003_erasure_trigger_owner.sql", edit, missingErasureObjects)).toEqual([
      FUNCTION_BODY,
    ])
  })

  it("judges the function by its last definition", () => {
    const withoutLock = replace("PERFORM pg_advisory_xact_lock(7303004);", "")
    expect(withMigration("0002_erasure_registry.sql", withoutLock, missingErasureObjects)).toEqual(
      []
    )
  })

  it.each<[string, (sql: string) => string, string[]]>([
    [
      "becomes SECURITY INVOKER",
      replace("LANGUAGE sql STABLE SECURITY DEFINER", "LANGUAGE sql STABLE SECURITY INVOKER"),
      [STATE_FUNCTION_BODY],
    ],
    ["loses the empty search_path", replace("SET search_path = ''", ""), [STATE_FUNCTION_BODY]],
    [
      "becomes SECURITY INVOKER later",
      append('ALTER FUNCTION "app"."erasure_registry_state"(uuid, uuid) SECURITY INVOKER;'),
      [STATE_FUNCTION_BODY],
    ],
    [
      "is dropped later",
      append('DROP FUNCTION "app"."erasure_registry_state"(uuid, uuid);'),
      [STATE_FUNCTION],
    ],
    [
      "changes search_path to a quoted schema later",
      append(
        'ALTER FUNCTION "app"."erasure_registry_state"(uuid, uuid) SET search_path = \'public\';'
      ),
      [STATE_FUNCTION_BODY],
    ],
    [
      "changes search_path with TO later",
      append(
        'ALTER FUNCTION "app"."erasure_registry_state"(uuid, uuid) SET search_path TO public;'
      ),
      [STATE_FUNCTION_BODY],
    ],
    [
      "resets all later",
      append('ALTER FUNCTION "app"."erasure_registry_state"(uuid, uuid) RESET ALL;'),
      [STATE_FUNCTION_BODY],
    ],
    [
      "has an unsafe second ALTER in the same block",
      append(
        'ALTER FUNCTION "app"."erasure_registry_state"(uuid, uuid) OWNER TO portfolio_erasure_trigger; ALTER FUNCTION "app"."erasure_registry_state"(uuid, uuid) SECURITY INVOKER;'
      ),
      [STATE_FUNCTION_BODY],
    ],
  ])("reports the registry state function when it %s", (_case, edit, missing) => {
    expect(withMigration("0004_erasure_registry_state.sql", edit, missingErasureObjects)).toEqual(
      missing
    )
  })

  it.each<[string, (sql: string) => string]>([
    [
      "is removed",
      replace(
        /INSERT INTO "app"\."erasure_registry"\n  \("organization_id"[\s\S]*$/,
        "select 1;\n"
      ),
    ],
    ["stops filtering erasures", replace("WHERE action = 'contact-message.erase'", "")],
    [
      "loses the operation precedence",
      replace("CASE status WHEN 'pending' THEN 3 ELSE 0 END AS precedence", "0 AS precedence"),
    ],
    [
      "stops deduplicating by organization and operation",
      replace("SELECT DISTINCT ON (organization_id, operation_id) *", "SELECT *"),
    ],
  ])("reports the backfill when it %s", (_case, edit) => {
    expect(withMigration("0002_erasure_registry.sql", edit, missingErasureObjects)).toEqual([
      BACKFILL,
    ])
  })
})
