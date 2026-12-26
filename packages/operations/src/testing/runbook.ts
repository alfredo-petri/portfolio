import { spawn } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"

import { COMMANDS, commandOf, type CommandInputs } from "./command-inputs.ts"
import { EXPECTED_RUNBOOK, HAZARDS, type ExpectedStep, type Hazard } from "./runbook-expected.ts"

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url))
const START = "### Roteiro de restauração e descarte da origem (P3x)"

export type Runbook = { sh: string[]; json: string[]; dotenv: string[]; text: string }

export const readRunbook = (guide: string): Runbook => {
  const start = guide.indexOf(START)
  if (start < 0) throw new Error("the guide has no restoration runbook")
  const next = guide.indexOf("\n### ", start + START.length)
  const text = guide.slice(start, next < 0 ? undefined : next)
  const blocks = [...text.matchAll(/```(\w*)\n([\s\S]*?)```/g)]
  const of = (language: string): string[] =>
    blocks.filter(([, found]) => found === language).map(([, , body]) => body!)
  return { sh: of("sh"), json: of("json"), dotenv: of("dotenv"), text }
}

// Files that the operator writes from the dotenv blocks, in the order of the guide.
export const ENV_FILES = [
  "r2",
  "restore",
  "pg",
  "provision",
  "target",
  "migration",
  "owner",
  "portfolio",
  "origin",
] as const

// What the operator fills in. A placeholder that is not here fails the check, so a new one is
// noticed. The values only need the right shape.
const PLACEHOLDERS: Record<string, string> = {
  "<imagem operations por digest>": "ops-image",
  "<imagem api por digest>": "api-image",
  "<daily/AAAA-MM-DD>": "daily/2026-12-25",
  "<erasures/key ou hold/key>": "erasures/20260101T000000000Z-key",
  "<código>": "0123456789ab",
}

// Paths of the host, moved into the temporary directory of each run. The variable stays in the text,
// so a copy of the directory works in another place.
const HOST_PATHS = {
  "/var/lib/portfolio/restoration/2026-12-25": "$RUNBOOK_ROOT/work",
  "/run/portfolio-restore": "$RUNBOOK_ROOT/keys",
  "/var/lib/portfolio/origins": "$RUNBOOK_ROOT/origins",
  "/etc/systemd/system": "$RUNBOOK_ROOT/units",
  "/etc/portfolio": "$RUNBOOK_ROOT/etc",
}

