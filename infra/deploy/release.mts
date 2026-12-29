// What a slot runs in production: the rendered Compose file and the release metadata of the image.
import { runSpecFromCompose, type ComposeModel } from "./compose-spec.mts"
import type { DeployConfig } from "./config.mts"
import { readEnvFile } from "./env-files.mts"
import { releaseImageProblem, type InspectedImage } from "./image-content.mts"
import { runProcess } from "./process.mts"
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

export const loadComposeModel = async (config: DeployConfig): Promise<ComposeModel> => {
  const { file, projectDirectory, projectName, envFile, signozEnvFile } = config.compose
  const given = [envFile, signozEnvFile].filter((path) => {
    const read = readEnvFile(path)
    if (read?.refusedLine !== undefined) {
      throw new Error(
        `${path}, line ${read.refusedLine}: systemd and Compose may read it differently. Use NAME=value on one line, in single quotes when the value has $, \\ or a # after a space`
      )
    }
    return read !== undefined
  })
  if (!given.includes(envFile)) throw new Error(`${envFile} does not exist`)
  const args = [
    ...["--context", config.dockerContext, "compose", "--project-name", projectName],
    ...["--project-directory", projectDirectory],
    // The last one wins.
    ...given.flatMap((path) => ["--env-file", path]),
    ...["-f", file],
    ...["--profile", "*", "config", "--format", "json"],
  ]
  const { status, stdout, stderr } = await runProcess("docker", args, {
    env: composeEnvironment(),
    timeoutMs: COMPOSE_TIMEOUT_MS,
    label: "docker compose config",
  })
  if (status === 0) return JSON.parse(stdout) as ComposeModel
  // Its message may quote a line of an env-file, which holds secrets.
  const missing = /required variable (\w+) is missing/.exec(stderr)?.[1]
  const cause = missing
    ? `${missing} is not set in ${envFile} nor in ${signozEnvFile}${given.includes(signozEnvFile) ? "" : ", which does not exist"}`
    : "its message is omitted because it may quote a secret; run the command by hand"
  throw new Error(`docker compose config failed (${status}): ${cause}`)
}

const SENSITIVE = /SECRET|PASSWORD|TOKEN|PRIVATE_KEY|API_KEY|_URL$|_DSN$/i

const secretsIn = (variables: readonly (readonly [string, unknown])[]): readonly string[] => {
  const secrets = new Set<string>()
  for (const [key, value] of variables) {
    if (typeof value !== "string" || !SENSITIVE.test(key)) continue
    const userinfo = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@:]*:([^/\s@]+)@/i.exec(value)?.[1]
    const isAddress = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !userinfo
    for (const secret of [value, userinfo]) {
      if (secret && secret.length >= 6 && !isAddress) secrets.add(secret)
    }
  }
  // A longer one first, so that no part of it stays behind.
  return [...secrets].sort((left, right) => right.length - left.length)
}

// Every secret of the rendered file, including the password inside a connection string, and the ones
// of the host files, which also hold what the rendered file only has inside another value.
export const composeSecrets = (
  model: ComposeModel,
  fromFiles: readonly string[] = []
): readonly string[] => {
  const variables = Object.values(model.services).flatMap(({ environment }) =>
    Object.entries((environment as object | undefined) ?? {}).map(
      ([key, raw]): readonly [string, unknown] => [
        key,
        typeof raw === "string" ? raw.replaceAll("$$", "$") : raw,
      ]
    )
  )
  const secrets = new Set([...fromFiles, ...secretsIn(variables)])
  return [...secrets].sort((left, right) => right.length - left.length)
}

// Known also when the Compose file cannot be rendered.
export const envFileSecrets = ({ compose }: DeployConfig): readonly string[] =>
  secretsIn(
    [compose.envFile, compose.signozEnvFile].flatMap((path) => {
      try {
        return Object.entries(readEnvFile(path)?.values ?? {})
      } catch {
        // Nothing of it is known, so nothing of it can be printed.
        return []
      }
    })
  )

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

// `image` is a pinned reference or the ID that a container runs.
const inspectImage = async (context: string, image: string): Promise<InspectedImage> => {
  const format = '{"labels":{{json .Config.Labels}},"digests":{{json .RepoDigests}}}'
  const result = await execDocker(context, ["image", "inspect", "--format", format, image], {
    allowFailure: true,
    timeout: 10_000,
  })
  if (result.status !== 0) {
    if (/No such image/i.test(result.stderr)) {
      throw new Error(`image ${image} is not on this machine; pull it before the operation`)
    }
    throw new Error(`docker image inspect ${image} failed (${result.status})`)
  }
  const { labels, digests } = JSON.parse(result.stdout) as {
    labels: Record<string, string> | null
    digests: string[] | null
  }
  return { labels: labels ?? {}, digests: digests ?? [] }
}

const assertReleaseImage = (reference: string, image: InspectedImage): void => {
  const problem = releaseImageProblem(reference, image)
  if (problem) throw new Error(`image ${reference} ${problem}`)
}

// The version that a slot reports comes from its own image: a rollback runs an older one than the
// release that the Compose file describes.
export const releaseMetadataOf = async (
  context: string,
  image: string
): Promise<ReleaseMetadata> => {
  const inspected = await inspectImage(context, image)
  assertReleaseImage(image, inspected)
  const version = String(inspected.labels["org.opencontainers.image.version"] ?? "")
  const revision = String(inspected.labels["org.opencontainers.image.revision"] ?? "")
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error(`image ${image} has no release version and revision labels`)
  }
  return { version, revision }
}

// For a container that gets traffic without being started now. It is judged by the image that it
// runs, which the Compose file of today may no longer name, and must be the one of the record.
export const assertReleaseContainer = async (
  context: string,
  { containerId, digest }: { readonly containerId: string; readonly digest: string }
): Promise<void> => {
  const { stdout } = await execDocker(
    context,
    ["inspect", "--format", "{{.Image}}|{{.Config.Image}}", containerId],
    { timeout: 10_000 }
  )
  const [id = "", reference = ""] = stdout.trim().split("|")
  if (digest === "" || !reference.endsWith(`@${digest}`)) {
    throw new Error(`it runs ${reference} instead of the recorded ${digest}`)
  }
  assertReleaseImage(reference, await inspectImage(context, id))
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
