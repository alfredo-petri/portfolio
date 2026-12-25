// Runs only inside the disposable container of origin-isolation.int.test.ts. Every path lives under
// the anonymous volume mounted at /data; each scenario prints one JSON line with what happened.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  chownSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  directoryIdentity,
  inspectOriginIsolation,
  removeThroughQuarantine,
} from "../filesystem-isolation.ts"
import {
  discardIsolatedOrigin,
  OriginClusterError,
  recoverLegacyOriginIdentity,
  registerIsolatedOrigin,
} from "../origin-isolation.ts"

const REGISTERED_AT = "2026-12-24T10:00:00.000Z"
const DISCARDED_AT = "2027-01-02T10:00:00.000Z"
const CONFIRMED_AT = "2027-01-02T09:00:00.000Z"
const ROOT = "/data"
const ORIGIN_ID = "container-origin"

const clock = (instant: string) => ({ now: async () => new Date(instant) })

const run = (...command: string[]): void => {
  const result = spawnSync(command[0]!, command.slice(1), { encoding: "utf8" })
  if (result.status !== 0) throw new Error(`${command.join(" ")}: ${result.stderr}`)
}
const bind = (source: string, target: string): void => {
  mkdirSync(source, { recursive: true })
  mkdirSync(target, { recursive: true })
  run("mount", "--bind", source, target)
}
const tmpfs = (target: string): void => {
  mkdirSync(target, { recursive: true })
  run("mount", "-t", "tmpfs", "tmpfs", target)
}
const put = (path: string, content: string): void => {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, content)
}

// Byte-for-byte digest of a tree, following mounts but never symbolic links.
const digest = (path: string): string => {
  const hash = createHash("sha256")
  const walk = (current: string, relative: string): void => {
    const stat = lstatSync(current)
    if (stat.isSymbolicLink()) hash.update(`l${relative}\0${readlinkSync(current)}\0`)
    else if (stat.isDirectory()) {
      hash.update(`d${relative}\0`)
      for (const entry of readdirSync(current).sort()) {
        walk(join(current, entry), `${relative}/${entry}`)
      }
    } else {
      hash.update(`f${relative}\0`)
      hash.update(readFileSync(current))
    }
  }
  if (!existsSync(path)) return "missing"
  walk(path, "")
  return hash.digest("hex")
}

type Place = { root: string; origin: string; active: string; state: string }
type Scenario = {
  // Data that exists before any mount.
  prepare?: (place: Place) => void
  // The mount or alias that connects the origin with something it must not reach.
  connect: (place: Place) => void
  // Trees that must survive byte for byte, besides the active directory itself.
  guarded?: (place: Place) => string[]
}

const withPlace = (name: string): Place => {
  const root = join(ROOT, name)
  const place = {
    root,
    origin: join(root, "origin"),
    active: join(root, "active"),
    state: join(root, "state"),
  }
  for (const path of [place.origin, place.active]) mkdirSync(path, { recursive: true })
  put(join(place.origin, "PG_VERSION"), "18")
  return place
}

