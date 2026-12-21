import { readMigrationFiles } from "drizzle-orm/migrator"
import type pg from "pg"
import type { PgBoss } from "pg-boss"

import { MIGRATIONS_FOLDER } from "./migrate.ts"
import { QUEUE_DEFINITIONS } from "./queues.ts"

export const READINESS_TIMEOUT_MS = 2_000

const EXPECTED_MIGRATIONS = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).map(
  (migration) => migration.hash
)

const checkReadiness = async (pool: pg.Pool, boss: PgBoss): Promise<boolean> => {
  const applied = await pool.query<{ hash: string }>(
    "select hash from drizzle.__drizzle_migrations order by id"
  )
  const hashes = applied.rows.map((row) => row.hash)
  if (EXPECTED_MIGRATIONS.some((hash) => !hashes.includes(hash))) return false

  const queues = await boss.getQueues(QUEUE_DEFINITIONS.map((queue) => queue.name))
  return queues.length === QUEUE_DEFINITIONS.length
}

// Ready means: the database answers within the deadline, every bundled migration is applied
// and every queue exists.
export const isDatabaseReady = async (
  pool: pg.Pool,
  boss: PgBoss,
  { timeoutMs = READINESS_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
  })
  try {
    return await Promise.race([checkReadiness(pool, boss).catch(() => false), deadline])
  } finally {
    clearTimeout(timer)
  }
}
