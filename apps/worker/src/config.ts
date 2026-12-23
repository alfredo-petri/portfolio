import { z } from "zod"

import {
  checkDatabaseService,
  databaseServiceShape,
  integerBetween,
  manifestVersionReader,
  parseEnvironment,
  reportTo,
  resolveServiceVersion,
  runtimeEnvOf,
  type DeploymentEnvironment,
  type EnvironmentShape,
  type RuntimeEnv,
} from "@portfolio/runtime-config"

export type WorkerConfig = {
  databaseUrl: string
  serviceVersion: string
  serviceCommitSha?: string
  runtimeEnv: RuntimeEnv
  deploymentEnvironment: DeploymentEnvironment
  background: boolean
  concurrency: number
  healthPort: number
  healthHost: string
  shutdownTimeoutMs: number
  otelEndpoint?: string
  traceSampleRatio: number
}

const workerShape = {
  ...databaseServiceShape,
  WORKER_BACKGROUND: z.enum(["true", "false"]).default("true"),
  WORKER_CONCURRENCY: integerBetween(1, 4).default(2),
  WORKER_HEALTH_PORT: integerBetween(1, 65535).default(9464),
  WORKER_HEALTH_HOST: z.enum(["127.0.0.1", "::1"]).default("127.0.0.1"),
  SHUTDOWN_TIMEOUT_MS: integerBetween(12_500, 13_000).default(13_000),
} satisfies EnvironmentShape

const workerEnvSchema = z.strictObject(workerShape).superRefine((env, context) => {
  const report = reportTo(context)
  checkDatabaseService(env, report)
  if (runtimeEnvOf(env) === "production" && env.WORKER_BACKGROUND !== "true") {
    report("WORKER_BACKGROUND", "must be true in production")
  }
})

const defaults = {
  readManifestVersion: manifestVersionReader(new URL("../../../package.json", import.meta.url)),
}

// Validates the environment on startup; error messages name variables and never echo values.
export const loadWorkerConfig = (
  env: NodeJS.ProcessEnv = process.env,
  { readManifestVersion } = defaults
): WorkerConfig => {
  const parsed = parseEnvironment(env, workerShape, workerEnvSchema)
  return {
    databaseUrl: parsed.DATABASE_URL,
    serviceVersion: resolveServiceVersion(parsed.SERVICE_VERSION, readManifestVersion),
    ...(parsed.SERVICE_COMMIT_SHA ? { serviceCommitSha: parsed.SERVICE_COMMIT_SHA } : {}),
    runtimeEnv: runtimeEnvOf(parsed),
    deploymentEnvironment: parsed.DEPLOYMENT_ENVIRONMENT,
    background: parsed.WORKER_BACKGROUND === "true",
    concurrency: parsed.WORKER_CONCURRENCY,
    healthPort: parsed.WORKER_HEALTH_PORT,
    healthHost: parsed.WORKER_HEALTH_HOST,
    shutdownTimeoutMs: parsed.SHUTDOWN_TIMEOUT_MS,
    ...(parsed.OTEL_EXPORTER_OTLP_ENDPOINT
      ? { otelEndpoint: parsed.OTEL_EXPORTER_OTLP_ENDPOINT }
      : {}),
    traceSampleRatio: parsed.TRACE_SAMPLE_RATIO,
  }
}
