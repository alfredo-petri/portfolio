import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

// A configuration of the client with nothing of the user but the place of the plugins, where Compose may
// be. Docker looks in the usual places too, takes an empty DOCKER_CONFIG for none, and a relative one from
// the folder of the caller, which is not the one of the client here.
export const writeClientConfig = (directory: string): void => {
  const own = resolve(process.env.DOCKER_CONFIG || join(process.env.HOME ?? "", ".docker"))
  mkdirSync(directory)
  writeFileSync(
    join(directory, "config.json"),
    JSON.stringify({ cliPluginsExtraDirs: [join(own, "cli-plugins")] })
  )
}

// The client gets nothing of the shell or of the user, no .env, and has no daemon to ask. A caller only
// chooses the values of the project.
const runConfig = (
  directory: string,
  args: readonly string[],
  env: Record<string, string> = {}
): RenderedCompose => {
  const config = join(directory, "docker")
  const envFile = join(directory, "empty.env")
  writeClientConfig(config)
  writeFileSync(envFile, "")
  const values = Object.entries(env).filter(([name]) => !/^(?:DOCKER|COMPOSE)_/.test(name))
  const result = spawnSync("docker", ["compose", "--env-file", envFile, ...args], {
    cwd: directory,
    encoding: "utf8",
    env: {
      ...Object.fromEntries(values),
      PATH: process.env.PATH,
      HOME: directory,
      DOCKER_CONFIG: config,
      DOCKER_HOST: "unix:///nonexistent/docker.sock",
    },
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.status !== 0) {
    throw new Error(`docker compose config failed:\n${result.stderr}\n${result.stdout}`)
  }
  return JSON.parse(result.stdout) as RenderedCompose
}

const inDirectory = <T,>(run: (directory: string) => T): T => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-compose-"))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

// Renders a copy that is alone in its directory, so the file cannot take anything from another one.
const renderProduction = (
  sourceIn: (directory: string) => string,
  overrides: Record<string, unknown>,
  env: Record<string, string>,
  options: readonly string[] = []
): RenderedCompose =>
  inDirectory((directory) => {
    const files = ["-f", join(directory, "compose.yml")]
    writeFileSync(join(directory, "compose.yml"), sourceIn(directory))
    if (Object.keys(overrides).length > 0) {
      files.push("-f", join(directory, "override.yml"))
      writeFileSync(join(directory, "override.yml"), JSON.stringify(overrides))
    }
    const project = ["--project-name", "portfolio-compose-test", "--profile", "*", ...files]
    return runConfig(directory, [...project, "config", "--format", "json", ...options], {
      ...FIXTURE_ENV,
      ...env,
    })
  })

export const productionCompose = (
  overrides: Record<string, Partial<ComposeService>> = {},
  env: Record<string, string> = {},
  networks: Record<string, unknown> = {}
): RenderedCompose =>
  renderProduction(
    // The environment files of the host are never read: these do not exist.
    (directory) =>
      productionSource().replaceAll("- path: /etc/portfolio/", `- path: ${directory}/env/`),
    {
      ...(Object.keys(overrides).length > 0 ? { services: overrides } : {}),
      ...(Object.keys(networks).length > 0 ? { networks } : {}),
    },
    env
  )

// The same file before the interpolation, with the variables that each value comes from.
export const productionReferences = (source: string = productionSource()): RenderedCompose =>
  renderProduction(() => source, {}, {}, ["--no-interpolate", "--no-env-resolution"])

export const productionSource = (): string => readFileSync(PRODUCTION_COMPOSE, "utf8")

export const DEVELOPMENT_COMPOSE = join(ROOT, "infra/compose/compose.development.yml")

export const developmentCompose = (): RenderedCompose =>
  inDirectory((directory) => {
    const project = ["--project-name", "portfolio-dev-compose-test", "-f", DEVELOPMENT_COMPOSE]
    return runConfig(directory, [...project, "config", "--format", "json"])
  })
