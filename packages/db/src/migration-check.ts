import { readFileSync } from "node:fs"
import { join } from "node:path"

import { generateDrizzleJson, generateMigration, type DrizzleSnapshotJSON } from "drizzle-kit/api"

type Journal = { entries: { idx: number; tag: string }[] }

const readJournal = (migrationsFolder: string): Journal =>
  JSON.parse(readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8")) as Journal

const latestSnapshot = (migrationsFolder: string): DrizzleSnapshotJSON => {
  const journal = readJournal(migrationsFolder)
  const latest = journal.entries.at(-1)
  if (!latest) throw new Error("The migration journal has no entries")
  const file = `${String(latest.idx).padStart(4, "0")}_snapshot.json`
  return JSON.parse(
    readFileSync(join(migrationsFolder, "meta", file), "utf8")
  ) as DrizzleSnapshotJSON
}

// Compares the schema with the latest committed snapshot in memory: nothing is written and no
// prompt is shown. An empty list means the committed migrations cover the schema.
export const pendingMigrationStatements = async (
  schema: Record<string, unknown>,
  migrationsFolder: string
): Promise<string[]> => {
  const previous = latestSnapshot(migrationsFolder)
  const current = generateDrizzleJson(schema, previous.id, ["app", "auth"])
  return generateMigration(previous, current)
}

// Drizzle does not know about UNLOGGED, so neither the schema nor the snapshot shows its loss.
const UNLOGGED_TABLES = ["app.contact_rate_limit"]

const PERSISTENCE_STATEMENT =
  /\bcreate\s+(unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?([\w."]+)|\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?([\w."]+)\s+set\s+(logged|unlogged)\b/gi

// Follows the migrations in order and returns the tables that must be UNLOGGED but would not be.
export const loggedByMistake = (migrationsFolder: string): string[] => {
  const unlogged = new Set<string>()
  for (const { tag } of readJournal(migrationsFolder).entries) {
    const sql = readFileSync(join(migrationsFolder, `${tag}.sql`), "utf8")
    for (const [, createdUnlogged, created, altered, mode] of sql.matchAll(PERSISTENCE_STATEMENT)) {
      const table = (created ?? altered ?? "").replaceAll('"', "").toLowerCase()
      if (createdUnlogged || mode?.toLowerCase() === "unlogged") unlogged.add(table)
      else unlogged.delete(table)
    }
  }
  return UNLOGGED_TABLES.filter((table) => !unlogged.has(table))
}

// Drizzle does not know about functions, triggers or backfills either. Without these, erasures would
// no longer be registered in commit order (Spec 004, 8.1).
const ERASURE_FUNCTION = "function app.register_erasure"
const ERASURE_TRIGGER = "trigger register_erasure on app.operation"
const ERASURE_FUNCTION_BODY = "function app.register_erasure body"
const ERASURE_TRIGGER_WHEN = "trigger register_erasure WHEN clause"
const ERASURE_TRIGGER_CALLS = "trigger register_erasure calls app.register_erasure"
const ERASURE_BACKFILL = "erasure registry backfill"
const ERASURE_STATE_FUNCTION = "function app.erasure_registry_state"
const ERASURE_STATE_FUNCTION_BODY = "function app.erasure_registry_state body"

const FUNCTION_CREATE = /(^|; )create (or replace )?function app\.register_erasure\b/
const STATE_FUNCTION_CREATE = /(^|; )create (or replace )?function app\.erasure_registry_state\b/
const TRIGGER_CREATE =
  /(^|; )create constraint trigger register_erasure after insert or update of status on app\.operation deferrable initially deferred /
// The last definition is the one that runs. Without SECURITY DEFINER, the API and the worker could not
// register erasures, because neither has access to the registry (Spec 004, 6.4).
const FUNCTION_BODY = [
  "security definer",
  "set search_path = ''",
  "perform pg_advisory_xact_lock(7303004);",
  "insert into app.erasure_registry as registered (organization_id, operation_id, message_id, state, state_version, reason, occurred_at, sequence)",
  "case o.status when 'pending' then 'pending' when 'succeeded' then 'done' else 'denied' end",
  "case o.status when 'pending' then 1 else 2 end",
  "case when o.status in ('denied', 'failed') then o.status end",
  "coalesce(o.completed_at, o.created_at)",
  "from app.operation o where o.organization_id = new.organization_id and o.id = new.id",
  "on conflict (organization_id, operation_id) do update set state = excluded.state, state_version = excluded.state_version, reason = excluded.reason, occurred_at = excluded.occurred_at, sequence = excluded.sequence where registered.state_version < excluded.state_version;",
]
const STATE_FUNCTION_BODY = [
  "returns text",
  "language sql",
  "stable",
  "security definer",
  "set search_path = ''",
  "select state from app.erasure_registry",
  "where organization_id = p_organization_id and operation_id = p_operation_id",
]
const TRIGGER_WHEN = "for each row when (new.action = 'contact-message.erase')"
const TRIGGER_CALLS = "execute function app.register_erasure()"
const BACKFILL_INSERT = /^insert into app\.erasure_registry \(/
const BACKFILL = [
  "insert into app.erasure_registry (organization_id, operation_id, message_id, state, state_version, reason, occurred_at, sequence)",
  "nextval('app.erasure_registry_sequence')",
  "select distinct on (organization_id, operation_id) *",
  "case status when 'pending' then 'pending' when 'succeeded' then 'done' else 'denied' end as state",
  "case when status in ('denied', 'failed') then status end as reason",
  "coalesce(completed_at, created_at) as occurred_at",
  "case status when 'pending' then 3 else 0 end as precedence",
  "from app.operation where action = 'contact-message.erase'",
  "union all",
  "case type when 'contact.message-erased' then 'done' else 'pending' end",
  "from app.domain_event where type in ('contact.message-erased', 'contact.message-erasure-requested')",
  "order by organization_id, operation_id, precedence, occurred_at desc",
  "order by occurred_at, organization_id, operation_id",
]

const includesAll = (statement: string, parts: readonly string[]): boolean =>
  parts.every((part) => statement.includes(part))

// Follows the migrations in order and returns what is missing or altered at the end.
export const missingErasureObjects = (migrationsFolder: string): string[] => {
  let functionPresent = false
  let functionBodyValid = false
  let triggerPresent = false
  let triggerWhenValid = false
  let triggerCallsValid = false
  let backfillValid = false
  let stateFunctionPresent = false
  let stateFunctionBodyValid = false

  for (const { tag } of readJournal(migrationsFolder).entries) {
    const sql = readFileSync(join(migrationsFolder, `${tag}.sql`), "utf8")
    for (const block of sql.split("--> statement-breakpoint")) {
      const statement = block
        .replace(/--.*$/gm, "")
        .replaceAll('"', "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
      if (FUNCTION_CREATE.test(statement)) {
        functionPresent = true
        functionBodyValid = includesAll(statement, FUNCTION_BODY)
      } else if (STATE_FUNCTION_CREATE.test(statement)) {
        stateFunctionPresent = true
        stateFunctionBodyValid = includesAll(statement, STATE_FUNCTION_BODY)
      } else if (TRIGGER_CREATE.test(statement)) {
        triggerPresent = true
        triggerWhenValid = statement.includes(TRIGGER_WHEN)
        triggerCallsValid = statement.includes(TRIGGER_CALLS)
      } else if (BACKFILL_INSERT.test(statement)) {
        backfillValid = includesAll(statement, BACKFILL)
      }

      if (/(^|; )alter function app\.register_erasure\b[^;]*\bsecurity invoker\b/.test(statement)) {
        functionBodyValid = false
      }
      for (const stateAlter of statement.matchAll(
        /(^|; )alter function app\.erasure_registry_state\b([^;]*)/g
      )) {
        const action = (stateAlter[2] ?? "").replace(/;\s*$/, "").trim()
        const emptySearchPath = /\bset\s+search_path\s+(=|to)\s*''$/.test(action)
        if (
          /\bsecurity invoker\b/.test(action) ||
          /\breset\s+(all|search_path)\b/.test(action) ||
          (/\bset\s+search_path\b/.test(action) && !emptySearchPath)
        ) {
          stateFunctionBodyValid = false
        }
      }

      const removed: string[] = []
      if (/(^|; )drop function (if exists )?app\.register_erasure\b/.test(statement)) {
        removed.push("function", "trigger")
      }
      if (/(^|; )drop function (if exists )?app\.erasure_registry_state\b/.test(statement)) {
        stateFunctionPresent = false
        stateFunctionBodyValid = false
      }
      if (/(^|; )drop trigger (if exists )?register_erasure on app\.operation\b/.test(statement)) {
        removed.push("trigger")
      }
      if (/(^|; )drop table (if exists )?app\.operation\b/.test(statement)) {
        removed.push("trigger")
      }
      if (
        /(^|; )alter table (only )?app\.operation disable trigger (register_erasure|all|user)\b/.test(
          statement
        )
      ) {
        removed.push("trigger")
      }
      if (removed.includes("function")) {
        functionPresent = false
        functionBodyValid = false
      }
      if (removed.includes("trigger")) {
        triggerPresent = false
        triggerWhenValid = false
        triggerCallsValid = false
      }
    }
  }

  const missing: string[] = []
  if (!functionPresent) missing.push(ERASURE_FUNCTION)
  else if (!functionBodyValid) missing.push(ERASURE_FUNCTION_BODY)
  if (!triggerPresent) missing.push(ERASURE_TRIGGER)
  else {
    if (!triggerWhenValid) missing.push(ERASURE_TRIGGER_WHEN)
    if (!triggerCallsValid) missing.push(ERASURE_TRIGGER_CALLS)
  }
  if (!backfillValid) missing.push(ERASURE_BACKFILL)
  if (!stateFunctionPresent) missing.push(ERASURE_STATE_FUNCTION)
  else if (!stateFunctionBodyValid) missing.push(ERASURE_STATE_FUNCTION_BODY)
  return missing
}
