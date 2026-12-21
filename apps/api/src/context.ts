import pg from "pg"
import { PgBoss } from "pg-boss"

import { PGBOSS_SCHEMA, createDatabase, type Database, type UnitOfWorkOptions } from "@portfolio/db"
import type { Clock } from "@portfolio/shared-kernel"

import { createAuth, type Auth, type AuthConfig } from "./auth/auth.ts"
import type { RateLimit } from "./config.ts"

export type ApiConfig = {
  databaseUrl: string
  organizationId: string
  operationHashSecret: string
  serviceVersion: string
  contactRateLimit: RateLimit
  webOrigins: string[]
  auth: AuthConfig
}

export type ApiContext = {
  config: ApiConfig
  pool: pg.Pool
  db: Database
  boss: PgBoss
  auth: Auth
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
  const db = createDatabase({ client: pool })
  return {
    config,
    pool,
    db,
    boss,
    auth: createAuth(db, config.auth),
    clock: options.clock ?? systemClock,
    unitOfWork: options.unitOfWork ?? {},
    close: async () => {
      await boss.stop({ graceful: false })
      if (!pool.ended) await pool.end()
    },
  }
}
