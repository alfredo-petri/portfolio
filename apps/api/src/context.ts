import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres"
import pg from "pg"
import { PgBoss } from "pg-boss"

import { PGBOSS_SCHEMA } from "@portfolio/db"

export type ApiConfig = {
  databaseUrl: string
  organizationId: string
  operationHashSecret: string
  serviceVersion: string
}

export type ApiContext = {
  config: ApiConfig
  pool: pg.Pool
  db: NodePgDatabase
  boss: PgBoss
  close: () => Promise<void>
}

export const createApiContext = async (config: ApiConfig): Promise<ApiContext> => {
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 })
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
    close: async () => {
      await boss.stop({ graceful: false })
      await pool.end()
    },
  }
}
