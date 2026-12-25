import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

export const ROOT = resolve(import.meta.dirname, "../../../..")
export const PRODUCTION_COMPOSE = join(ROOT, "infra/compose/compose.production.yml")

const digest = (fill: string) => `sha256:${fill.repeat(64)}`

// Synthetic digests: Compose only renders them and the validator checks the sha256 shape. No
// registry, image or daemon is contacted by `docker compose config`.
export const FIXTURE_ENV: Record<string, string> = {
  PORTFOLIO_POSTGRES_ADMIN_PASSWORD: "fixture-admin-password",
  PORTFOLIO_API_IMAGE: `ghcr.io/alfredo-petri/portfolio-api@${digest("1")}`,
  PORTFOLIO_WORKER_IMAGE: `ghcr.io/alfredo-petri/portfolio-worker@${digest("2")}`,
  PORTFOLIO_WEB_IMAGE: `ghcr.io/alfredo-petri/portfolio-web@${digest("3")}`,
  PORTFOLIO_RUM_GATEWAY_IMAGE: `ghcr.io/alfredo-petri/portfolio-rum-gateway@${digest("4")}`,
  PORTFOLIO_OPERATIONS_IMAGE: `ghcr.io/alfredo-petri/portfolio-operations@${digest("5")}`,
  SIGNOZ_COLLECTOR_IMAGE: `signoz/signoz-otel-collector@${digest("6")}`,
  SIGNOZ_UI_IMAGE: `signoz/signoz@${digest("7")}`,
  SIGNOZ_KEEPER_IMAGE: `signoz/clickhouse-keeper@${digest("8")}`,
  SIGNOZ_CLICKHOUSE_IMAGE: `clickhouse/clickhouse-server@${digest("9")}`,
  SIGNOZ_METADATA_USER: "signoz",
  SIGNOZ_METADATA_PASSWORD: "fixture-signoz-password",
  SIGNOZ_CLICKHOUSE_USER: "signoz-clickhouse",
  SIGNOZ_CLICKHOUSE_PASSWORD: "fixture-clickhouse-password",
  SERVICE_VERSION: "0.5.0",
  SERVICE_COMMIT_SHA: "a".repeat(40),
}

export type RenderedCompose = Record<string, unknown> & {
  services: Record<string, ComposeService>
  networks?: Record<string, ComposeNetwork>
  volumes?: Record<string, unknown>
}

export type ComposeService = {
  image?: string
  ports?: unknown
  expose?: unknown
  networks?: Record<string, unknown>
  network_mode?: string
  environment?: Record<string, string | null>
  env_file?: unknown
  volumes?: unknown
  healthcheck?: { test?: string[] | string }
  restart?: string
  user?: string
  read_only?: boolean
  cap_drop?: string[]
  security_opt?: string[]
  init?: boolean
  depends_on?: Record<string, unknown>
  profiles?: string[]
  stop_grace_period?: string
  logging?: { driver?: string; options?: Record<string, string> }
  entrypoint?: string[]
  command?: string[]
  tmpfs?: string[]
  working_dir?: string
  [key: string]: unknown
}

export type ComposeNetwork = {
  name?: string
  driver?: string
  internal?: boolean
  enable_ipv6?: boolean
  driver_opts?: Record<string, string>
  labels?: Record<string, string>
}

const runConfig = (
  files: readonly string[],
  env: Record<string, string>,
  options: readonly string[] = []
): RenderedCompose => {
  const args = ["compose", "--project-name", "portfolio-compose-test", "--profile", "jobs"]
  for (const file of files) args.push("-f", file)
  args.push("config", "--format", "json", ...options)
  const clean = { ...process.env, ...FIXTURE_ENV, ...env }
  delete clean.DOCKER_HOST
  const result = spawnSync("docker", args, {
    encoding: "utf8",
    env: clean,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.status !== 0) {
    throw new Error(`docker compose config failed:\n${result.stderr}\n${result.stdout}`)
  }
  return JSON.parse(result.stdout) as RenderedCompose
}

// Renders a copy that is alone in its directory, so the file cannot take anything from another one.
const renderProduction = (
  source: string,
  overrides: Record<string, unknown>,
  env: Record<string, string>,
  options: readonly string[] = []
): RenderedCompose => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-compose-"))
  try {
    const files = [join(directory, "compose.yml")]
    writeFileSync(join(directory, "compose.yml"), source)
    if (Object.keys(overrides).length > 0) {
      files.push(join(directory, "override.yml"))
      writeFileSync(join(directory, "override.yml"), JSON.stringify(overrides))
    }
    return runConfig(files, env, options)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export const productionCompose = (
  overrides: Record<string, Partial<ComposeService>> = {},
  env: Record<string, string> = {},
  networks: Record<string, unknown> = {}
): RenderedCompose =>
  renderProduction(
    productionSource(),
    {
      ...(Object.keys(overrides).length > 0 ? { services: overrides } : {}),
      ...(Object.keys(networks).length > 0 ? { networks } : {}),
    },
    env
  )

// The same file before the interpolation, with the variables that each value comes from.
export const productionReferences = (source: string = productionSource()): RenderedCompose =>
  renderProduction(source, {}, {}, ["--no-interpolate", "--no-env-resolution"])

export const productionSource = (): string => readFileSync(PRODUCTION_COMPOSE, "utf8")

export const DEVELOPMENT_COMPOSE = join(ROOT, "infra/compose/compose.development.yml")

export const developmentCompose = (): RenderedCompose => {
  const clean = { ...process.env }
  delete clean.DOCKER_HOST
  const result = spawnSync(
    "docker",
    [
      "compose",
      "--project-name",
      "portfolio-dev-compose-test",
      "-f",
      DEVELOPMENT_COMPOSE,
      "config",
      "--format",
      "json",
    ],
    { encoding: "utf8", env: clean, maxBuffer: 32 * 1024 * 1024 }
  )
  if (result.status !== 0) {
    throw new Error(`docker compose config failed:\n${result.stderr}\n${result.stdout}`)
  }
  return JSON.parse(result.stdout) as RenderedCompose
}
