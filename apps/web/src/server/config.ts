import { z } from "zod"

import {
  CANONICAL_ORIGIN,
  checkOriginProtocol,
  checkRuntime,
  exactOrigin,
  integerBetween,
  manifestVersionReader,
  parseEnvironment,
  reportTo,
  resolveServiceVersion,
  runtimeEnvOf,
  runtimeShape,
  socketPath,
  type DeploymentEnvironment,
  type EnvironmentShape,
  type RuntimeEnv,
} from "@portfolio/runtime-config"

export type WebConfig = {
  serviceVersion: string
  serviceCommitSha?: string
  runtimeEnv: RuntimeEnv
  deploymentEnvironment: DeploymentEnvironment
  publicOrigin?: string
  listen: { kind: "socket"; path: string }
  shutdownTimeoutMs: number
}

const webShape = {
  ...runtimeShape,
  PUBLIC_ORIGIN: exactOrigin.optional(),
  WEB_SOCKET_PATH: socketPath("web"),
  SHUTDOWN_TIMEOUT_MS: integerBetween(3_000, 4_000).default(4_000),
} satisfies EnvironmentShape

const webEnvSchema = z.strictObject(webShape).superRefine((env, context) => {
  const report = reportTo(context)
  const runtimeEnv = runtimeEnvOf(env)
  checkRuntime(env, report)
  if (env.WEB_SOCKET_PATH !== undefined && env.PORTFOLIO_RUNTIME_ENV === undefined) {
    report("PORTFOLIO_RUNTIME_ENV", "is required when WEB_SOCKET_PATH is set")
  }
  if (env.PUBLIC_ORIGIN) {
    checkOriginProtocol(runtimeEnv, "PUBLIC_ORIGIN", [env.PUBLIC_ORIGIN], report)
  }
  if (runtimeEnv === "production" && env.PUBLIC_ORIGIN !== CANONICAL_ORIGIN) {
    report("PUBLIC_ORIGIN", "must be the canonical origin in production")
  }
})

const defaults = {
  readManifestVersion: manifestVersionReader(new URL("../../../../package.json", import.meta.url)),
}

// Validates the environment before listening; error messages name variables and never echo values.
export const loadWebConfig = (
  env: NodeJS.ProcessEnv = process.env,
  { readManifestVersion } = defaults
): WebConfig => {
  const parsed = parseEnvironment(env, webShape, webEnvSchema)
  return {
    serviceVersion: resolveServiceVersion(parsed.SERVICE_VERSION, readManifestVersion),
    ...(parsed.SERVICE_COMMIT_SHA ? { serviceCommitSha: parsed.SERVICE_COMMIT_SHA } : {}),
    runtimeEnv: runtimeEnvOf(parsed),
    deploymentEnvironment: parsed.DEPLOYMENT_ENVIRONMENT,
    ...(parsed.PUBLIC_ORIGIN ? { publicOrigin: parsed.PUBLIC_ORIGIN } : {}),
    listen: { kind: "socket", path: parsed.WEB_SOCKET_PATH },
    shutdownTimeoutMs: parsed.SHUTDOWN_TIMEOUT_MS,
  }
}
