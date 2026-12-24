import pg from "pg"

import { toUtcTimestamp } from "./clock.ts"
import {
  createLocalBackup,
  type CreateLocalBackupOptions,
  type LocalBackupResult,
} from "./local-backup.ts"
import { detectEmptyDatabase } from "./snapshot.ts"

export type EmptyDatabaseCheck = {
  kind: "empty-database"
  checkedAt: string
}

export type PreMigrationGateOptions = CreateLocalBackupOptions & {
  migrate: () => Promise<void>
  recordEmptyDatabase?: (evidence: EmptyDatabaseCheck) => void | Promise<void>
}

export type PreMigrationGateResult = {
  emptyCheck: EmptyDatabaseCheck | null
  backup: LocalBackupResult | null
}

const isEmptyDatabase = async (
  connectionString: string,
  connectTimeoutMs?: number
): Promise<boolean> => {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: connectTimeoutMs ?? 5_000,
  })
  client.on("error", () => undefined)
  await client.connect()
  try {
    return await detectEmptyDatabase(client)
  } finally {
    await client.end().catch(() => undefined)
  }
}

// The gate before db:migrate (Spec 004, 6.1/6.2, T12): only a database proven empty skips the
// local pre-migration backup. A failed backup or post-snapshot erasure export stops before
// migrate, and a failed migrate rejects so the deploy never swaps traffic.
export const runPreMigrationGate = async (
  options: PreMigrationGateOptions
): Promise<PreMigrationGateResult> => {
  if (options.kind !== "pre-migration") {
    throw new Error("the pre-migration gate only accepts pre-migration backups")
  }
  if (
    !options.erasureDestination ||
    typeof options.erasureDestination.write !== "function" ||
    typeof options.erasureDestination.read !== "function"
  ) {
    throw new Error("a durable erasure destination is required")
  }
  if (await isEmptyDatabase(options.connectionString, options.connectTimeoutMs)) {
    const emptyCheck: EmptyDatabaseCheck = {
      kind: "empty-database",
      checkedAt: toUtcTimestamp(await options.clock.now()),
    }
    if (options.recordEmptyDatabase) await options.recordEmptyDatabase(emptyCheck)
    await options.migrate()
    return { emptyCheck, backup: null }
  }
  if (
    !options.remoteErasureDestination ||
    typeof options.remoteErasureDestination.write !== "function" ||
    typeof options.remoteErasureDestination.read !== "function"
  ) {
    throw new Error("an R2 erasure destination is required")
  }
  const { migrate, recordEmptyDatabase: _recordEmptyDatabase, ...backupOptions } = options
  const backup = await createLocalBackup(backupOptions)
  await migrate()
  return { emptyCheck: null, backup }
}