const scenarios: Record<string, Scenario> = {
  "active-is-bind-of-origin-subdirectory": {
    prepare: ({ origin }) => put(join(origin, "18/docker/base/1/2619"), "active rows"),
    connect: ({ origin, active }) => bind(join(origin, "18/docker"), active),
    guarded: ({ origin }) => [origin],
  },
  "active-mounted-inside-origin": {
    prepare: ({ active }) => put(join(active, "base/1/2619"), "active rows"),
    connect: ({ origin, active }) => bind(active, join(origin, "nested/active")),
    guarded: ({ origin }) => [origin],
  },
  "origin-is-bind-of-active-descendant": {
    prepare: ({ active }) => put(join(active, "base/1/2619"), "active rows"),
    connect: ({ origin, active }) => bind(join(active, "base"), origin),
  },
  "origin-is-bind-of-active": {
    prepare: ({ active }) => put(join(active, "base/1/2619"), "active rows"),
    connect: ({ origin, active }) => bind(active, origin),
  },
  "origin-is-bind-of-active-ancestor": {
    prepare: ({ active }) => put(join(active, "base/1/2619"), "active rows"),
    connect: ({ origin, root }) => {
      run("mount", "--bind", root, origin)
    },
  },
  "active-submount-is-bind-of-origin-subdirectory": {
    prepare: ({ origin, active }) => {
      put(join(active, "base/1/2619"), "active rows")
      put(join(origin, "wal/0001"), "active wal")
    },
    connect: ({ origin, active }) => bind(join(origin, "wal"), join(active, "pg_wal")),
    guarded: ({ origin }) => [origin],
  },
  "active-tablespace-link-into-origin": {
    prepare: ({ origin, active }) => {
      put(join(origin, "tablespace/PG_18/1"), "active tablespace rows")
      mkdirSync(join(active, "pg_tblspc"), { recursive: true })
    },
    connect: ({ origin, active }) =>
      symlinkSync(join(origin, "tablespace"), join(active, "pg_tblspc/16400")),
    guarded: ({ origin }) => [origin],
  },
  "active-tablespace-link-to-bind-of-origin-subdirectory": {
    prepare: ({ origin, active }) => {
      put(join(origin, "tablespace/PG_18/1"), "active tablespace rows")
      mkdirSync(join(active, "pg_tblspc"), { recursive: true })
    },
    connect: ({ origin, active, root }) => {
      bind(join(origin, "tablespace"), join(root, "fast-disk"))
      symlinkSync(join(root, "fast-disk"), join(active, "pg_tblspc/16400"))
    },
    guarded: ({ origin }) => [origin],
  },
  "active-is-overlay-with-layer-inside-origin": {
    prepare: ({ origin, root }) => {
      // Overlay layers need a filesystem that accepts them, so the whole scenario lives in tmpfs.
      void origin
      mkdirSync(join(root, "lower"), { recursive: true })
    },
    connect: ({ origin, active, root }) => {
      tmpfs(join(root, "disk"))
      for (const layer of ["lower", "work"]) mkdirSync(join(root, "disk", layer))
      put(join(root, "disk/origin/upper/base/2619"), "active rows")
      void origin
      run(
        "mount",
        "-t",
        "overlay",
        "overlay",
        "-o",
        `lowerdir=${root}/disk/lower,upperdir=${root}/disk/origin/upper,workdir=${root}/disk/work`,
        active
      )
    },
    guarded: ({ root }) => [join(root, "disk/origin")],
  },
  "active-file-hard-linked-into-origin": {
    prepare: ({ origin, active }) => {
      put(join(active, "base/1/2619"), "active rows")
      mkdirSync(join(origin, "base"), { recursive: true })
    },
    connect: ({ origin, active }) => linkSync(join(active, "base/1/2619"), join(origin, "base/1")),
    guarded: ({ origin }) => [origin],
  },
  "unrelated-mount-inside-origin": {
    prepare: ({ active, root }) => {
      put(join(active, "base/1/2619"), "active rows")
      put(join(root, "elsewhere/important"), "unrelated data")
    },
    connect: ({ origin, root }) => bind(join(root, "elsewhere"), join(origin, "nested/mount")),
    guarded: ({ root, origin }) => [join(root, "elsewhere"), origin],
  },
  "unrelated-file-mounted-inside-origin": {
    prepare: ({ origin, active, root }) => {
      put(join(active, "base/1/2619"), "active rows")
      put(join(root, "elsewhere/important"), "unrelated data")
      put(join(origin, "mounted-file"), "")
    },
    connect: ({ origin, root }) =>
      run("mount", "--bind", join(root, "elsewhere/important"), join(origin, "mounted-file")),
    guarded: ({ root, origin }) => [join(root, "elsewhere"), origin],
  },
  "covered-mount-inside-origin": {
    prepare: ({ active }) => put(join(active, "base/1/2619"), "active rows"),
    connect: ({ origin, active }) => {
      bind(active, join(origin, "nested"))
      tmpfs(join(origin, "nested"))
    },
  },
  "origin-is-a-mount-point": {
    prepare: ({ active, root }) => {
      put(join(active, "base/1/2619"), "active rows")
      put(join(root, "volume/base/1"), "origin rows")
    },
    connect: ({ origin, root }) => bind(join(root, "volume"), origin),
    guarded: ({ root }) => [join(root, "volume")],
  },
  "state-directory-is-bind-of-origin-subdirectory": {
    prepare: ({ active, origin }) => {
      put(join(active, "base/1/2619"), "active rows")
      mkdirSync(join(origin, "state"), { recursive: true })
    },
    connect: ({ origin, state }) => {
      if (existsSync(join(state, "origin.json"))) {
        writeFileSync(join(origin, "state/origin.json"), readFileSync(join(state, "origin.json")), {
          mode: 0o600,
        })
      }
      bind(join(origin, "state"), state)
    },
  },
}

