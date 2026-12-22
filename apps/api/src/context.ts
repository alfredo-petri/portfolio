import pg from "pg"
import { PgBoss } from "pg-boss"

import {
  createTelemetry,
  logBackgroundError,
  type Telemetry,
  type TelemetryConfig,
} from "@portfolio/telemetry"
import {
  PGBOSS_SCHEMA,
  closePool,
  createDatabase,
  listenPoolErrors,
  type Database,
  type UnitOfWorkOptions,
} from "@portfolio/db"
import type { Clock } from "@portfolio/shared-kernel"

import { createAuth, type Auth } from "./auth/auth.ts"
import { createAuthLogger } from "./auth/logger.ts"
import type { ApiConfig } from "./config.ts"

export type ApiContext = {
  config: ApiConfig
  pool: pg.Pool
  db: Database
  boss: PgBoss
  auth: Auth
  clock: Clock
  telemetry: Telemetry
  unitOfWork: UnitOfWorkOptions
  close: () => Promise<void>
}

export const systemClock: Clock = { now: () => new Date() }

export type ApiContextOptions = {
  clock?: Clock
  unitOfWork?: UnitOfWorkOptions
  telemetry?: Partial<TelemetryConfig>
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
  const telemetry = createTelemetry({
    serviceName: "portfolio-api",
    serviceVersion: config.serviceVersion,
    environment: config.deploymentEnvironment,
    ...(config.otelEndpoint ? { otlpEndpoint: config.otelEndpoint } : {}),
    ...options.telemetry,
  })
  boss.on("error", (error) => {
    logBackgroundError(telemetry, "pgboss.error", error, "pg-boss error")
  })
  const stopPoolErrors = listenPoolErrors(pool, (error) => {
    logBackgroundError(telemetry, "pgpool.error", error, "database pool error")
  })
  await boss.start()
  const db = createDatabase({ client: pool })
  return {
    config,
    pool,
    db,
    boss,
    auth: createAuth(db, config.auth, { logger: createAuthLogger(telemetry) }),
    clock: options.clock ?? systemClock,
    telemetry,
    unitOfWork: options.unitOfWork ?? {},
    close: async () => {
      await boss.stop({ graceful: false })
      const drained = await closePool(pool)
      if (drained) stopPoolErrors()
      await telemetry.shutdown()
    },
  }
}
