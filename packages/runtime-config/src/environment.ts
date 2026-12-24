import { z } from "zod"

import {
  commitSha,
  hasPostgresCredentials,
  isExactOrigin,
  isLoopbackHttpOrigin,
  isReleaseVersion,
  optionalOtlpEndpoint,
  postgresUrl,
  ratioBetween,
} from "./values.ts"

export const RUNTIME_ENVS = ["production", "preview", "isolated", "development"] as const
export type RuntimeEnv = (typeof RUNTIME_ENVS)[number]

export const DEPLOYMENT_ENVIRONMENTS = [
  "production",
  "staging",
  "preview",
  "isolated",
  "development",
  "test",
] as const
export type DeploymentEnvironment = (typeof DEPLOYMENT_ENVIRONMENTS)[number]

export const NODE_ENVS = ["production", "development", "test"] as const

// Every variable of the application namespace (Spec 004, 6.1). A service declares the ones it
// reads; the others are known and ignored.
const APPLICATION_KEYS = [
  "API_REPLICAS",
  "API_SOCKET_PATH",
  "BETTER_AUTH_SECRET",
  "BETTER_AUTH_URL",
  "CONTACT_RATE_LIMIT_SECRET",
  "DATABASE_URL",
  "DEPLOYMENT_ENVIRONMENT",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "HOST",
  "NODE_ENV",
  "OPERATION_HASH_SECRET",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "PORT",
  "PORTFOLIO_ORGANIZATION_ID",
  "PORTFOLIO_RUNTIME_ENV",
  "PUBLIC_ORIGIN",
  "RUM_GATEWAY_SOCKET_PATH",
  "RUM_SAMPLE_RATIO",
  "RUM_VERSION_ALLOWLIST",
  "SERVICE_COMMIT_SHA",
  "SERVICE_VERSION",
  "SHUTDOWN_TIMEOUT_MS",
  "TEST_DATABASE_URL",
  "TRACE_SAMPLE_RATIO",
  "WEB_ORIGINS",
  "WEB_SOCKET_PATH",
  "WORKER_BACKGROUND",
  "WORKER_CONCURRENCY",
  "WORKER_HEALTH_HOST",
  "WORKER_HEALTH_PORT",
] as const
export type ApplicationKey = (typeof APPLICATION_KEYS)[number]

const TOOL_KEYS = [
  "PORTFOLIO_BACKUP_POSTGRES_IMAGE",
  "PORTFOLIO_DOCKER_CONTEXT",
  "PORTFOLIO_TEST_PG_CONTAINER",
] as const

const KNOWN_KEYS = new Set<string>([...APPLICATION_KEYS, ...TOOL_KEYS])

export type EnvironmentShape = Partial<Record<ApplicationKey, z.ZodType>>

export type ParseOptions = {
  // Variables that a dependency reads by itself, bypassing the validated configuration.
  refusedInProduction?: (name: string) => boolean
}

// Validates only the variables a service declares, plus the PORTFOLIO_ namespace. Error messages
// name variables and never echo values.
export const parseEnvironment = <Output>(
  env: NodeJS.ProcessEnv,
  shape: EnvironmentShape,
  schema: z.ZodType<Output>,
  { refusedInProduction = () => false }: ParseOptions = {}
): Output => {
  const unknown = Object.keys(env).filter(
    (name) => name.startsWith("PORTFOLIO_") && !KNOWN_KEYS.has(name)
  )
  const refused =
    env.PORTFOLIO_RUNTIME_ENV === "production" ? Object.keys(env).filter(refusedInProduction) : []
  const selected = Object.fromEntries(
    Object.keys(shape)
      .filter((name) => env[name] !== undefined)
      .map((name) => [name, env[name]])
  )
  const result = schema.safeParse(selected)
  const problems = [
    ...unknown.map((name) => `${name}: is not a known variable`),
    ...refused.map((name) => `${name}: must not be set in production`),
    ...(result.error?.issues ?? []).map(
      (issue) => `${issue.path.join(".") || "env"}: ${issue.message}`
    ),
  ]
  if (!result.success || problems.length > 0) {
    throw new Error(`Invalid configuration: ${problems.join("; ")}`)
  }
  return result.data
}

