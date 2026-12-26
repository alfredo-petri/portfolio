// Configuration of the operator CLI: one JSON file on the host, whose defaults are the paths of
// production. The Docker context and the environment have no default, so that running the CLI on
// another machine never reaches a daemon by accident.
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, resolve } from "node:path"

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
    // Directories that the main configuration includes and that may name the portfolio directory.
    stagedDirs: ["/etc/nginx/sites-enabled", "/etc/nginx/sites-available"] as readonly string[],
    // Only for an Nginx that runs elsewhere, such as a container: the prefix of its commands and
    // where it sees the files above. Empty means here and at the same path. candidateVirtualDir is
    // where that Nginx sees the state directory, where every candidate directory is created.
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
    // How long a command waits for the ones that a killed CLI left running, before it refuses.
    lateCommandTimeoutMs: 30_000,
  },
}

export type DeployConfig = typeof DEFAULTS & {
  readonly dockerContext: string
  readonly environmentId: string
}

export class ConfigurationError extends Error {}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.+-]*$/
const NAMES = ["dockerContext", "environmentId", "compose.projectName", "nginx.includeName"]
// A bare name is looked up in PATH.
const PROGRAMS = ["nginx.binary", "nginx.command"]
// Where an empty value means something: any control group, or the same path as here.
const MAY_BE_EMPTY = [
  "nginx.cgroup",
  "nginx.configFile",
  "nginx.portfolioVirtualDir",
  "nginx.candidateVirtualDir",
]

// Whatever is not a name is a path, and a relative one would depend on where the operator is.
const checkText = (name: string, value: string): string => {
  if (value === "" && MAY_BE_EMPTY.includes(name)) return value
  if (value === "" || /^\s|\s$|\p{Cc}/u.test(value)) {
    throw new ConfigurationError(`${name} must not be empty nor have spaces around it`)
  }
  const isName = NAME.test(value)
  if (NAMES.includes(name) && !isName) {
    throw new ConfigurationError(`${name} must be a name of letters, digits and . _ + -`)
  }
  // Nginx joins its arguments with spaces in the only place where its process shows them.
  if (name === "nginx.configPath" && /\s/u.test(value)) {
    throw new ConfigurationError(`${name} must not contain spaces`)
  }
  if (!NAMES.includes(name) && !value.startsWith("/") && !(PROGRAMS.includes(name) && isName)) {
    throw new ConfigurationError(`${name} must be an absolute path`)
  }
  return value
}

const merge = (defaults: object, given: unknown, path: string): object => {
  if (typeof given !== "object" || given === null || Array.isArray(given)) {
    throw new ConfigurationError(`${path || "the configuration"} must be an object`)
  }
  const known = defaults as Readonly<Record<string, unknown>>
  for (const key of Object.keys(given)) {
    if (Object.hasOwn(known, key)) continue
    if (path === "nginx." && key === "candidateDir") {
      throw new ConfigurationError(
        "nginx.candidateDir is no longer an option: each operation creates its own directory inside stateDirectory"
      )
    }
    throw new ConfigurationError(`unknown option ${path}${key}`)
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
        if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
          throw new ConfigurationError(`${name} must be a list of strings`)
        }
        // The first word of a command is a program, and the others are its own business.
        const checked = PROGRAMS.includes(name) ? value.slice(0, 1) : value
        for (const entry of checked) checkText(name, entry)
        return [key, value]
      }
      if (typeof fallback === "object") return [key, merge(fallback as object, value, `${name}.`)]
      if (typeof fallback === "number") {
        if (!Number.isInteger(value) || (value as number) <= 0) {
          throw new ConfigurationError(`${name} must be a positive integer`)
        }
        return [key, value]
      }
      if (typeof value !== "string") throw new ConfigurationError(`${name} must be a string`)
      return [key, checkText(name, value)]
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

// The CLI writes its state, its locks and the candidate trees as its own user. Nobody else may be
// able to replace any directory on the way, nor to write inside it.
const existingAncestors = (
  path: string
): { readonly existing: string; readonly missing: boolean } => {
  let current = resolve(path)
  for (;;) {
    let stats
    try {
      stats = lstatSync(current)
    } catch {
      stats = undefined
    }
    if (stats) return { existing: current, missing: current !== resolve(path) }
    const parent = dirname(current)
    if (parent === current) return { existing: current, missing: true }
    current = parent
  }
}

const checkOwnedDirectory = (path: string, label: string, mustExist: boolean): void => {
  const { existing, missing } = existingAncestors(path)
  if (missing && mustExist) {
    throw new ConfigurationError(`${label} must be an existing directory: ${path}`)
  }
  const real = realpathSync(existing)
  const chain: string[] = []
  for (let current = real; ; current = dirname(current)) {
    chain.unshift(current)
    if (current === "/") break
  }
  for (const ancestor of chain) {
    const stats = lstatSync(ancestor)
    if (!stats.isDirectory()) {
      throw new ConfigurationError(`${label} must be a directory: ${ancestor} is not a directory`)
    }
    if (ancestor === real && !missing) {
      if (stats.uid !== process.getuid?.()) {
        throw new ConfigurationError(`${label} must belong to the user running the CLI: ${path}`)
      }
      if ((stats.mode & 0o022) !== 0) {
        throw new ConfigurationError(`${label} must not be writable by group or others: ${path}`)
      }
    } else if ((stats.mode & 0o022) !== 0 && (stats.mode & 0o1000) === 0) {
      throw new ConfigurationError(
        `${label} has an ancestor writable by others without the sticky bit: ${ancestor}`
      )
    }
  }
  if (!missing) {
    const stats = lstatSync(resolve(path))
    if (!stats.isDirectory()) {
      throw new ConfigurationError(`${label} must be a directory: ${path}`)
    }
  }
}

const checkExistingFile = (path: string, label: string): void => {
  if (!path) return
  const stats = statSync(path, { throwIfNoEntry: false })
  if (stats && !stats.isFile()) {
    throw new ConfigurationError(`${label} must be a file: ${path}`)
  }
}

const validatePaths = (config: DeployConfig): void => {
  checkOwnedDirectory(config.stateDirectory, "stateDirectory", false)
  checkOwnedDirectory(config.nginx.portfolioDir, "nginx.portfolioDir", true)
  for (const directory of config.nginx.stagedDirs) {
    const stats = lstatSync(directory, { throwIfNoEntry: false })
    if (stats && !stats.isDirectory()) {
      throw new ConfigurationError(`nginx.stagedDirs must be a directory: ${directory}`)
    }
  }
  const project = config.compose.projectDirectory
  const projectStats = lstatSync(project, { throwIfNoEntry: false })
  if (projectStats && !projectStats.isDirectory()) {
    throw new ConfigurationError(`compose.projectDirectory must be a directory: ${project}`)
  }
  for (const [path, label] of [
    [config.compose.file, "compose.file"],
    [config.compose.envFile, "compose.envFile"],
    [config.nginx.configPath, "nginx.configPath"],
    [config.nginx.configFile, "nginx.configFile"],
    [config.nginx.pidFile, "nginx.pidFile"],
  ] as const) {
    checkExistingFile(path, label)
  }
  if (config.nginx.binary.startsWith("/")) {
    checkExistingFile(config.nginx.binary, "nginx.binary")
  }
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
  const config = parseConfig(content)
  validatePaths(config)
  return config
}
