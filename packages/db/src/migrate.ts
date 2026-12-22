import { fileURLToPath } from "node:url"

import { drizzle } from "drizzle-orm/node-postgres"
import { migrate } from "drizzle-orm/node-postgres/migrator"
import pg from "pg"
import { PgBoss } from "pg-boss"

import { PGBOSS_SCHEMA, QUEUE_DEFINITIONS, SCHEDULES } from "./queues.ts"

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../migrations", import.meta.url))

const MIGRATION_LOCK_ID = 7_303_003

const installQueues = async (connectionString: string): Promise<void> => {
  const boss = new PgBoss({
    connectionString,
    schema: PGBOSS_SCHEMA,
    migrate: true,
    supervise: false,
    schedule: false,
    registerInstance: false,
    max: 2,
  })
  boss.on("error", () => undefined)
  await boss.start()
  try {
    for (const { name, ...options } of QUEUE_DEFINITIONS) {
      const existing = await boss.getQueue(name)
      if (existing) {
        // policy and partition cannot change after creation.
        const { retryLimit, retryDelay, retryBackoff, deadLetter } = options
        await boss.updateQueue(name, { retryLimit, retryDelay, retryBackoff, deadLetter })
      } else {
        await boss.createQueue(name, options)
      }
    }
    for (const { name, cron } of SCHEDULES) {
      await boss.schedule(name, cron, {}, { tz: "UTC" })
    }
  } finally {
    await boss.stop({ graceful: false })
  }
}

export const runMigrations = async (connectionString: string): Promise<void> => {
  const client = new pg.Client({ connectionString })
  // A lost connection emits "error" on the dedicated client; pending or next queries still reject.
  client.on("error", () => undefined)
  await client.connect()
  try {
    await client.query("select pg_advisory_lock($1)", [MIGRATION_LOCK_ID])
    try {
      await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER })
      await installQueues(connectionString)
    } finally {
      await client.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK_ID])
    }
  } finally {
    await client.end()
  }
}