export const runtimeShape = {
  NODE_ENV: z.enum(NODE_ENVS).optional(),
  PORTFOLIO_RUNTIME_ENV: z.enum(RUNTIME_ENVS).optional(),
  DEPLOYMENT_ENVIRONMENT: z.enum(DEPLOYMENT_ENVIRONMENTS).default("development"),
  SERVICE_VERSION: z.string().min(1).optional(),
  SERVICE_COMMIT_SHA: commitSha.optional(),
  TEST_DATABASE_URL: z.string().optional(),
} satisfies EnvironmentShape

export const databaseServiceShape = {
  ...runtimeShape,
  DATABASE_URL: postgresUrl,
  OTEL_EXPORTER_OTLP_ENDPOINT: optionalOtlpEndpoint,
  TRACE_SAMPLE_RATIO: ratioBetween(0.01, 1).default(1),
} satisfies EnvironmentShape

type RuntimeValues = z.output<z.ZodObject<typeof runtimeShape>>
type DatabaseServiceValues = z.output<z.ZodObject<typeof databaseServiceShape>>

export type Report = (name: ApplicationKey, message: string) => void

export const reportTo =
  (context: z.RefinementCtx): Report =>
  (name, message) =>
    context.addIssue({ code: "custom", path: [name], message })

export const runtimeEnvOf = (env: Pick<RuntimeValues, "PORTFOLIO_RUNTIME_ENV">): RuntimeEnv =>
  env.PORTFOLIO_RUNTIME_ENV ?? "development"

// PORTFOLIO_RUNTIME_ENV alone turns the production gates on (Spec 004, 6.1).
export const checkRuntime = (env: RuntimeValues, report: Report): void => {
  if (
    env.PORTFOLIO_RUNTIME_ENV === undefined &&
    (env.NODE_ENV === "production" || env.DEPLOYMENT_ENVIRONMENT === "production")
  ) {
    report(
      "PORTFOLIO_RUNTIME_ENV",
      "is required when NODE_ENV or DEPLOYMENT_ENVIRONMENT is production"
    )
  }
  if (runtimeEnvOf(env) !== "production") return
  if (env.NODE_ENV === "test") report("NODE_ENV", "must not be test in production")
  if (env.DEPLOYMENT_ENVIRONMENT !== "production") {
    report("DEPLOYMENT_ENVIRONMENT", "must be production in production")
  }
  if (!env.SERVICE_VERSION || !isReleaseVersion(env.SERVICE_VERSION)) {
    report("SERVICE_VERSION", "must be a release version without suffix in production")
  }
  if (!env.SERVICE_COMMIT_SHA) report("SERVICE_COMMIT_SHA", "is required in production")
  if (env.TEST_DATABASE_URL !== undefined) {
    report("TEST_DATABASE_URL", "must not be set in production")
  }
}

export const checkDatabaseService = (env: DatabaseServiceValues, report: Report): void => {
  checkRuntime(env, report)
  if (runtimeEnvOf(env) !== "production") return
  if (!hasPostgresCredentials(env.DATABASE_URL)) {
    report("DATABASE_URL", "must include a user and a password in production")
  }
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    report("OTEL_EXPORTER_OTLP_ENDPOINT", "is required in production")
  }
}

// Plain HTTP is only for a developer's own machine. Refinements also run on values that already
// failed the exact-origin check; those keep their own message.
export const checkOriginProtocol = (
  runtimeEnv: RuntimeEnv,
  name: ApplicationKey,
  origins: readonly string[],
  report: Report
): void => {
  const allowed = origins.every(
    (origin) =>
      !isExactOrigin(origin) ||
      origin.startsWith("https://") ||
      (runtimeEnv === "development" && isLoopbackHttpOrigin(origin))
  )
  if (!allowed) report(name, "must use HTTPS, except for loopback origins in development")
}

// Single rule for the `deployment.environment` resource attribute (Spec 004, 10.1).
export const telemetryEnvironment = (config: {
  runtimeEnv: RuntimeEnv
  deploymentEnvironment: DeploymentEnvironment
}): string =>
  config.runtimeEnv === "preview" || config.runtimeEnv === "isolated"
    ? config.runtimeEnv
    : config.deploymentEnvironment
