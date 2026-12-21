import { readFileSync } from "node:fs"
import { join } from "node:path"

import { generateDrizzleJson, generateMigration, type DrizzleSnapshotJSON } from "drizzle-kit/api"

type Journal = { entries: { idx: number; tag: string }[] }

const latestSnapshot = (migrationsFolder: string): DrizzleSnapshotJSON => {
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8")
  ) as Journal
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
