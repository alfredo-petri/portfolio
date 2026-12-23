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

// Drizzle does not know about functions and triggers either. Without these two, erasures would no
// longer be registered (Spec 004, 8.1).
const ERASURE_FUNCTION = "function app.register_erasure"
const ERASURE_TRIGGER = "trigger register_erasure on app.operation"

const ERASURE_CHANGES: readonly { pattern: RegExp; adds?: string; removes?: string[] }[] = [
  {
    pattern: /(^|; )create (or replace )?function app\.register_erasure\b/,
    adds: ERASURE_FUNCTION,
  },
  {
    pattern:
      /(^|; )create constraint trigger register_erasure after insert or update of status on app\.operation deferrable initially deferred /,
    adds: ERASURE_TRIGGER,
  },
  {
    pattern: /(^|; )drop function (if exists )?app\.register_erasure\b/,
    removes: [ERASURE_FUNCTION, ERASURE_TRIGGER],
  },
  {
    pattern: /(^|; )drop trigger (if exists )?register_erasure on app\.operation\b/,
    removes: [ERASURE_TRIGGER],
  },
  { pattern: /(^|; )drop table (if exists )?app\.operation\b/, removes: [ERASURE_TRIGGER] },
  {
    pattern:
      /(^|; )alter table (only )?app\.operation disable trigger (register_erasure|all|user)\b/,
    removes: [ERASURE_TRIGGER],
  },
]

// Follows the migrations in order and returns what is missing at the end.
export const missingErasureObjects = (migrationsFolder: string): string[] => {
  const present = new Set<string>()
  for (const { tag } of readJournal(migrationsFolder).entries) {
    const sql = readFileSync(join(migrationsFolder, `${tag}.sql`), "utf8")
    for (const block of sql.split("--> statement-breakpoint")) {
      const statement = block
        .replace(/--.*$/gm, "")
        .replaceAll('"', "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
      for (const { pattern, adds, removes = [] } of ERASURE_CHANGES) {
        if (!pattern.test(statement)) continue
        if (adds) present.add(adds)
        for (const name of removes) present.delete(name)
      }
    }
  }
  return [ERASURE_FUNCTION, ERASURE_TRIGGER].filter((name) => !present.has(name))
}
