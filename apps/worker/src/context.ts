import pg from "pg"
import { PgBoss } from "pg-boss"

import type { ContactNotifier } from "@portfolio/contact"
import {
  PGBOSS_SCHEMA,
  closePool,
  createDatabase,
  listenPoolErrors,
  safeErrorCode,
  type Database,
  type Transaction,
} from "@portfolio/db"
import { telemetryEnvironment } from "@portfolio/runtime-config"
import type { Clock } from "@portfolio/shared-kernel"
import {
  createTelemetry,
  logBackgroundError,
  type Telemetry,
  type TelemetryConfig,
} from "@portfolio/telemetry"

import type { WorkerConfig as Config } from "./config.ts"

export type WorkerConfig = Config

export type WorkerOptions = {
  clock?: Clock
  notifier?: ContactNotifier
  // Test seam: runs inside the notification transaction after the record and job completion.
  afterNotificationRecord?: (tx: Transaction) => Promise<void>
  telemetry?: Partial<TelemetryConfig>
}

export type WorkerContext = {
  config: WorkerConfig
  pool: pg.Pool
  db: Database
  boss: PgBoss
  clock: Clock
  notifier: ContactNotifier
  telemetry: Telemetry
  stopQueueMetrics: (() => void) | null
  afterNotificationRecord: (tx: Transaction) => Promise<void>
  close: () => Promise<boolean>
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
  const telemetry = createTelemetry({
    serviceName: "portfolio-worker",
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
  let bossStopped = false
  let finished = false
  const context: WorkerContext = {
    config,
    pool,
    db: createDatabase({ client: pool }),
    boss,
    clock: options.clock ?? systemClock,
    notifier: options.notifier ?? recordingNotifier,
    telemetry,
    stopQueueMetrics: null,
    afterNotificationRecord: options.afterNotificationRecord ?? (async () => undefined),
    close: async () => {
      if (finished) return true
      context.stopQueueMetrics?.()
      if (!bossStopped) {
        await boss.stop({ graceful: true, timeout: 10_000 })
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
  return context
}
