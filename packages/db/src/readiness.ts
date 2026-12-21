import { readMigrationFiles } from "drizzle-orm/migrator"
import type pg from "pg"

import { MIGRATIONS_FOLDER } from "./migrate.ts"
import { PGBOSS_SCHEMA, QUEUE_DEFINITIONS } from "./queues.ts"

export const READINESS_TIMEOUT_MS = 2_000

const EXPECTED_MIGRATIONS = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).map(
  (migration) => migration.hash
)
const EXPECTED_QUEUES = QUEUE_DEFINITIONS.map((queue) => queue.name)

const checkReadiness = async (pool: pg.Pool, timeoutMs: number): Promise<boolean> => {
  const client = await pool.connect()
  let broken = false
  try {
    await client.query("begin")
    // The server cancels both checks at the deadline, so blocked probes leave no query behind.
    await client.query(`set local statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`)
    const applied = await client.query<{ hash: string }>(
      "select hash from drizzle.__drizzle_migrations order by id"
    )
    const hashes = applied.rows.map((row) => row.hash)
    const migrated = EXPECTED_MIGRATIONS.every((hash) => hashes.includes(hash))
    const queues = await client.query<{ name: string }>(
      `select name from "${PGBOSS_SCHEMA}".queue where name = any($1::text[])`,
      [EXPECTED_QUEUES]
    )
    await client.query("commit")
    return migrated && queues.rows.length === EXPECTED_QUEUES.length
  } catch (error) {
    broken = true
    await client.query("rollback").catch(() => undefined)
    throw error
  } finally {
    client.release(broken)
  }
}

// Ready means: the database answers within the deadline, every bundled migration is applied
// and every queue exists. Both checks share one transaction bounded by statement_timeout.
export const isDatabaseReady = async (
  pool: pg.Pool,
  { timeoutMs = READINESS_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
  })
  try {
    return await Promise.race([checkReadiness(pool, timeoutMs).catch(() => false), deadline])
  } finally {
    clearTimeout(timer)
  }
}
