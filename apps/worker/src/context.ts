import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres"
import pg from "pg"
import { PgBoss } from "pg-boss"

import type { ContactNotifier } from "@portfolio/contact"
import { PGBOSS_SCHEMA, type Transaction } from "@portfolio/db"
import type { Clock } from "@portfolio/shared-kernel"

export type WorkerConfig = {
  databaseUrl: string
  serviceVersion: string
  // Maintenance and cron run only in the long-lived process; tests drive jobs by hand.
  background: boolean
}

export type WorkerOptions = {
  clock?: Clock
  notifier?: ContactNotifier
  // Test seam: runs inside the notification transaction after the record and job completion.
  afterNotificationRecord?: (tx: Transaction) => Promise<void>
}

export type WorkerContext = {
  config: WorkerConfig
  pool: pg.Pool
  db: NodePgDatabase
  boss: PgBoss
  clock: Clock
  notifier: ContactNotifier
  afterNotificationRecord: (tx: Transaction) => Promise<void>
  close: () => Promise<void>
}

const systemClock: Clock = { now: () => new Date() }

// No external provider is approved: the notification is the persisted record itself.
export const recordingNotifier: ContactNotifier = { notify: async () => undefined }

export const createWorkerContext = async (
  config: WorkerConfig,
  options: WorkerOptions = {}
): Promise<WorkerContext> => {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: 10,
    connectionTimeoutMillis: 2_000,
  })
  const boss = new PgBoss({
    connectionString: config.databaseUrl,
    schema: PGBOSS_SCHEMA,
    migrate: false,
    supervise: config.background,
    schedule: config.background,
    registerInstance: config.background,
    max: 6,
  })
  boss.on("error", () => undefined)
  await boss.start()
  return {
    config,
    pool,
    db: drizzle({ client: pool }),
    boss,
    clock: options.clock ?? systemClock,
    notifier: options.notifier ?? recordingNotifier,
    afterNotificationRecord: options.afterNotificationRecord ?? (async () => undefined),
    close: async () => {
      await boss.stop({ graceful: true, timeout: 10_000 })
      if (!pool.ended) await pool.end()
    },
  }
}
