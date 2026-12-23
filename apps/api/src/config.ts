import { z } from "zod"

import {
  CANONICAL_ORIGIN,
  checkDatabaseService,
  checkOriginProtocol,
  databaseServiceShape,
  exactOrigin,
  integerBetween,
  manifestVersionReader,
  originList,
  parseEnvironment,
  reportTo,
  resolveServiceVersion,
  runtimeEnvOf,
  secret,
  socketPath,
  type DeploymentEnvironment,
  type EnvironmentShape,
  type RuntimeEnv,
} from "@portfolio/runtime-config"
import { canonicalUuid, isUuid } from "@portfolio/shared-kernel"

import type { AuthConfig } from "./auth/auth.ts"

export type RateLimit = { max: number; windowMs: number }

// Approved in Spec 003: 5 submissions every 10 minutes per client.
export const CONTACT_RATE_LIMIT: RateLimit = { max: 5, windowMs: 10 * 60 * 1000 }

export type Listen = { kind: "tcp"; host: string; port: number } | { kind: "socket"; path: string }

export type ApiConfig = {
  databaseUrl: string
  organizationId: string
  operationHashSecret: string
  serviceVersion: string
  serviceCommitSha?: string
  runtimeEnv: RuntimeEnv
  deploymentEnvironment: DeploymentEnvironment
  listen: Listen
  shutdownTimeoutMs: number
  otelEndpoint?: string
  traceSampleRatio: number
  contactRateLimit: RateLimit
  contactRateLimitSecret?: string
  publicOrigin?: string
  webOrigins: string[]
  auth: AuthConfig
}

const SECRET_NAMES = [
  "BETTER_AUTH_SECRET",
  "OPERATION_HASH_SECRET",
  "CONTACT_RATE_LIMIT_SECRET",
] as const

const apiShape = {
  ...databaseServiceShape,
  PORTFOLIO_ORGANIZATION_ID: z
    .string()
    .refine(isUuid, "must be a UUID v4 or v7")
    .transform((value) => canonicalUuid(value) ?? value),
  OPERATION_HASH_SECRET: secret,
  BETTER_AUTH_SECRET: secret,
  CONTACT_RATE_LIMIT_SECRET: secret.optional(),
  PUBLIC_ORIGIN: exactOrigin.optional(),
  BETTER_AUTH_URL: exactOrigin,
  WEB_ORIGINS: originList,
  GITHUB_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
  API_SOCKET_PATH: socketPath("api").optional(),
  HOST: z.string().min(1).optional(),
  PORT: integerBetween(1, 65535).optional(),
  API_REPLICAS: z.literal("1", "must be 1").optional(),
  SHUTDOWN_TIMEOUT_MS: integerBetween(3_000, 4_000).default(4_000),
} satisfies EnvironmentShape

const apiEnvSchema = z.strictObject(apiShape).superRefine((env, context) => {
  const report = reportTo(context)
  const runtimeEnv = runtimeEnvOf(env)
  checkDatabaseService(env, report)

  if (Boolean(env.GITHUB_CLIENT_ID) !== Boolean(env.GITHUB_CLIENT_SECRET)) {
    report(
      env.GITHUB_CLIENT_ID ? "GITHUB_CLIENT_SECRET" : "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are required together"
    )
  }
  if (env.API_SOCKET_PATH !== undefined && env.PORTFOLIO_RUNTIME_ENV === undefined) {
    report("PORTFOLIO_RUNTIME_ENV", "is required when API_SOCKET_PATH is set")
  }
  if (env.API_SOCKET_PATH !== undefined || runtimeEnv === "production") {
    for (const name of ["HOST", "PORT"] as const) {
      if (env[name] !== undefined) report(name, "must not be set when the API uses a Unix socket")
    }
  }
  if (env.PUBLIC_ORIGIN) {
    checkOriginProtocol(runtimeEnv, "PUBLIC_ORIGIN", [env.PUBLIC_ORIGIN], report)
  }
  checkOriginProtocol(runtimeEnv, "BETTER_AUTH_URL", [env.BETTER_AUTH_URL], report)
  checkOriginProtocol(runtimeEnv, "WEB_ORIGINS", env.WEB_ORIGINS, report)

  if (runtimeEnv === "production" || runtimeEnv === "preview") {
    // Without it the submissions are counted in process memory (Spec 004, D-032).
    if (env.CONTACT_RATE_LIMIT_SECRET === undefined) {
      report("CONTACT_RATE_LIMIT_SECRET", `is required in ${runtimeEnv}`)
    }
    for (const name of SECRET_NAMES) {
      if (env[name] && SECRET_NAMES.some((other) => other !== name && env[other] === env[name])) {
        report(name, "must differ from the other secrets")
      }
    }
  }

  if (runtimeEnv !== "production") return
  if (!env.API_SOCKET_PATH) report("API_SOCKET_PATH", "is required in production")
  if (env.PUBLIC_ORIGIN !== CANONICAL_ORIGIN) {
    report("PUBLIC_ORIGIN", "must be the canonical origin in production")
  }
  if (env.BETTER_AUTH_URL !== CANONICAL_ORIGIN) {
    report("BETTER_AUTH_URL", "must be the canonical origin in production")
  }
  if (env.WEB_ORIGINS.length !== 1 || env.WEB_ORIGINS[0] !== CANONICAL_ORIGIN) {
    report("WEB_ORIGINS", "must contain only the canonical origin in production")
  }
  if (!env.GITHUB_CLIENT_ID && !env.GITHUB_CLIENT_SECRET) {
    report("GITHUB_CLIENT_ID", "is required in production")
    report("GITHUB_CLIENT_SECRET", "is required in production")
  }
})