// Stands for Docker, systemd and the mounts, and writes down every call. It keeps the state that the
// guide depends on: which containers exist and on which volume, the mode of the origin and the unit.
// Like the real one, systemd only sees a change of the unit files after it reads them again, refuses
// to mask over a file, and only starts a stack whose PostgreSQL can read its volume.
const STUB = `#!/usr/bin/env bash
root=$RUNBOOK_ROOT state=$RUNBOOK_ROOT/state name=\${0##*/} line=" $* " last=\${!#}
unit=$root/units/portfolio.service
{ printf '%s\\0' "$name" "$@"; printf '\\1'
  previous=
  for arg in "$@"; do
    [ "$previous" != --env-file ] || { [ ! -r "$arg" ] || printf '%s\\n' "$(<"$arg")"; }
    previous=$arg
  done; printf '\\2'; } >> "$root/calls"
has() { [ -e "$state/$1" ]; }
get() { printf '%s\\n' "$(<"$state/$1")"; }
filter() { [[ $line =~ $1([^\ ]+) ]] && printf %s "\${BASH_REMATCH[1]}"; }
active() { local v; ! has ignores-volume || { echo portfolio_postgres-data; return; }; v=$(grep -s ^PORTFOLIO_POSTGRES_VOLUME= "$root/etc/portfolio.env"); v=\${v#*=}
  echo "\${v:-portfolio_postgres-data}"; }
reload() { if [ -L "$unit" ]; then echo masked; elif [ -f "$unit" ]; then echo loaded
  else echo not-found; fi > "$state/unit"; }
[ "$name $1" != "docker --context" ] || name="docker $3"
case $name in
  "docker compose") [[ $line != *" config "* ]] || echo "    name: $(active)" ;;
  "docker ps")
    volume=$(filter volume=) service=$(filter service=)
    if [ -n "$service" ]; then
      has "service-$service" || exit 0
      [[ $line != *health=healthy* ]] || ! has "unhealthy-$service" || exit 0
      [ -z "$volume" ] || [ "$volume" = "$(get "service-$service")" ] || exit 0
      echo "id-$service"
    else
      for file in "$state"/service-postgres "$state"/container-*; do
        [ ! -e "$file" ] || [ "$(<"$file")" != "$volume" ] || echo "id-\${file##*/}"
      done
    fi ;;
  "docker rm")
    case $last in
      id-*) rm "$state/service-\${last#id-}" ;;
      *) rm "$state/container-$last" ;;
    esac ;;
  "docker volume")
    case $4 in
      inspect) for volume in "\${@:5}"; do has "volume-$volume" || exit 1; done ;;
      create) : > "$state/volume-$last" ;;
      rm) ! has stuck-volume && rm "$state/volume-$last" ;;
      ls) ! has "volume-$(filter 'name=\\^' | tr -d '$')" || echo volume ;;
    esac ;;
  "docker network")
    case $4 in
      create) : > "$state/network-$last" ;;
      rm) rm "$state/network-$last" ;;
    esac ;;
  "docker run")
    previous=
    for arg in "$@"; do
      [ "$previous" != --env-file ] || [ -r "$arg" ] || exit 125
      previous=$arg
    done
    case $line in
      *" -d "*) volume=$(filter '-v ') && echo "\${volume%%:*}" > "$state/container-$(filter '--name ')" ;;
      *"stat -c %a /origin"*)
        [ -z "$last" ] || has stuck-mode || echo "$last" > "$state/origin-mode"
        get origin-mode ;;
      *PG_VERSION*) [ "$(get origin-mode)" = 0 ] ;;
      *"--entrypoint find "*) # What the discard left, filtered by the real find.
        ! has find-fails || exit 1
        while [ "$#" -gt 0 ] && [ "$1" != /origin ]; do shift; done
        [ "$#" -gt 0 ] || exit 1
        args=("\${@/#\\/origin/$state/origin}")
        find "\${args[@]}" | sed "s|^$state/|/|" ;;
      *"isolated-origin.js status"*) ! has status-fails ;;
    esac ;;
  systemctl)
    case $1 in
      show) get unit ;;
      mask) [ ! -f "$unit" ] && ln -sf /dev/null "$unit" && rm -f "$state/enabled" && reload ;;
      unmask) [ ! -L "$unit" ] || rm "$unit"; reload ;;
      daemon-reload) reload ;;
      enable) [ "$(get unit)" = loaded ] && : > "$state/enabled" ;;
      reload-or-restart)
        [ "$(get unit)" = loaded ] || exit 1
        volume=$(active)
        [ "$volume" != portfolio_postgres-data ] || [ "$(get origin-mode)" != 0 ] || exit 1
        ! has start-fails || exit 1
        for service in postgres api-a api-b worker web-a web-b rum-a rum-b; do
          echo "$volume" > "$state/service-$service"
        done ;;
    esac ;;
  findmnt) if has keys-on-disk; then echo "tmpfs rw,mode=0700"; else echo "ramfs rw,mode=0700"; fi ;;
  "docker exec") [ "$4" != portfolio-restored ] || has ready || { : > "$state/ready"; exit 1; } ;;
  mountpoint) exit 1 ;;
  mount) [ -d "$last" ] ;;
  chown) for path in "\${@:2}"; do [ -e "$path" ] || exit 1; done ;;
  umount) ! has stuck-keys || exit 1; rm -rf "\${1:?}"/* ;;
esac
`
const STUBBED = ["docker", "systemctl", "findmnt", "mountpoint", "mount", "umount", "chown"]