const confirmation = {
  kind: "origin-discard" as const,
  originId: ORIGIN_ID,
  owner: "Synthetic Owner",
  confirmedAt: CONFIRMED_AT,
}
const originOf = (name: string, place: Place): string =>
  name === "active-is-overlay-with-layer-inside-origin"
    ? join(place.root, "disk/origin")
    : place.origin

const guardedDigests = (scenario: Scenario, place: Place): string[] =>
  [place.active, ...(scenario.guarded?.(place) ?? [])].map(digest)

const register = async (name: string, place: Place, withActive = true): Promise<string> => {
  try {
    await registerIsolatedOrigin({
      directory: place.state,
      originId: ORIGIN_ID,
      targetPath: originOf(name, place),
      ...(withActive ? { activeTargetPath: place.active } : {}),
      clock: clock(REGISTERED_AT),
    })
    return "registered"
  } catch (error) {
    return (error as Error).message
  }
}

const stateFile = (place: Place): string => join(place.state, "origin.json")

const results: Array<Record<string, unknown>> = []
for (const [name, scenario] of Object.entries(scenarios)) {
  // The alias already exists at registration.
  const early = withPlace(`${name}-early`)
  scenario.prepare?.(early)
  scenario.connect(early)
  const earlyBefore = guardedDigests(scenario, early)
  const registration = await register(name, early)
  results.push({
    name,
    phase: "register",
    outcome: registration,
    stateWritten: existsSync(stateFile(early)),
    intact: earlyBefore.join() === guardedDigests(scenario, early).join(),
  })

  // The alias appears after registration and before recovery and discard.
  const late = withPlace(`${name}-late`)
  scenario.prepare?.(late)
  const overlay = name === "active-is-overlay-with-layer-inside-origin"
  if (overlay) scenario.connect(late)
  else await register(name, late)
  if (!overlay) scenario.connect(late)
  // The recorded identity always matches the directory now at the path, so the only barrier left
  // is the isolation check. The recovery starts from a legacy state without identity.
  const target = originOf(name, late)
  const stat = lstatSync(target, { bigint: true })
  const base = {
    version: 1,
    originId: ORIGIN_ID,
    targetPath: target,
    switchedAt: REGISTERED_AT,
    discardAfter: "2026-12-31T10:00:00.000Z",
    discardedAt: null,
  }
  mkdirSync(late.state, { recursive: true, mode: 0o700 })
  writeFileSync(stateFile(late), JSON.stringify(base), { mode: 0o600 })
  const lateBefore = guardedDigests(scenario, late)
  const recovery = await recoverLegacyOriginIdentity({
    directory: late.state,
    originId: ORIGIN_ID,
    clock: clock(DISCARDED_AT),
    activeTargetPath: late.active,
    confirmation: { ...confirmation, kind: "origin-identity" },
  })
  results.push({
    name,
    phase: "recover",
    outcome: recovery.recovered ? "recovered" : recovery.reason,
    intact: lateBefore.join() === guardedDigests(scenario, late).join(),
  })
  writeFileSync(
    stateFile(late),
    JSON.stringify({
      ...base,
      targetDev: stat.dev.toString(),
      targetIno: stat.ino.toString(),
      removalStartedAt: null,
    }),
    { mode: 0o600 }
  )
  const discard = await discardIsolatedOrigin({
    directory: late.state,
    originId: ORIGIN_ID,
    clock: clock(DISCARDED_AT),
    activeTargetPath: late.active,
    confirmation,
  })
  results.push({
    name,
    phase: "discard",
    outcome: discard.discarded ? "discarded" : discard.reason,
    intact: lateBefore.join() === guardedDigests(scenario, late).join(),
  })
}