// Better Auth reads these from process.env: extra trusted origins, other secrets, telemetry and
// TEST, which turns its origin check off.
const isUnlistedAuthVariable = (name: string): boolean =>
  name === "TEST" || (name.startsWith("BETTER_AUTH_") && !(name in apiShape))

const defaults = {
  readManifestVersion: manifestVersionReader(new URL("../../../package.json", import.meta.url)),
}

// Validates the environment on startup; error messages name variables and never echo values.
export const loadApiConfig = (
  env: NodeJS.ProcessEnv = process.env,
  { readManifestVersion } = defaults
): ApiConfig => {
  const parsed = parseEnvironment(env, apiShape, apiEnvSchema, {
    refusedInProduction: isUnlistedAuthVariable,
  })
  const webOrigins = parsed.WEB_ORIGINS
  return {
    databaseUrl: parsed.DATABASE_URL,
    organizationId: parsed.PORTFOLIO_ORGANIZATION_ID,
    operationHashSecret: parsed.OPERATION_HASH_SECRET,
    serviceVersion: resolveServiceVersion(parsed.SERVICE_VERSION, readManifestVersion),
    ...(parsed.SERVICE_COMMIT_SHA ? { serviceCommitSha: parsed.SERVICE_COMMIT_SHA } : {}),
    runtimeEnv: runtimeEnvOf(parsed),
    deploymentEnvironment: parsed.DEPLOYMENT_ENVIRONMENT,
    listen: parsed.API_SOCKET_PATH
      ? { kind: "socket", path: parsed.API_SOCKET_PATH }
      : { kind: "tcp", host: parsed.HOST ?? "127.0.0.1", port: parsed.PORT ?? 4000 },
    shutdownTimeoutMs: parsed.SHUTDOWN_TIMEOUT_MS,
    ...(parsed.OTEL_EXPORTER_OTLP_ENDPOINT
      ? { otelEndpoint: parsed.OTEL_EXPORTER_OTLP_ENDPOINT }
      : {}),
    traceSampleRatio: parsed.TRACE_SAMPLE_RATIO,
    contactRateLimit: CONTACT_RATE_LIMIT,
    ...(parsed.CONTACT_RATE_LIMIT_SECRET
      ? { contactRateLimitSecret: parsed.CONTACT_RATE_LIMIT_SECRET }
      : {}),
    ...(parsed.PUBLIC_ORIGIN ? { publicOrigin: parsed.PUBLIC_ORIGIN } : {}),
    webOrigins,
    auth: {
      secret: parsed.BETTER_AUTH_SECRET,
      baseURL: parsed.BETTER_AUTH_URL,
      trustedOrigins: webOrigins,
      github:
        parsed.GITHUB_CLIENT_ID && parsed.GITHUB_CLIENT_SECRET
          ? { clientId: parsed.GITHUB_CLIENT_ID, clientSecret: parsed.GITHUB_CLIENT_SECRET }
          : null,
      // Never read from the environment: tests construct ApiConfig directly.
      testCredentials: false,
    },
  }
}
