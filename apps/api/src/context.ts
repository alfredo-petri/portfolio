import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres"
import pg from "pg"
import { PgBoss } from "pg-boss"

import { PGBOSS_SCHEMA, type UnitOfWorkOptions } from "@portfolio/db"
import type { Clock } from "@portfolio/shared-kernel"

import type { RateLimit } from "./config.ts"

export type ApiConfig = {
  databaseUrl: string
  organizationId: string
  operationHashSecret: string
  serviceVersion: string
  contactRateLimit: RateLimit
}

export type ApiContext = {
  config: ApiConfig
  pool: pg.Pool
  db: NodePgDatabase
  boss: PgBoss
  clock: Clock
  unitOfWork: UnitOfWorkOptions
  close: () => Promise<void>
}

export const systemClock: Clock = { now: () => new Date() }

export type ApiContextOptions = {
  clock?: Clock
  unitOfWork?: UnitOfWorkOptions
}

export const createApiContext = async (
  config: ApiConfig,
  options: ApiContextOptions = {}
): Promise<ApiContext> => {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: 10,
    connectionTimeoutMillis: 2_000,
  })
  const boss = new PgBoss({
    connectionString: config.databaseUrl,
    schema: PGBOSS_SCHEMA,
    migrate: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
    max: 4,
  })
  boss.on("error", () => undefined)
  await boss.start()
  return {
    config,
    pool,
    db: drizzle({ client: pool }),
    boss,
    clock: options.clock ?? systemClock,
    unitOfWork: options.unitOfWork ?? {},
    close: async () => {
      await boss.stop({ graceful: false })
      if (!pool.ended) await pool.end()
    },
  }
}