export type Call = { block: number; name: string; args: string[]; env: Record<string, string> }
export type Outcome = {
  status: number | null
  stdout: string
  stderr: string
  calls: Call[]
  // Marks of the host after the run, to check what the calls alone do not show.
  state: Record<string, string>
  // What the run created, removed (null) or gave another permission.
  files: Record<string, string | null>
}

// A host that ran the guide up to some block. Every run works on a copy of it.
export type Host = { root: string }
const removed = (root: string): void => rmSync(root, { recursive: true, force: true })

const SERVICES = ["postgres", "api-a", "api-b", "worker", "web-a", "web-b", "rum-a", "rum-b"]
const OLD_VOLUME = "portfolio_postgres-data"

export const createHost = (): Host => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-runbook-"))
  for (const name of ["bin", "home", "state", "etc", "units", "state/origin/18"]) {
    mkdirSync(join(root, name), { recursive: true })
  }
  for (const name of STUBBED) {
    writeFileSync(join(root, "bin", name), STUB)
    chmodSync(join(root, "bin", name), 0o700)
  }
  const files: Record<string, string> = {
    "state/unit": "loaded\n",
    "state/enabled": "",
    "state/origin-mode": "1777\n",
    [`state/volume-${OLD_VOLUME}`]: "",
    "state/origin/.portfolio-database.lock": "container 0123456789ab\n",
    "units/portfolio.service": "unit\n",
    "etc/portfolio.env": "",
    calls: "",
    // Everything that this job has on the host, to see what reaches the others.
    "etc/erasure-export.env": [
      ...["DATABASE_URL", "PORTFOLIO_AGE_RECIPIENT", "PORTFOLIO_SIGNING_PRIVATE_KEY"],
      ...["PORTFOLIO_SIGNING_KEY_REF", "PORTFOLIO_R2_ENDPOINT", "PORTFOLIO_R2_BUCKET"],
      ...["PORTFOLIO_R2_ACCESS_KEY_ID", "PORTFOLIO_R2_SECRET_ACCESS_KEY"],
    ]
      .map((name) => `${name}=x\n`)
      .join(""),
  }
  for (const service of SERVICES) files[`state/service-${service}`] = `${OLD_VOLUME}\n`
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content)
  return { root }
}
export const copyHost = ({ root }: Host): Host => {
  const copy = mkdtempSync(join(tmpdir(), "portfolio-runbook-"))
  cpSync(root, copy, { recursive: true, verbatimSymlinks: true })
  return { root: copy }
}
export const dropHost = ({ root }: Host): void => removed(root)

// What the operator writes by hand before a step, with the permission of an ordinary editor.
const writeFiles = ({ root }: Host, runbook: Runbook, names: readonly string[]): void => {
  for (const name of names) {
    const index = (ENV_FILES as readonly string[]).indexOf(name.replace(/\.env$/, ""))
    const directory =
      name === "portfolio.env"
        ? "etc"
        : ["origin.env", "audit.jsonl"].includes(name)
          ? "origins/origin-2026-12-25"
          : "keys"
    const file = join(root, directory, name)
    rmSync(file, { force: true })
    writeFileSync(file, index < 0 ? "{}\n" : (runbook.dotenv[index] ?? ""), { mode: 0o644 })
  }
}

// Files and directories that the guide creates, with their permission.
const treeOf = (root: string): Record<string, string> => {
  const tree: Record<string, string> = {}
  const add = (path: string, name: string): void => {
    if (!existsSync(path)) return
    const stat = statSync(path)
    tree[name] = (stat.mode & 0o777).toString(8)
    if (!stat.isDirectory()) return
    for (const entry of readdirSync(path)) add(join(path, entry), `${name}/${entry}`)
  }
  add(join(root, "home", "portfolio-restore.sh"), "SCRIPT")
  for (const name of ["work", "keys", "origins"]) add(join(root, name), name.toUpperCase())
  return tree
}

const MARKS = ["unit", "enabled", "origin-mode", "service-postgres"] as const

