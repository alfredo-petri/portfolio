import { z } from "zod"

import {
  CANONICAL_ORIGIN,
  checkOriginProtocol,
  checkRuntime,
  commitSha,
  integerBetween,
  isReleaseVersion,
  manifestVersionReader,
  optionalOtlpEndpoint,
  originList,
  parseEnvironment,
  ratioBetween,
  reportTo,
  resolveServiceVersion,
  runtimeEnvOf,
  runtimeShape,
  socketPath,
  type DeploymentEnvironment,
  type EnvironmentShape,
  type RuntimeEnv,
} from "@portfolio/runtime-config"

export type VersionPair = { serviceVersion: string; vcsRevision: string }

export type GatewayConfig = {
  serviceVersion: string
  serviceCommitSha: string
  runtimeEnv: RuntimeEnv
  deploymentEnvironment: DeploymentEnvironment
  listen: { kind: "socket"; path: string }
  webOrigins: string[]
  otelEndpoint?: string
  traceSampleRatio: number
  rumSampleRatio: number
  shutdownTimeoutMs: number
  // The descriptor pair first, followed by any contingency pair configured by its activation.
  acceptedVersionPairs: VersionPair[]
}

const gatewayShape = {
  ...runtimeShape,
  SERVICE_COMMIT_SHA: commitSha,
  WEB_ORIGINS: originList,
  RUM_GATEWAY_SOCKET_PATH: socketPath("rum"),
  OTEL_EXPORTER_OTLP_ENDPOINT: optionalOtlpEndpoint,
  TRACE_SAMPLE_RATIO: ratioBetween(0.01, 1).default(1),
  RUM_SAMPLE_RATIO: ratioBetween(0.1, 1).default(1),
  RUM_VERSION_ALLOWLIST: z.string().optional(),
  SHUTDOWN_TIMEOUT_MS: integerBetween(3_000, 4_000).default(4_000),
  HOST: z.string().optional(),
  PORT: z.string().optional(),
} satisfies EnvironmentShape

const gatewayEnvSchema = z.strictObject(gatewayShape).superRefine((env, context) => {
  const report = reportTo(context)
  const runtimeEnv = runtimeEnvOf(env)
  checkRuntime(env, report)
  checkOriginProtocol(runtimeEnv, "WEB_ORIGINS", env.WEB_ORIGINS, report)
  if (env.RUM_GATEWAY_SOCKET_PATH !== undefined && env.PORTFOLIO_RUNTIME_ENV === undefined) {
    report("PORTFOLIO_RUNTIME_ENV", "is required when RUM_GATEWAY_SOCKET_PATH is set")
  }
  for (const name of ["HOST", "PORT"] as const) {
    if (env[name] !== undefined) {
      report(name, "must not be set; the RUM gateway listens only on a Unix socket")
    }
  }
  if (env.SERVICE_VERSION !== undefined && !isReleaseVersion(env.SERVICE_VERSION)) {
    report("SERVICE_VERSION", "must be a release version without suffix")
  }
  if (
    env.RUM_VERSION_ALLOWLIST !== undefined &&
    decodeVersionAllowlist(env.RUM_VERSION_ALLOWLIST) === undefined
  ) {
    report("RUM_VERSION_ALLOWLIST", "must be a comma-separated list of version:SHA pairs")
  }
  if (runtimeEnv !== "production") return
  if (env.WEB_ORIGINS.length !== 1 || env.WEB_ORIGINS[0] !== CANONICAL_ORIGIN) {
    report("WEB_ORIGINS", "must contain only the canonical origin in production")
  }
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    report("OTEL_EXPORTER_OTLP_ENDPOINT", "is required in production")
  }
})

const defaults = {
  readManifestVersion: manifestVersionReader(new URL("../../../package.json", import.meta.url)),
}

export type LoadGatewayConfigOptions = {
  readManifestVersion?: () => string
  // Contingency activation adds the observed alias pair; retirement removes it.
  extraVersionPairs?: readonly VersionPair[]
}

const invalidPair = (name: string) =>
  new Error(`Invalid configuration: ${name}: has an invalid descriptor pair`)

const decodeVersionAllowlist = (value: string): VersionPair[] | undefined => {
  if (value === "") return undefined
  const pairs: VersionPair[] = []
  for (const entry of value.split(",")) {
    const parts = entry.split(":")
    if (parts.length !== 2) return undefined
    const [serviceVersion, vcsRevision] = parts as [string, string]
    if (!isReleaseVersion(serviceVersion) || !/^[0-9a-f]{40}$/.test(vcsRevision)) return undefined
    pairs.push({ serviceVersion, vcsRevision })
  }
  return pairs
}

const validatePairs = (pairs: readonly VersionPair[]): VersionPair[] =>
  pairs.map((pair) => {
    if (!isReleaseVersion(pair.serviceVersion)) throw invalidPair("RUM_VERSION_ALLOWLIST")
    if (!/^[0-9a-f]{40}$/.test(pair.vcsRevision)) throw invalidPair("RUM_VERSION_ALLOWLIST")
    return { serviceVersion: pair.serviceVersion, vcsRevision: pair.vcsRevision }
  })

// Validates the environment before listening; error messages name variables and never echo values.
export const loadGatewayConfig = (
  env: NodeJS.ProcessEnv = process.env,
  {
    readManifestVersion = defaults.readManifestVersion,
    extraVersionPairs = [],
  }: LoadGatewayConfigOptions = {}
): GatewayConfig => {
  const parsed = parseEnvironment(env, gatewayShape, gatewayEnvSchema)
  const serviceVersion = resolveServiceVersion(parsed.SERVICE_VERSION, readManifestVersion)
  if (!isReleaseVersion(serviceVersion)) {
    throw new Error(
      "Invalid configuration: SERVICE_VERSION: must be a release version without suffix"
    )
  }
  const local: VersionPair = {
    serviceVersion,
    vcsRevision: parsed.SERVICE_COMMIT_SHA,
  }
  const envPairs =
    parsed.RUM_VERSION_ALLOWLIST === undefined
      ? []
      : (decodeVersionAllowlist(parsed.RUM_VERSION_ALLOWLIST) ?? [])
  const extra = validatePairs([...envPairs, ...extraVersionPairs])
  const accepted: VersionPair[] = [local]
  for (const pair of extra) {
    if (
      !accepted.some(
        (existing) =>
          existing.serviceVersion === pair.serviceVersion &&
          existing.vcsRevision === pair.vcsRevision
      )
    ) {
      accepted.push(pair)
    }
  }
  return {
    serviceVersion,
    serviceCommitSha: parsed.SERVICE_COMMIT_SHA,
    runtimeEnv: runtimeEnvOf(parsed),
    deploymentEnvironment: parsed.DEPLOYMENT_ENVIRONMENT,
    listen: { kind: "socket", path: parsed.RUM_GATEWAY_SOCKET_PATH },
    webOrigins: parsed.WEB_ORIGINS,
    ...(parsed.OTEL_EXPORTER_OTLP_ENDPOINT
      ? { otelEndpoint: parsed.OTEL_EXPORTER_OTLP_ENDPOINT }
      : {}),
    traceSampleRatio: parsed.TRACE_SAMPLE_RATIO,
    rumSampleRatio: parsed.RUM_SAMPLE_RATIO,
    shutdownTimeoutMs: parsed.SHUTDOWN_TIMEOUT_MS,
    acceptedVersionPairs: accepted,
  }
}
