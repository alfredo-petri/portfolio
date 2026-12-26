// Configuration of the operator CLI: one JSON file on the host, whose defaults are the paths of
// production. The Docker context and the environment have no default, so that running the CLI on
// another machine never reaches a daemon by accident.
import { lstatSync, readFileSync, readlinkSync, statSync, type Stats } from "node:fs"
import { join, resolve } from "node:path"

const DEFAULTS = {
  stateDirectory: "/var/lib/portfolio/deploy/state",
  compose: {
    file: "/opt/portfolio/infra/compose/compose.production.yml",
    projectDirectory: "/opt/portfolio",
    projectName: "portfolio",
    envFile: "/etc/portfolio/portfolio.env",
    // The variables of SigNoz, which the same Compose file needs. It wins over envFile and may be
    // absent, as in the units.
    signozEnvFile: "/etc/portfolio/signoz.env",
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

// Undefined only when nothing has that name. Any other failure leaves the path unknown.
const examine = <T,>(label: string, path: string, read: (path: string) => T): T | undefined => {
  try {
    return read(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error"
    if (code === "ENOENT") return undefined
    throw new ConfigurationError(`${label} cannot be examined: ${path}: ${code}`)
  }
}

const isShared = ({ mode }: Stats): boolean => (mode & 0o022) !== 0

const modeOf = ({ mode }: Stats): string => (mode & 0o7777).toString(8).padStart(4, "0")

// The limit of the kernel.
const MAX_LINKS = 40

type Entry = { readonly path: string; readonly stats: Stats }
type Step = { readonly name: string; readonly link?: string }

const stepsOf = (path: string, link?: string): readonly Step[] =>
  path
    .split("/")
    .filter((name) => name !== "" && name !== ".")
    .map((name) => (link === undefined ? { name } : { name, link }))

// Follows the path as the kernel does, one name at a time, and refuses it when a user other than root
// and the one running the CLI could make it lead somewhere else, now or after this check. An entry
// can be replaced by its owner, by the owner of its directory and, without the sticky bit, by whoever
// writes in that directory. So every entry on the way counts, links and their directories included.
// Returns what is at the end, by its real path, or undefined when it does not exist and only those two
// can create it. A refusal also stops the repairs, so it says which entry to fix and why.
const checkTrustedPath = (path: string, label: string): Entry | undefined => {
  const refuse = (reason: string) => new ConfigurationError(`${label} ${reason}`)
  // After a link it means one place to the kernel and another one to join().
  if (path.split("/").includes("..")) throw refuse(`must not contain ..: ${path}`)
  const lstat = (entry: string): Stats | undefined => {
    const stats = examine(label, entry, (name) => lstatSync(name))
    if (stats && stats.uid !== 0 && stats.uid !== process.getuid?.()) {
      throw refuse(`cannot be trusted: ${entry} belongs to another user (uid ${stats.uid})`)
    }
    return stats
  }
  let current = "/"
  let stats = lstat(current)
  let links = 0
  let pending = stepsOf(path)
  for (let step = pending[0]; step; step = pending[0]) {
    if (!stats?.isDirectory()) throw refuse(`must be a directory at ${current}: ${path}`)
    const shared = isShared(stats)
    if (shared && (stats.mode & 0o1000) === 0) {
      throw refuse(
        `cannot be trusted: ${current} is writable by group or others without the sticky bit (mode ${modeOf(stats)})`
      )
    }
    pending = pending.slice(1)
    const entry = join(current, step.name)
    const next = lstat(entry)
    if (!next) {
      if (step.link !== undefined) throw refuse(`goes through a broken link: ${step.link}`)
      if (shared) throw refuse(`cannot be trusted: ${entry} could be created by another user`)
      return undefined
    }
    if (next.isSymbolicLink()) {
      if (++links > MAX_LINKS) throw refuse(`goes through too many links: ${path}`)
      const target = examine(label, entry, (name) => readlinkSync(name))
      if (target === undefined) throw refuse(`goes through a broken link: ${entry}`)
      pending = [...stepsOf(target, entry), ...pending]
      if (!target.startsWith("/")) continue
      current = "/"
      stats = lstat(current)
    } else {
      current = entry
      stats = next
    }
  }
  return stats && { path: current, stats }
}

const refuseShared = ({ path, stats }: Entry, label: string): void => {
  if (!isShared(stats)) return
  throw new ConfigurationError(
    `${label} must not be writable by group or others: ${path} has mode ${modeOf(stats)}`
  )
}

// The CLI writes its state, its locks and the candidate trees here, and its state authorizes it to
// stop and remove containers.
const checkOwnedDirectory = (path: string, label: string, mustExist: boolean): void => {
  const entry = checkTrustedPath(path, label)
  if (!entry) {
    if (mustExist) throw new ConfigurationError(`${label} must be an existing directory: ${path}`)
    return
  }
  if (!entry.stats.isDirectory() || lstatSync(resolve(path)).isSymbolicLink()) {
    throw new ConfigurationError(`${label} must be a directory: ${path}`)
  }
  if (entry.stats.uid !== process.getuid?.()) {
    throw new ConfigurationError(`${label} must belong to the user running the CLI: ${path}`)
  }
  refuseShared(entry, label)
}

// A file that decides what runs, in the containers or as the user of the CLI. One that does not exist is reported by whoever needs it.
const checkTrustedFile = (path: string, label: string): void => {
  const entry = checkTrustedPath(path, label)
  if (!entry) return
  if (!entry.stats.isFile()) throw new ConfigurationError(`${label} must be a file: ${path}`)
  refuseShared(entry, label)
}

const checkExistingFile = (path: string, label: string): void => {
  const stats = examine(label, path, (name) => statSync(name))
  if (stats && !stats.isFile()) {
    throw new ConfigurationError(`${label} must be a file: ${path}`)
  }
}

// False when it does not exist.
const checkExistingDirectory = (path: string, label: string): boolean => {
  const stats = examine(label, path, (name) => lstatSync(name))
  if (stats && !stats.isDirectory()) {
    throw new ConfigurationError(`${label} must be a directory: ${path}`)
  }
  return stats !== undefined
}

// Not every Nginx has both of the default directories, so an absent one is left out. One that the
// operator named must be there: a promotion copies it after the new container has started.
const existingStagedDirs = (directories: readonly string[]): readonly string[] =>
  directories.filter((directory) => {
    if (checkExistingDirectory(directory, "nginx.stagedDirs")) return true
    if (directories === DEFAULTS.nginx.stagedDirs) return false
    throw new ConfigurationError(`nginx.stagedDirs must be an existing directory: ${directory}`)
  })

const validatePaths = (config: DeployConfig): DeployConfig => {
  checkOwnedDirectory(config.stateDirectory, "stateDirectory", false)
  checkOwnedDirectory(config.nginx.portfolioDir, "nginx.portfolioDir", true)
  checkTrustedFile(config.compose.file, "compose.file")
  checkTrustedFile(config.compose.envFile, "compose.envFile")
  checkTrustedFile(config.compose.signozEnvFile, "compose.signozEnvFile")
  // A bare name is looked up in PATH, and what a program receives as arguments is its own business.
  for (const [program, label] of [
    [config.nginx.binary, "nginx.binary"],
    [config.nginx.command[0], "nginx.command"],
  ] as const) {
    if (program?.startsWith("/")) checkTrustedFile(program, label)
  }
  const stagedDirs = existingStagedDirs(config.nginx.stagedDirs)
  checkExistingDirectory(config.compose.projectDirectory, "compose.projectDirectory")
  checkExistingFile(config.nginx.pidFile, "nginx.pidFile")
  // The main configuration may load code into `nginx -t`. With commands that run elsewhere and a
  // configFile to read here, configPath is a path of that other place and means nothing here.
  const { command, configPath, configFile } = config.nginx
  if (configFile) checkTrustedFile(configFile, "nginx.configFile")
  if (!configFile || command.length === 0) checkTrustedFile(configPath, "nginx.configPath")
  return { ...config, nginx: { ...config.nginx, stagedDirs } }
}

export const readConfig = (given: string): DeployConfig => {
  // The path that is read must be the one that was checked.
  const path = resolve(given)
  checkTrustedFile(path, "the configuration file")
  let content: string
  try {
    content = readFileSync(path, "utf8")
  } catch (error) {
    throw new ConfigurationError(
      `cannot read ${path}: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`
    )
  }
  return validatePaths(parseConfig(content))
}
