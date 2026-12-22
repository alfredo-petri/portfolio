import { readFileSync } from "node:fs"

import { z } from "zod"

const manifestVersion = (
  JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as {
    version: string
  }
).version

export type WorkerConfig = {
  databaseUrl: string
  serviceVersion: string
  deploymentEnvironment: string
  background: boolean
  healthPort: number
  healthHost: string
  otelEndpoint?: string
}

const postgresUrl = z
  .string()
  .refine((value) => /^postgres(ql)?:\/\//.test(value), "must be a PostgreSQL URL")
const optionalUrl = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.url("must be a URL").optional()
)

const workerEnvSchema = z.object({
  DATABASE_URL: postgresUrl,
  SERVICE_VERSION: z.string().min(1).optional(),
  DEPLOYMENT_ENVIRONMENT: z.string().min(1).default("development"),
  WORKER_BACKGROUND: z.enum(["true", "false"]).default("true"),
  WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(9464),
  WORKER_HEALTH_HOST: z.string().min(1).default("127.0.0.1"),
  OTEL_EXPORTER_OTLP_ENDPOINT: optionalUrl,
})

// Validates the environment on startup; error messages name variables and never echo values.
export const loadWorkerConfig = (env: NodeJS.ProcessEnv = process.env): WorkerConfig => {
  const result = workerEnvSchema.safeParse(env)
  if (!result.success) {
    throw new Error(
      `Invalid configuration: ${result.error.issues
        .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
        .join("; ")}`
    )
  }
  const parsed = result.data
  return {
    databaseUrl: parsed.DATABASE_URL,
    serviceVersion: parsed.SERVICE_VERSION ?? manifestVersion,
    deploymentEnvironment: parsed.DEPLOYMENT_ENVIRONMENT,
    background: parsed.WORKER_BACKGROUND === "true",
    healthPort: parsed.WORKER_HEALTH_PORT,
    healthHost: parsed.WORKER_HEALTH_HOST,
    ...(parsed.OTEL_EXPORTER_OTLP_ENDPOINT
      ? { otelEndpoint: parsed.OTEL_EXPORTER_OTLP_ENDPOINT }
      : {}),
  }
}