// The ordinary discard, next to unrelated mounts and with a link that points at the active data.
const legitimate = withPlace("legitimate")
put(join(legitimate.active, "base/1/2619"), "active rows")
put(join(legitimate.origin, "base/1/2619"), "origin rows")
symlinkSync(legitimate.active, join(legitimate.origin, "link-to-active"))
tmpfs(join(legitimate.root, "unrelated"))
bind(join(legitimate.active, "base"), join(legitimate.root, "active-alias"))
const activeBefore = digest(legitimate.active)
const registered = await register("legitimate", legitimate)
const discarded = await discardIsolatedOrigin({
  directory: legitimate.state,
  originId: ORIGIN_ID,
  clock: clock(DISCARDED_AT),
  activeTargetPath: legitimate.active,
  confirmation,
})
results.push({
  name: "legitimate",
  phase: "discard",
  outcome: registered === "registered" && discarded.discarded ? "discarded" : registered,
  intact: activeBefore === digest(legitimate.active),
  leftovers: readdirSync(legitimate.root).sort(),
})

// Changes made between the first check and the removal, injected at each step of the quarantine.
type Race = {
  afterRename?: (path: string) => void
  afterVerification?: (path: string) => void
  // Data of the active database that the race exposes to the removal.
  exposed: string
}
const races: Record<string, (place: Place) => Race> = {
  "race-active-bound-from-origin-after-rename": ({ origin, active }) => {
    put(join(origin, "18/docker/base/1/2619"), "active rows")
    return {
      afterRename: (path) => bind(join(path, "18/docker"), active),
      exposed: join(origin, "18/docker"),
    }
  },
  "race-active-mounted-inside-origin-after-rename": ({ origin, active }) => {
    put(join(active, "base/1/2619"), "active rows")
    mkdirSync(join(origin, "nested"), { recursive: true })
    return { afterRename: (path) => bind(active, join(path, "nested")), exposed: active }
  },
  "race-active-linked-to-former-origin-name": ({ origin, active }) => {
    put(join(origin, "tablespace/PG_18/1"), "active tablespace rows")
    return {
      afterRename: () => symlinkSync(join(origin, "tablespace"), join(active, "16400")),
      exposed: join(origin, "tablespace"),
    }
  },
  "race-active-mounted-inside-origin-during-removal": ({ origin, active }) => {
    put(join(active, "base/1/2619"), "active rows")
    mkdirSync(join(origin, "nested"), { recursive: true })
    return { afterVerification: (path) => bind(active, join(path, "nested")), exposed: active }
  },
}
for (const [name, prepare] of Object.entries(races)) {
  const place = withPlace(name)
  const race = prepare(place)
  const quarantinePath = join(place.root, ".portfolio-discard-test")
  const expected = digest(race.exposed)
  let outcome: string
  try {
    const removal = removeThroughQuarantine({
      targetPath: place.origin,
      quarantinePath,
      identity: directoryIdentity(place.origin)!,
      verify: (path) => {
        race.afterRename?.(path)
        const isolation = inspectOriginIsolation({
          targetPath: path,
          formerPath: place.origin,
          activePath: place.active,
          stateDirectory: place.state,
        })
        return isolation === "isolated" ? null : isolation
      },
      onVerified: () => race.afterVerification?.(quarantinePath),
    })
    outcome = removal.removed ? "removed" : removal.refusal
  } catch (error) {
    outcome = (error as Error).name
  }
  results.push({
    name,
    phase: "race",
    outcome,
    originRestored: existsSync(place.origin),
    intact: digest(race.exposed) === expected,
  })
}

// The active database addressed through the root of a process in another mount namespace, while the
// same path of this namespace is an unrelated empty directory.
const magic = withPlace("magic-link")
put(join(magic.origin, "18/docker/base/1/2619"), "active rows")
const other = spawn(
  "unshare",
  [
    "--mount",
    "sh",
    "-c",
    'mount --bind "$1" "$2" && echo ready && exec sleep 60',
    "sh",
    join(magic.origin, "18/docker"),
    magic.active,
  ],
  { stdio: ["ignore", "pipe", "inherit"] }
)
await new Promise((ready) => other.stdout.once("data", ready))
results.push({
  name: "active-through-another-process-root",
  phase: "discard",
  outcome: inspectOriginIsolation({
    targetPath: magic.origin,
    activePath: `/proc/${other.pid}/root${magic.active}`,
    stateDirectory: magic.state,
  }),
  intact: true,
})
other.kill("SIGKILL")

