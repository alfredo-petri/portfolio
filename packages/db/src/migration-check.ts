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
