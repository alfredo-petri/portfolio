import { readMigrationFiles } from "drizzle-orm/migrator"
import type pg from "pg"
import type { PgBoss } from "pg-boss"

import { MIGRATIONS_FOLDER } from "./migrate.ts"
import { QUEUE_DEFINITIONS } from "./queues.ts"

export const READINESS_TIMEOUT_MS = 2_000

const EXPECTED_MIGRATIONS = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).map(
  (migration) => migration.hash
)

// The server cancels the readiness query at the deadline, so a blocked check does not linger.
const appliedMigrations = async (pool: pg.Pool, timeoutMs: number): Promise<string[]> => {
  const client = await pool.connect()
  let broken = false
  try {
    await client.query("begin")
    await client.query(`set local statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`)
    const applied = await client.query<{ hash: string }>(
      "select hash from drizzle.__drizzle_migrations order by id"
    )
    await client.query("commit")
    return applied.rows.map((row) => row.hash)
  } catch (error) {
    broken = true
    throw error
  } finally {
    client.release(broken)
  }
}

const checkReadiness = async (pool: pg.Pool, boss: PgBoss, timeoutMs: number): Promise<boolean> => {
  const hashes = await appliedMigrations(pool, timeoutMs)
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
    return await Promise.race([checkReadiness(pool, boss, timeoutMs).catch(() => false), deadline])
  } finally {
    clearTimeout(timer)
  }
}
