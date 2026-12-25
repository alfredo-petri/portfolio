// Runs only inside the disposable container of origin-isolation.int.test.ts. Every path lives under
// the anonymous volume mounted at /data; each scenario prints one JSON line with what happened.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import {
  directoryIdentity,
  inspectOriginIsolation,
  removeThroughQuarantine,
} from "../filesystem-isolation.ts"
import {
  discardIsolatedOrigin,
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

for (const result of results) console.log(JSON.stringify(result))