// A container that still uses the origin has its own mount table.
const foreign = withPlace("foreign-namespace")
put(join(foreign.active, "base/1/2619"), "active rows")
put(join(foreign.origin, "18/docker/base/1/2619"), "rows in use elsewhere")
await register("foreign-namespace", foreign)
const container = spawn(
  "unshare",
  [
    "--mount",
    "sh",
    "-c",
    'mount --bind "$1" /mnt && echo ready && exec sleep 60',
    "sh",
    join(foreign.origin, "18"),
  ],
  { stdio: ["ignore", "pipe", "inherit"] }
)
await new Promise((ready) => container.stdout.once("data", ready))
const foreignBefore = digest(foreign.origin)
const foreignDiscard = await discardIsolatedOrigin({
  directory: foreign.state,
  originId: ORIGIN_ID,
  clock: clock(DISCARDED_AT),
  activeTargetPath: foreign.active,
  confirmation,
})
results.push({
  name: "origin-mounted-in-another-namespace",
  phase: "discard",
  outcome: foreignDiscard.discarded ? "discarded" : foreignDiscard.reason,
  intact: foreignBefore === digest(foreign.origin),
})
container.kill("SIGKILL")

// Official PostgreSQL 18 layout: the volume holds <version>/docker, and only the last directory
// belongs to the server user.
const POSTGRES_UID = 999
const postgresBinary = (name: string): string => `/usr/lib/postgresql/18/bin/${name}`
const asPostgres = (...command: string[]): void => run("gosu", "postgres", ...command)
const createCluster = (dataDirectory: string): void => {
  mkdirSync(dataDirectory, { recursive: true })
  chownSync(dataDirectory, POSTGRES_UID, POSTGRES_UID)
  chmodSync(dataDirectory, 0o700)
  asPostgres(postgresBinary("initdb"), "-D", dataDirectory, "--auth=trust")
}
const startCluster = (dataDirectory: string): void =>
  asPostgres(
    postgresBinary("pg_ctl"),
    ...["-D", dataDirectory, "-w", "-l", "/tmp/server.log"],
    ...["-o", `-c listen_addresses='' -c unix_socket_directories='${dataDirectory}'`, "start"]
  )
const stopCluster = (dataDirectory: string): void =>
  asPostgres(postgresBinary("pg_ctl"), "-D", dataDirectory, "-w", "-m", "fast", "stop")
const systemIdentifier = (dataDirectory: string): string =>
  readFileSync(join(dataDirectory, "global/pg_control")).readBigUInt64LE().toString()

const layout = withPlace("official-layout")
const originData = join(layout.origin, "18/docker")
const activeData = join(layout.active, "18/docker")
createCluster(originData)
createCluster(activeData)
startCluster(activeData)
const activeId = systemIdentifier(activeData)
const originId = systemIdentifier(originData)
const layoutBase = {
  directory: layout.state,
  originId: ORIGIN_ID,
  clock: clock(DISCARDED_AT),
  activeTargetPath: layout.active,
  activeSystemIdentifier: activeId,
}
const attempt = async (
  name: string,
  overrides: Partial<Parameters<typeof discardIsolatedOrigin>[0]> = {},
  // A running server writes to its own files, so only the version file is compared.
  watched = originData
): Promise<void> => {
  const before = digest(watched)
  const result = await discardIsolatedOrigin({ ...layoutBase, confirmation, ...overrides })
  results.push({
    name,
    phase: "discard",
    outcome: result.discarded ? "discarded" : result.reason,
    intact: before === digest(watched),
  })
}
const registerLayout = async (
  name: string,
  targetPath: string,
  overrides: Partial<Parameters<typeof registerIsolatedOrigin>[0]> = {}
): Promise<void> => {
  let outcome = "registered"
  try {
    await registerIsolatedOrigin({
      ...layoutBase,
      targetPath,
      clock: clock(REGISTERED_AT),
      ...overrides,
    })
  } catch (error) {
    outcome = error instanceof OriginClusterError ? error.reason : (error as Error).message
  }
  results.push({
    name,
    phase: "register",
    outcome,
    stateWritten: existsSync(stateFile(layout)),
    intact: true,
  })
}

