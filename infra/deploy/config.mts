// Configuration of the operator CLI: one JSON file on the host, whose defaults are the paths of
// production. The Docker context and the environment have no default, so that running the CLI on
// another machine never reaches a daemon by accident.
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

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
    if (!Object.hasOwn(known, key)) throw new ConfigurationError(`unknown option ${path}${key}`)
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

// Never the candidate directory, nor above or below it.
const SYSTEM_TREES =
  "/bin /boot /dev /etc /lib /lib32 /lib64 /proc /root /sbin /sys /usr /var/lib/docker /var/log".split(
    " "
  )
// Directories of other things, which may have it somewhere below.
const SHARED = ["/home", "/media", "/mnt", "/opt", "/run", "/srv", "/tmp", "/var", "/var/lib"]

// Where a path leads, also when its last part does not exist yet.
const realPath = (path: string): string => {
  try {
    return realpathSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path === "/") throw error
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return realPath(resolve(dirname(path), readlinkSync(path)))
    }
    return join(realPath(dirname(path)), basename(path))
  }
}

const contains = (outer: string, inner: string): boolean =>
  inner === outer || inner.startsWith(outer === "/" ? outer : `${outer}/`)

// The CLI writes and clears this directory as root. Both the path as it is written and the place
// where its links lead count, because removing a link breaks what goes through it.
const checkCandidate = ({ stateDirectory, compose, nginx }: DeployConfig, file: string): void => {
  const refuse = (reason: string): never => {
    throw new ConfigurationError(`nginx.candidateDir must ${reason}`)
  }
  if (nginx.candidateDir.split("/").includes("..")) refuse("not contain ..")
  const forms = (path: string): readonly string[] => {
    try {
      return [resolve(path), realPath(resolve(path))]
    } catch (error) {
      return refuse(`be checked against ${path}: ${(error as NodeJS.ErrnoException).code}`)
    }
  }
  const candidate = forms(nginx.candidateDir)
  const meets = (path: string, relation: (candidate: string, other: string) => boolean) =>
    candidate.some((own) => forms(path).some((other) => relation(own, other)))
  const used = [
    ...[file, stateDirectory, ...SYSTEM_TREES],
    ...[compose.file, compose.projectDirectory, compose.envFile],
    ...[nginx.portfolioDir, join(nginx.portfolioDir, nginx.includeName), ...nginx.stagedDirs],
    ...[nginx.configPath, nginx.configFile, nginx.pidFile].filter(Boolean),
  ]
  for (const path of used) {
    if (meets(path, (own, other) => contains(own, other) || contains(other, own))) {
      refuse(`not be, hold or lie in ${path}`)
    }
  }
  for (const path of SHARED) if (meets(path, contains)) refuse(`not be or hold ${path}`)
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
  checkCandidate(config, path)
  return config
}