// `strict` stops at the first command that fails. The shell of the operator goes on.
export const runScript = async (
  { root }: Host,
  script: string,
  { block = 0, strict = true } = {}
): Promise<Outcome> => {
  const before = treeOf(root)
  writeFileSync(join(root, "calls"), "")
  let text = script
  for (const [from, to] of Object.entries({ ...PLACEHOLDERS, ...HOST_PATHS })) {
    text = text.replaceAll(from, to)
  }
  const child = spawn("bash", [strict ? "-eu" : "-u", "-c", text], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
    env: {
      PATH: `${join(root, "bin")}:/usr/local/bin:/usr/bin:/bin`,
      HOME: join(root, "home"),
      RUNBOOK_ROOT: root,
      TZ: "Asia/Tokyo",
    },
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve))
  const named = (value: string): string =>
    value
      .replaceAll(`${root}/work`, "WORK")
      .replaceAll(`${root}/keys`, "KEYS")
      .replaceAll(`${root}/origins`, "ORIGINS")
      .replaceAll(`${root}/`, "")
  const calls = readFileSync(join(root, "calls"), "utf8")
    .split("\u0002")
    .slice(0, -1)
    .map((record) => {
      const [head, variables] = record.split("\u0001") as [string, string]
      const [name, ...args] = head.split("\0").slice(0, -1).map(named)
      const env = Object.fromEntries(
        variables
          .split("\n")
          .filter((line) => line.includes("="))
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
      )
      return { block, name: name!, args, env }
    })
  const state: Record<string, string> = {}
  for (const mark of MARKS) {
    const file = join(root, "state", mark)
    state[mark] = existsSync(file) ? readFileSync(file, "utf8").trim() || "yes" : "no"
  }
  const tree = treeOf(root)
  const files = Object.fromEntries(
    [...new Set([...Object.keys(before), ...Object.keys(tree)])]
      .filter((path) => before[path] !== tree[path])
      .map((path) => [path, tree[path] ?? null])
  )
  return { status, stdout: named(stdout), stderr: named(stderr), calls, state, files }
}

// --- the calls as fields -------------------------------------------------------------------------

export type Run = {
  image: string
  command: string[]
  network: string
  // Where it appears, what it is and how: `/restore/state` -> `WORK/state rw`.
  mounts: Record<string, string>
  env: string[]
  user: string
  // Everything else, in alphabetical order: Docker does not care about it.
  options: string[]
}
export type Step = { run: Run } | { call: string }

const FLAGS = new Set(["--rm", "--init", "--read-only", "-d"])
export const stepOf = ({ name, args }: Call): Step => {
  const [context, value, verb] = args
  if (name !== "docker" || context !== "--context" || value !== "default" || verb !== "run") {
    return { call: [name, ...args].join(" ").replace("docker --context default ", "docker ") }
  }
  const run: Run = {
    ...{ image: "", command: [], network: "default", mounts: {}, env: [], user: "image" },
    options: [],
  }
  for (let index = 3; index < args.length; index += 1) {
    const arg = args[index]!
    if (!arg.startsWith("-")) {
      run.image = arg
      run.command = args.slice(index + 1)
      break
    }
    if (FLAGS.has(arg)) {
      run.options.push(arg)
      continue
    }
    const given = args[(index += 1)] ?? ""
    if (arg === "--network") run.network = given
    else if (arg === "--user") run.user = given
    else if (arg === "--env-file") run.env.push(given)
    else if (arg === "-v") {
      const [source, target, mode = "rw"] = given.split(":")
      run.mounts[target!] = `${source} ${mode}`
    } else if (arg === "--mount") {
      const fields = Object.fromEntries(given.split(",").map((field) => field.split("=")))
      const mode = Object.hasOwn(fields, "readonly") ? "ro" : "rw"
      run.mounts[String(fields.dst)] = `${fields.src} ${mode}${fields.type === "bind" ? "" : "?"}`
    } else run.options.push(`${arg} ${given}`)
  }
  run.options.sort()
  run.env.sort()
  return { run }
}

