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
  safeErrorCode,
  type Database,
  type UnitOfWorkOptions,
} from "@portfolio/db"
import { telemetryEnvironment } from "@portfolio/runtime-config"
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
  close: () => Promise<boolean>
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
    environment: telemetryEnvironment(config),
    ...(config.otelEndpoint ? { otlpEndpoint: config.otelEndpoint } : {}),
    ...options.telemetry,
  })
  boss.on("error", (error) => {
    logBackgroundError(telemetry, "pgboss.error", error, "pg-boss error", safeErrorCode(error))
  })
  const stopPoolErrors = listenPoolErrors(pool, (error) => {
    logBackgroundError(
      telemetry,
      "pgpool.error",
      error,
      "database pool error",
      safeErrorCode(error)
    )
  })
  await boss.start()
  const db = createDatabase({ client: pool })
  let bossStopped = false
  let finished = false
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
      if (finished) return true
      if (!bossStopped) {
        await boss.stop({ graceful: false })
        bossStopped = true
      }
      const drained = await closePool(pool)
      if (!drained) return false
      stopPoolErrors()
      await telemetry.shutdown()
      finished = true
      return true
    },
  }
}
