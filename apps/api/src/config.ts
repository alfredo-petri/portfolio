import { readFileSync } from "node:fs"

import { z } from "zod"

import { canonicalUuid, isUuid } from "@portfolio/shared-kernel"

import type { AuthConfig } from "./auth/auth.ts"

export type RateLimit = { max: number; windowMs: number }

// Approved in Spec 003: 5 submissions every 10 minutes per client, kept in process memory.
export const CONTACT_RATE_LIMIT: RateLimit = { max: 5, windowMs: 10 * 60 * 1000 }

const manifestVersion = (
  JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as {
    version: string
  }
).version

export type ApiConfig = {
  databaseUrl: string
  organizationId: string
  operationHashSecret: string
  serviceVersion: string
  deploymentEnvironment: string
  port: number
  host: string
  otelEndpoint?: string
  contactRateLimit: RateLimit
  webOrigins: string[]
  auth: AuthConfig
}

const postgresUrl = z
  .string()
  .refine((value) => /^postgres(ql)?:\/\//.test(value), "must be a PostgreSQL URL")
const secret = z.string().min(32, "must have at least 32 characters")
const optionalUrl = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.url("must be a URL").optional()
)
const origins = z
  .string()
  .superRefine((value, context) => {
    const parts = value
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
    const valid =
      parts.length > 0 && parts.every((part) => z.url("must be a URL").safeParse(part).success)
    if (!valid) {
      context.addIssue({ code: "custom", message: "must be a comma-separated list of URLs" })
    }
  })
  .transform((value) =>
    value
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
  )

const apiEnvSchema = z
  .object({
    DATABASE_URL: postgresUrl,
    PORTFOLIO_ORGANIZATION_ID: z
      .string()
      .refine(isUuid, "must be a UUID v4 or v7")
      .transform((value) => canonicalUuid(value) ?? value),
    OPERATION_HASH_SECRET: secret,
    BETTER_AUTH_SECRET: secret,
    BETTER_AUTH_URL: z.url("must be a URL"),
    WEB_ORIGINS: origins,
    GITHUB_CLIENT_ID: z.string().min(1).optional(),
    GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    HOST: z.string().min(1).default("127.0.0.1"),
    SERVICE_VERSION: z.string().min(1).optional(),
    DEPLOYMENT_ENVIRONMENT: z.string().min(1).default("development"),
    OTEL_EXPORTER_OTLP_ENDPOINT: optionalUrl,
  })
  .superRefine((env, context) => {
    if (Boolean(env.GITHUB_CLIENT_ID) !== Boolean(env.GITHUB_CLIENT_SECRET)) {
      context.addIssue({
        code: "custom",
        path: [env.GITHUB_CLIENT_ID ? "GITHUB_CLIENT_SECRET" : "GITHUB_CLIENT_ID"],
        message: "GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are required together",
      })
    }
  })

export const formatConfigError = (error: z.ZodError): string =>
  `Invalid configuration: ${error.issues
    .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
    .join("; ")}`

// Validates the environment on startup; error messages name variables and never echo values.
export const loadApiConfig = (env: NodeJS.ProcessEnv = process.env): ApiConfig => {
  const result = apiEnvSchema.safeParse(env)
  if (!result.success) throw new Error(formatConfigError(result.error))
  const parsed = result.data
  const webOrigins = parsed.WEB_ORIGINS
  return {
    databaseUrl: parsed.DATABASE_URL,
    organizationId: parsed.PORTFOLIO_ORGANIZATION_ID,
    operationHashSecret: parsed.OPERATION_HASH_SECRET,
    serviceVersion: parsed.SERVICE_VERSION ?? manifestVersion,
    deploymentEnvironment: parsed.DEPLOYMENT_ENVIRONMENT,
    port: parsed.PORT,
    host: parsed.HOST,
    ...(parsed.OTEL_EXPORTER_OTLP_ENDPOINT
      ? { otelEndpoint: parsed.OTEL_EXPORTER_OTLP_ENDPOINT }
      : {}),
    contactRateLimit: CONTACT_RATE_LIMIT,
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