const SECRET = /PASSWORD|SECRET|PRIVATE|ACCESS_KEY|DATABASE_\w*URL|DATABASE_URL/

type Mounts = Map<string, "ro" | "rw">
const mountsOf = (args: readonly string[]): Mounts => {
  const mounts: Mounts = new Map()
  args.forEach((arg, index) => {
    const value = args[index + 1] ?? ""
    if (arg === "--mount") {
      const target = /(?:^|,)dst=([^,]+)/.exec(value)?.[1] ?? value
      mounts.set(target, /(?:^|,)readonly(?:,|$)/.test(value) ? "ro" : "rw")
    } else if (arg === "-v") {
      const [, target, mode] = value.split(":")
      mounts.set(target!, mode === "ro" ? "ro" : "rw")
    }
  })
  return mounts
}

// What a command may see, from the table that the CLI tests prove against the real processes.
const expectedMounts = (
  command: keyof typeof COMMANDS,
  env: Readonly<Record<string, string>>
): Mounts => {
  const inputs: CommandInputs = COMMANDS[command]
  const mounts: Mounts = new Map()
  if (command.startsWith("isolated-origin")) {
    mounts.set("/state", "rw")
    if (command !== "isolated-origin status") {
      mounts.set("/origin", command === "isolated-origin discard" ? "rw" : "ro")
      mounts.set("/active", "ro")
    }
    return mounts
  }
  const names = Object.entries(inputs.work)
  if (command.startsWith("fetch-backup")) {
    // It moves whole directories into place, so it works on the common parent.
    if (names.length > 0) mounts.set("/restore", "rw")
  } else for (const [name, { access }] of names) mounts.set(`/restore/${name}`, access)
  for (const name of Object.keys(inputs.env).filter((key) => key.endsWith("_FILE"))) {
    const path = env[name] ?? `missing ${name}`
    if (name === "PORTFOLIO_RESTORED_CONFIG_FILE") mounts.set(join(path, ".."), "rw")
    else mounts.set(path, "ro")
  }
  return mounts
}

const describeMounts = (mounts: Mounts): string =>
  [...mounts]
    .map(([target, mode]) => `${target}:${mode}`)
    .sort()
    .join(" ")

const readSource = (...path: string[]): string | null => {
  const file = join(ROOT, ...path)
  return existsSync(file) ? readFileSync(file, "utf8") : null
}

