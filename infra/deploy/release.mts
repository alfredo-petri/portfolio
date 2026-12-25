// What a slot runs in production: the rendered Compose file and the release metadata of the image.
import { spawn } from "node:child_process"

import { composeServiceOf, runSpecFromCompose, type ComposeModel } from "./compose-spec.mts"
import type { DeployConfig } from "./config.mts"
import { execDocker, type DockerEdgeSlotRunSpec } from "./runtime.mts"
import type { Service, Slot } from "./state.mts"

const COMPOSE_TIMEOUT_MS = 30_000

// Interpolation prefers the environment of the caller over the env-file, so a variable left in the
// shell of the operator would change what runs. Only what the Docker CLI itself needs goes through.
const composeEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    ["PATH", "HOME", "DOCKER_CONFIG", "XDG_RUNTIME_DIR"].flatMap((key) =>
      process.env[key] === undefined ? [] : [[key, process.env[key]]]
    )
  )

export const loadComposeModel = (config: DeployConfig): Promise<ComposeModel> => {
  const { file, projectDirectory, projectName, envFile } = config.compose
  const args = [
    ...["--context", config.dockerContext, "compose", "--project-name", projectName],
    ...["--project-directory", projectDirectory, "--env-file", envFile, "-f", file],
    ...["--profile", "*", "config", "--format", "json"],
  ]
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, {
      env: composeEnvironment(),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: COMPOSE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    child.once("error", (error) => reject(new Error(`cannot run docker: ${error.message}`)))
    child.once("close", (status) => {
      if (status === 0) return resolve(JSON.parse(stdout) as ComposeModel)
      // Its message may quote a line of an env-file, which holds secrets.
      const missing = /required variable (\w+) is missing/.exec(stderr)?.[1]
      const cause = missing
        ? `${missing} is not set in ${envFile}`
        : "its message is omitted because it may quote a secret; run the command by hand"
      reject(new Error(`docker compose config failed (${status}): ${cause}`))
    })
  })
}

const SENSITIVE = /SECRET|PASSWORD|TOKEN|PRIVATE_KEY|API_KEY|_URL$|_DSN$/i

// Every secret of the rendered file, including the password inside a connection string.
export const composeSecrets = (model: ComposeModel): readonly string[] => {
  const secrets = new Set<string>()
  for (const { environment } of Object.values(model.services)) {
    for (const [key, raw] of Object.entries((environment as object | undefined) ?? {})) {
      if (typeof raw !== "string" || !SENSITIVE.test(key)) continue
      const value = raw.replaceAll("$$", "$")
      const userinfo = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@:]*:([^/\s@]+)@/i.exec(value)?.[1]
      const isAddress = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !userinfo
      for (const secret of [value, userinfo]) {
        if (secret && secret.length >= 6 && !isAddress) secrets.add(secret)
      }
    }
  }
  // A longer one first, so that no part of it stays behind.
  return [...secrets].sort((left, right) => right.length - left.length)
}

export const redact = (value: unknown, secrets: readonly string[]): unknown => {
  if (typeof value === "string") {
    let text = value
    for (const secret of secrets) text = text.replaceAll(secret, "[redacted]")
    return text
      .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@"']+@/gi, "$1[redacted]@")
      .replace(
        /\b([A-Z0-9_]*(?:SECRET|PASSWORD|TOKEN|PRIVATE_KEY|DATABASE_URL|API_KEY)=)[^\s"']+/g,
        "$1[redacted]"
      )
  }
  if (Array.isArray(value)) return value.map((entry) => redact(entry, secrets))
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, redact(entry, secrets)])
    )
  }
  return value
}

export type ReleaseMetadata = { readonly version: string; readonly revision: string }

export const repositoryOf = (model: ComposeModel, service: Service, slot: Slot): string =>
  runSpecFromCompose(model, service, slot).image.replace(/@.*$/, "")

// The version that a slot reports comes from its own image: a rollback runs an older one than the
// release that the Compose file describes.
export const releaseMetadataOf = async (
  context: string,
  image: string
): Promise<ReleaseMetadata> => {
  const result = await execDocker(
    context,
    ["image", "inspect", "--format", "{{json .Config.Labels}}", image],
    { allowFailure: true, timeout: 10_000 }
  )
  if (result.status !== 0) {
    if (/No such image/i.test(result.stderr)) {
      throw new Error(`image ${image} is not on this machine; pull it before the operation`)
    }
    throw new Error(`docker image inspect ${image} failed (${result.status})`)
  }
  const labels = (JSON.parse(result.stdout) as Record<string, string> | null) ?? {}
  const version = labels["org.opencontainers.image.version"] ?? ""
  const revision = labels["org.opencontainers.image.revision"] ?? ""
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error(`image ${image} has no release version and revision labels`)
  }
  return { version, revision }
}

export const releaseSpec = (
  model: ComposeModel,
  input: { readonly service: Service; readonly slot: Slot; readonly digest: string },
  metadata: ReleaseMetadata | undefined
): DockerEdgeSlotRunSpec => {
  const { service, slot, digest } = input
  const spec = runSpecFromCompose(model, service, slot)
  return {
    ...spec,
    image: `${repositoryOf(model, service, slot)}@${digest}`,
    env: {
      ...spec.env,
      ...(metadata
        ? { SERVICE_VERSION: metadata.version, SERVICE_COMMIT_SHA: metadata.revision }
        : {}),
    },
  }
}

export const workerHealthUrl = (model: ComposeModel): string => {
  const service = model.services[composeServiceOf(model, "worker", "a")]
  const { WORKER_HEALTH_PORT = "9464" } = (service?.environment ?? {}) as Record<string, string>
  return `http://127.0.0.1:${WORKER_HEALTH_PORT}/health/ready`
}
