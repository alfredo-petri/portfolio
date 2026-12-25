// Configuration of the operator CLI: one JSON file on the host, whose defaults are the paths of
// production. The Docker context and the environment have no default, so that running the CLI on
// another machine never reaches a daemon by accident.
import { readFileSync } from "node:fs"

const DEFAULTS = {
  stateDirectory: "/var/lib/portfolio/deploy/state",
  compose: {
    file: "/opt/portfolio/infra/compose/compose.production.yml",
    projectDirectory: "/opt/portfolio",
    projectName: "portfolio",
    envFile: "/etc/portfolio/portfolio.env",
  },
  nginx: {
    binary: "/usr/sbin/nginx",
    configPath: "/etc/nginx/nginx.conf",
    pidFile: "/run/nginx.pid",
    // The control group that the master must belong to. Empty accepts any.
    cgroup: "/system.slice/nginx.service",
    portfolioDir: "/etc/nginx/portfolio",
    includeName: "upstreams.conf",
    candidateDir: "/var/lib/portfolio/deploy/candidate",
    // Directories that the main configuration includes and that may name the portfolio directory.
    stagedDirs: ["/etc/nginx/sites-enabled", "/etc/nginx/sites-available"] as readonly string[],
    // Only for an Nginx that runs elsewhere, such as a container: the prefix of its commands and
    // where it sees the files above. Empty means here and at the same path.
    command: [] as readonly string[],
    configFile: "",
    portfolioVirtualDir: "",
    candidateVirtualDir: "",
  },
  timing: {
    startupTimeoutMs: 60_000,
    reloadTimeoutMs: 10_000,
    generationTimeoutMs: 30_000,
    // How long an operation waits for the previous Nginx workers before it leaves the slot draining.
    retireTimeoutMs: 60_000,
    // From that limit until the alert of the second one.
    alertAfterMs: 900_000,
    terminationTimeoutMs: 10_000,
    workerDrainTimeoutMs: 20_000,
  },
}

export type DeployConfig = typeof DEFAULTS & {
  readonly dockerContext: string
  readonly environmentId: string
}

export class ConfigurationError extends Error {}

const merge = (defaults: object, given: unknown, path: string): object => {
  if (typeof given !== "object" || given === null || Array.isArray(given)) {
    throw new ConfigurationError(`${path || "the configuration"} must be an object`)
  }
  const known = defaults as Readonly<Record<string, unknown>>
  for (const key of Object.keys(given)) {
    if (!(key in known)) throw new ConfigurationError(`unknown option ${path}${key}`)
  }
  return Object.fromEntries(
    Object.entries(known).map(([key, fallback]) => {
      const value = (given as Readonly<Record<string, unknown>>)[key]
      const name = `${path}${key}`
      if (value === undefined) {
        if (fallback === undefined) throw new ConfigurationError(`${name} is required`)
        return [key, fallback]
      }
      if (Array.isArray(fallback)) {
        if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry)) {
          throw new ConfigurationError(`${name} must be a list of strings`)
        }
        return [key, value]
      }
      if (typeof fallback === "object") return [key, merge(fallback as object, value, `${name}.`)]
      if (typeof fallback === "number") {
        if (!Number.isInteger(value) || (value as number) <= 0) {
          throw new ConfigurationError(`${name} must be a positive integer`)
        }
        return [key, value]
      }
      if (typeof value !== "string" || (value === "" && fallback === undefined)) {
        throw new ConfigurationError(`${name} must be a string`)
      }
      return [key, value]
    })
  )
}

export const parseConfig = (content: string): DeployConfig => {
  let given: unknown
  try {
    given = JSON.parse(content)
  } catch {
    throw new ConfigurationError("the configuration is not valid JSON")
  }
  return merge(
    { dockerContext: undefined, environmentId: undefined, ...DEFAULTS },
    given,
    ""
  ) as DeployConfig
}

export const readConfig = (path: string): DeployConfig => {
  let content: string
  try {
    content = readFileSync(path, "utf8")
  } catch (error) {
    throw new ConfigurationError(
      `cannot read ${path}: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`
    )
  }
  return parseConfig(content)
}