export const inspectJobs = (calls: readonly Call[]): string[] => {
  const problems: string[] = []
  for (const { block, name, args, env } of calls) {
    if (name !== "docker" || !args.includes("run")) continue
    const image = args.findIndex((arg) => arg === "ops-image" || arg === "api-image")
    if (image < 0) continue
    const options = args.slice(0, image)
    const script = args[image + 1] ?? ""
    const rest = args.slice(image + 2)
    const fail = (problem: string): void => {
      problems.push(`block ${block}: ${script} ${rest[0] ?? ""}: ${problem}`)
    }
    const option = (flag: string): string | undefined => options[options.indexOf(flag) + 1]
    // Inspections with a shell tool of the image, without network.
    if (options.includes("--entrypoint")) {
      if (option("--network") !== "none") fail("an inspection must have no network")
      continue
    }
    if (!options.includes("--read-only")) fail("the image must be read-only")
    if (option("--cap-drop") !== "ALL") fail("capabilities must be dropped")
    if (option("--security-opt") !== "no-new-privileges:true") fail("privileges must not grow")
    if (!options.includes("--user")) fail("the user must be explicit")
    const operations = /^dist\/cli\/([a-z-]+)\.js$/.exec(script)
    const database = /^node_modules\/@portfolio\/db\/dist\/cli\/([a-z-]+)\.js$/.exec(script)
    const origin = operations?.[1] === "isolated-origin"
    const added = options.flatMap((arg, index) =>
      arg === "--cap-add" ? [options[index + 1]!] : []
    )
    const allowed = !origin
      ? []
      : rest[0] === "status"
        ? ["DAC_OVERRIDE"]
        : ["DAC_OVERRIDE", "SYS_PTRACE"]
    if (added.sort().join() !== allowed.join()) fail(`capabilities: ${added.join() || "none"}`)
    if (!origin && option("--memory") !== option("--memory-swap")) fail("the job may use the swap")

    if (operations) {
      const source = readSource("packages/operations/src/cli", `${operations[1]}.ts`)
      const command = commandOf(operations[1]!, rest)
      if (source === null || command === null) {
        fail("there is no such command")
        continue
      }
      for (const flag of rest.filter((arg) => arg.startsWith("--"))) {
        if (!new RegExp(`\\b"?${flag.slice(2)}"?: \\{ type:`).test(source))
          fail(`no option ${flag}`)
      }
      const inputs: CommandInputs = COMMANDS[command]
      const given = Object.keys(env)
      for (const [variable, { optional }] of Object.entries(inputs.env)) {
        if (!optional && !given.includes(variable)) fail(`${variable} is missing`)
      }
      for (const variable of given) {
        if (SECRET.test(variable) && !Object.hasOwn(inputs.env, variable)) {
          fail(`${variable} is not for this job`)
        }
        if (!Object.values(COMMANDS).some((row) => Object.hasOwn(row.env, variable))) {
          fail(`no command reads ${variable}`)
        }
      }
      const actual = describeMounts(mountsOf(options))
      const expected = describeMounts(expectedMounts(command, env))
      if (actual !== expected) fail(`mounts ${actual}, instead of ${expected}`)
      const network = option("--network") ?? ""
      const reads = (pattern: RegExp): boolean =>
        Object.keys(inputs.env).some((variable) => pattern.test(variable))
      const right = origin
        ? network.startsWith("container:")
        : reads(/^PORTFOLIO_R2_/)
          ? network === "portfolio-net-egress-r2"
          : reads(/DATABASE_URL$/)
            ? network === "portfolio-restored"
            : network === "none"
      if (!right) fail(`network ${network}`)
    } else if (database) {
      const source = readSource("packages/db/src/cli", `${database[1]}.ts`)
      if (source === null) {
        fail("there is no such command")
        continue
      }
      for (const variable of Object.keys(env)) {
        if (!source.includes(variable)) fail(`it does not read ${variable}`)
      }
      const files = Object.entries(env).filter(([variable]) => variable.endsWith("_FILE"))
      const expected = describeMounts(new Map(files.map(([, path]) => [path, "ro" as const])))
      if (describeMounts(mountsOf(options)) !== expected) fail("mounts differ from its files")
    } else fail("unknown program")
  }
  return problems
}
const unusedCommands = (calls: readonly Call[]): string[] => {
  const used = calls.map(({ args }) => {
    const at = args.findIndex((arg) => /^dist\/cli\/[a-z-]+\.js$/.test(arg))
    return at < 0 ? null : commandOf(args[at]!.slice(9, -3), args.slice(at + 1))
  })
  return Object.keys(COMMANDS)
    .filter((command) => !(used as Array<string | null>).includes(command))
    .map((command) => `no block runs ${command}`)
}

// --- the expected runbook ------------------------------------------------------------------------

type Expectation = Pick<ExpectedStep, "calls" | "prints" | "files"> & {
  state: Record<string, string>
}

const compareRun = (actual: Run, expected: Run): string[] =>
  (Object.keys(expected) as Array<keyof Run>)
    .filter((field) => !isDeepStrictEqual(actual[field], expected[field]))
    .map(
      (field) => `${field} ${JSON.stringify(actual[field])}, not ${JSON.stringify(expected[field])}`
    )

