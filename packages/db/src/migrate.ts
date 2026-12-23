import { fileURLToPath } from "node:url"

import { drizzle } from "drizzle-orm/node-postgres"
import { migrate } from "drizzle-orm/node-postgres/migrator"
import pg from "pg"
import { PgBoss } from "pg-boss"

import { PGBOSS_SCHEMA, QUEUE_DEFINITIONS, SCHEDULES } from "./queues.ts"

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../migrations", import.meta.url))

const MIGRATION_LOCK_ID = 7_303_003
export const MIGRATION_CONNECT_TIMEOUT_MS = 2_000
export const MIGRATION_CLOSE_TIMEOUT_MS = 2_000

const installQueues = async (connectionString: string): Promise<void> => {
  const boss = new PgBoss({
    connectionString,
    schema: PGBOSS_SCHEMA,
    migrate: true,
    supervise: false,
    schedule: false,
    registerInstance: false,
    max: 2,
    connectionTimeoutMillis: MIGRATION_CONNECT_TIMEOUT_MS,
  })
  boss.on("error", () => undefined)
  await boss.start()
  try {
    for (const { name, ...options } of QUEUE_DEFINITIONS) {
      const existing = await boss.getQueue(name)
      if (existing) {
        // policy and partition cannot change after creation.
        const { retryLimit, retryDelay, retryBackoff, deadLetter, retentionSeconds } = options
        await boss.updateQueue(name, {
          retryLimit,
          retryDelay,
          retryBackoff,
          deadLetter,
          ...(retentionSeconds ? { retentionSeconds } : {}),
        })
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

const closeClientWithin = async (client: pg.Client, timeoutMs: number): Promise<void> => {
  let timer: NodeJS.Timeout | undefined
  const ended = client.end()
  try {
    const result = await Promise.race([
      ended.then(() => "ended" as const),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs)
      }),
    ])
    if (result === "timeout") {
      client.connection.stream.destroy()
      await ended.catch(() => undefined)
    }
  } finally {
    clearTimeout(timer)
  }
}

export const runMigrations = async (connectionString: string): Promise<void> => {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: MIGRATION_CONNECT_TIMEOUT_MS,
  })
  // A lost connection emits "error" on the dedicated client; pending or next queries still reject.
  client.on("error", () => undefined)
  try {
    await client.connect()
    await client.query("select pg_advisory_lock($1)", [MIGRATION_LOCK_ID])
    try {
      await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER })
      await installQueues(connectionString)
    } finally {
      await client.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK_ID])
    }
  } finally {
    await closeClientWithin(client, MIGRATION_CLOSE_TIMEOUT_MS)
  }
}