// Both paths swapped by the operator, with the active server running and without its lock file.
const swapped = {
  directory: join(layout.root, "swapped-state"),
  activeTargetPath: layout.origin,
}
await registerLayout("swapped-paths-running", activeData, swapped)
const lockFile = join(activeData, "postmaster.pid")
const lockContent = readFileSync(lockFile)
unlinkSync(lockFile)
await registerLayout("swapped-paths-without-lock-file", activeData, swapped)
writeFileSync(lockFile, lockContent, { mode: 0o600 })
chownSync(lockFile, POSTGRES_UID, POSTGRES_UID)

await registerLayout("official-layout", originData)

startCluster(originData)
await attempt("origin-server-running", {}, join(originData, "PG_VERSION"))
stopCluster(originData)
writeFileSync(join(originData, "postmaster.pid"), "1\n")
await attempt("origin-server-killed")
unlinkSync(join(originData, "postmaster.pid"))

// Another container mounts the volume that contains the data directory.
const volumeUser = spawn(
  "unshare",
  [
    "--mount",
    "sh",
    "-c",
    'mount --bind "$1" /mnt && umount -l /data && echo ready && exec sleep 60',
    "sh",
    layout.origin,
  ],
  { stdio: ["ignore", "pipe", "inherit"] }
)
await new Promise((ready) => volumeUser.stdout.once("data", ready))
await attempt("origin-volume-mounted-elsewhere")
await registerLayout("volume-mounted-elsewhere", originData, {
  directory: join(layout.root, "other-state"),
})
volumeUser.kill("SIGKILL")
await new Promise((ended) => volumeUser.once("exit", ended))

await attempt("active-path-of-another-cluster", { activeSystemIdentifier: "1" })
await attempt("origin-is-the-connected-cluster", { activeSystemIdentifier: originId })
stopCluster(activeData)
await attempt("active-server-not-visible")
startCluster(activeData)

// The same discard, run by a job with other privileges.
const job = (name: string, ...privileges: string[]): void => {
  const before = digest(originData)
  const child = spawnSync(
    "setpriv",
    [
      ...privileges,
      process.execPath,
      ...process.execArgv,
      fileURLToPath(new URL("./discard-job.ts", import.meta.url)),
      JSON.stringify({ ...layoutBase, clock: undefined, now: DISCARDED_AT, confirmation }),
    ],
    { encoding: "utf8" }
  )
  results.push({
    name,
    phase: "discard",
    outcome: child.stdout.trim() || child.stderr,
    intact: before === digest(originData),
    leftovers: existsSync(join(layout.origin, "18")) ? readdirSync(join(layout.origin, "18")) : [],
  })
}
// The state must be readable by the job, so only the privileges over the origin are at stake.
chownSync(layout.state, POSTGRES_UID, POSTGRES_UID)
for (const name of readdirSync(layout.state)) {
  chownSync(join(layout.state, name), POSTGRES_UID, POSTGRES_UID)
}
job("job-as-server-user", "--reuid=999", "--regid=999", "--clear-groups")
// With the parent directory granted, a file of root in a sticky directory still cannot be removed.
chownSync(join(layout.origin, "18"), POSTGRES_UID, POSTGRES_UID)
const sticky = join(originData, "sticky")
mkdirSync(sticky)
chmodSync(sticky, 0o1777)
put(join(sticky, "file"), "owned by root")
job("job-as-server-user-with-sticky-directory", "--reuid=999", "--regid=999", "--clear-groups")
rmSync(sticky, { recursive: true })
chownSync(join(layout.origin, "18"), 0, 0)
// Only a rootful daemon may set the immutable attribute.
const immutable = join(originData, "PG_VERSION")
if (spawnSync("chattr", ["+i", immutable]).status === 0) {
  await attempt("immutable-file")
  run("chattr", "-i", immutable)
}
for (const path of [layout.state, ...readdirSync(layout.state).map((n) => join(layout.state, n))]) {
  chownSync(path, 0, 0)
}
job("job-as-root-without-capabilities", "--bounding-set=-all", "--inh-caps=-all")
job(
  "job-with-minimal-capabilities",
  "--bounding-set=-all,+dac_override,+sys_ptrace",
  "--inh-caps=-all"
)
stopCluster(activeData)

for (const result of results) console.log(JSON.stringify(result))