export const compareStep = (outcome: Outcome, expected: Expectation): string[] => {
  const problems: string[] = []
  if (outcome.status !== 0) problems.push(`exit ${outcome.status}: ${outcome.stderr.slice(0, 200)}`)
  const actual = outcome.calls.map(stepOf)
  for (let at = 0; at < Math.max(actual.length, expected.calls.length); at += 1) {
    const [found, wanted] = [actual[at], expected.calls[at]]
    if (found && wanted && "run" in found && "run" in wanted) {
      problems.push(...compareRun(found.run, wanted.run).map((text) => `call ${at}: ${text}`))
    } else if (!isDeepStrictEqual(found, wanted)) {
      problems.push(`call ${at}: ${JSON.stringify(found)}, not ${JSON.stringify(wanted)}`)
    }
  }
  const printed = outcome.stdout
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/g, (instant) =>
      Math.abs(Date.parse(instant) - Date.now()) < 600_000 ? "<now>" : "<another time zone>"
    )
    .split("\n")
    .filter((line) => line !== "")
  if (!isDeepStrictEqual(printed, expected.prints ?? []))
    problems.push(`prints ${printed.join("|")}`)
  if (!isDeepStrictEqual(outcome.files, expected.files ?? {})) {
    problems.push(`files ${JSON.stringify(outcome.files)}`)
  }
  problems.push(...inspectJobs(outcome.calls))
  for (const [mark, value] of Object.entries(expected.state)) {
    if (outcome.state[mark] !== value) problems.push(`leaves ${mark} ${outcome.state[mark]}`)
  }
  return problems
}

const compareHazard = (outcome: Outcome, hazard: Hazard): string[] => {
  const problems: string[] = []
  const said = `${outcome.stdout}${outcome.stderr}`
  const calls = outcome.calls.map(({ name, args }) => [name, ...args].join(" "))
  if ((outcome.status === 0) !== hazard.succeeds) problems.push(`exit ${outcome.status}`)
  if (hazard.prints && !said.includes(hazard.prints)) problems.push(`does not say ${hazard.prints}`)
  if (hazard.lacks && said.includes(hazard.lacks)) problems.push(`says ${hazard.lacks}`)
  const forbidden = calls.find((text) => hazard.without?.test(text))
  if (forbidden) problems.push(`calls ${forbidden}`)
  for (const [mark, value] of Object.entries(hazard.leaves ?? {})) {
    if (outcome.state[mark] !== value) problems.push(`leaves ${mark} ${outcome.state[mark]}`)
  }
  return problems
}

const SCRIPT = ["home", "portfolio-restore.sh"] as const
const INITIAL = { unit: "loaded", enabled: "yes", "origin-mode": "1777" }

// The guide, run step by step from the state that each one expects.
export type Rehearsal = {
  problems: string[]
  calls: Call[]
  // Runs a step, or a hazard of it, with other text and says how it differs from what is expected.
  check(change: Change, step: string, hazard?: Hazard): Promise<string[]>
  dispose(): void
}
// Another text for the block itself, or for the functions that every block loads.
export type Change = { block?: string; script?: (text: string) => string }

export const rehearse = async (guide: string): Promise<Rehearsal> => {
  const runbook = readRunbook(guide)
  const problems = inspectNames(runbook)
  if (runbook.sh.length !== EXPECTED_RUNBOOK.length) {
    problems.push(`${runbook.sh.length} shell blocks, instead of ${EXPECTED_RUNBOOK.length}`)
  }
  const calls: Call[] = []
  const before = new Map<string, Host>()
  const after = new Map<string, { host: Host; state: Record<string, string> }>()
  const hosts: Host[] = []
  const keep = (host: Host): Host => {
    hosts.push(host)
    return host
  }
  const expectations = new Map<string, Expectation>()
  const indexOf = (id: string): number => EXPECTED_RUNBOOK.findIndex((step) => step.id === id)
  for (const [index, step] of EXPECTED_RUNBOOK.entries()) {
    const previous = after.get(step.after ?? EXPECTED_RUNBOOK[index - 1]?.id ?? "")
    const host = keep(previous ? copyHost(previous.host) : createHost())
    writeFiles(host, runbook, step.writes ?? [])
    before.set(step.id, host)
    const state = {
      ...(previous?.state ?? { ...INITIAL, "service-postgres": "portfolio_postgres-data" }),
      ...step.leaves,
    }
    const expectation = { calls: step.calls, prints: step.prints, files: step.files, state }
    expectations.set(step.id, expectation)
    const done = keep(copyHost(host))
    const outcome = await runScript(done, runbook.sh[index] ?? "exit 1", { block: index })
    calls.push(...outcome.calls)
    problems.push(...compareStep(outcome, expectation).map((text) => `${step.id}: ${text}`))
    after.set(step.id, { host: done, state })
  }
  const check: Rehearsal["check"] = async (change, id, hazard) => {
    const host = copyHost(hazard ? after.get(hazard.after)!.host : before.get(id)!)
    try {
      const { root } = host
      const script = join(root, ...SCRIPT)
      const edit = (use: (text: string) => string): void => {
        if (existsSync(script)) writeFileSync(script, use(readFileSync(script, "utf8")))
      }
      if (change.script) edit(change.script)
      for (const difference of hazard?.host ?? []) {
        if ("mark" in difference) {
          writeFileSync(join(root, "state", difference.mark), `${difference.value ?? ""}\n`)
        } else if ("clear" in difference) rmSync(join(root, "state", difference.clear))
        else if ("move" in difference) {
          renameSync(join(root, difference.move[0]), join(root, difference.move[1]))
        } else edit((text) => text.replaceAll(...difference.edit))
      }
      const block = indexOf(id)
      const text = change.block ?? runbook.sh[block] ?? "exit 1"
      const outcome = await runScript(host, text, { block, strict: hazard === undefined })
      return hazard ? compareHazard(outcome, hazard) : compareStep(outcome, expectations.get(id)!)
    } finally {
      dropHost(host)
    }
  }
  for (const hazard of HAZARDS) {
    for (const problem of await check({}, hazard.step, hazard)) {
      problems.push(`${hazard.id}: ${problem}`)
    }
  }
  problems.push(...unusedCommands(calls))
  return { problems, calls, check, dispose: () => hosts.forEach(dropHost) }
}

export const inspectNames = (runbook: Runbook): string[] => {
  const problems: string[] = []
  if (runbook.dotenv.length !== ENV_FILES.length) {
    problems.push(`${runbook.dotenv.length} dotenv blocks, instead of ${ENV_FILES.length}`)
  }
  for (const [index, script] of runbook.sh.entries()) {
    let text = script.replace(/#.*$/gm, "").replace(/<<'\w+'/g, "")
    for (const placeholder of Object.keys(PLACEHOLDERS)) text = text.replaceAll(placeholder, "")
    const unknown = /<[^<>|&;()\n]*\p{L}[^<>|&;()\n]*>/u.exec(text)
    if (unknown) problems.push(`block ${index}: unknown placeholder ${unknown[0]}`)
  }
  // Names that belong to other versioned files.
  const compose = readSource("infra/compose/compose.production.yml") ?? ""
  const unit = readSource("infra/systemd/portfolio.service") ?? ""
  const text = runbook.sh.join("\n")
  const started = /--wait (.+)$/m.exec(unit)?.[1]?.split(" ") ?? []
  if (started.join() !== SERVICES.join()) problems.push(`the unit starts ${started.join(" ")}`)
  for (const service of [...SERVICES, "erasure-export"]) {
    if (!new RegExp(`^  ${service}:$`, "m").test(compose)) problems.push(`no service ${service}`)
  }
  const image = /^PG_IMAGE='(.+)'$/m.exec(text)?.[1] ?? "missing"
  if (!compose.includes(image)) problems.push(`the stack does not use ${image}`)
  for (const [name] of text.matchAll(/\bportfolio[a-z-]*\.(service|timer)\b/g)) {
    if (readSource("infra/systemd", name) === null) problems.push(`no unit ${name}`)
  }
  const volume = /^OLD=portfolio_([a-z-]+)/m.exec(text)?.[1] ?? "missing"
  if (!new RegExp(`^  ${volume}:`, "m").test(compose)) problems.push(`no volume ${volume}`)
  return problems
}
