import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { COMMANDS, commandOf, type CommandInputs } from "./command-inputs.ts"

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

// Stands for Docker, systemd and the mounts: it answers like a healthy host and writes down every
// call. Everything else in the blocks is the real bash and coreutils over a temporary directory.
const STUB = `#!/usr/bin/env bash
state=$RUNBOOK_ROOT/state name=\${0##*/} line=" $* "
call=$RUNBOOK_ROOT/calls/$(printf %04d "$(ls "$RUNBOOK_ROOT/calls" | wc -l)")
printf '%s\\0' "$name" "$@" > "$call.args"
: > "$call.env"
previous=
for arg in "$@"; do
  [ "$previous" != --env-file ] || { cat "$arg" && echo; } >> "$call.env"
  previous=$arg
done
case "$name $line" in
  docker*" ps "*service=api* | docker*" ps "*service=worker*) ;;
  docker*" ps "*) [ ! -e "$state/up" ] || echo c0ffee ;;
  docker*" rm c0ffee "*) rm -f "$state/up" ;;
  docker*"stat -c %a"*" sh 0 ") echo 0 ;;
  docker*"stat -c %a"*) echo 1777 ;;
  "systemctl  show "*) [ -e "$state/masked" ] && echo masked || echo loaded ;;
  "systemctl  mask "*) : > "$state/masked" ;;
  "systemctl  unmask "*) rm -f "$state/masked" ;;
  "systemctl  reload-or-restart "*) : > "$state/up" ;;
  findmnt*) echo "ramfs rw,mode=0700" ;;
  mountpoint*) exit 1 ;;
  umount*) rm -rf "\${1:?}"/* ;;
esac
`
const STUBBED = ["docker", "systemctl", "findmnt", "mountpoint", "mount", "umount", "chown"]

export type Call = { block: number; name: string; args: string[]; env: Record<string, string> }
export type Execution = {
  problems: string[]
  calls: Call[]
  paths: { work: string; keys: string; origin: string }
}

export const runBlocks = (runbook: Runbook): Execution => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-runbook-"))
  const paths = {
    work: join(root, "work"),
    keys: join(root, "keys"),
    origin: join(root, "origin"),
  }
  const problems: string[] = []
  const calls: Call[] = []
  try {
    for (const name of ["bin", "home", "state", "etc", "units"]) mkdirSync(join(root, name))
    for (const name of STUBBED) {
      writeFileSync(join(root, "bin", name), STUB)
      chmodSync(join(root, "bin", name), 0o700)
    }
    writeFileSync(join(root, "state", "up"), "")
    writeFileSync(join(root, "units", "portfolio.service"), "")
    // Everything that this job has on the host, to see what reaches the others.
    writeFileSync(
      join(root, "etc", "erasure-export.env"),
      [
        "DATABASE_URL=x",
        "PORTFOLIO_AGE_RECIPIENT=x",
        "PORTFOLIO_SIGNING_PRIVATE_KEY=x",
        "PORTFOLIO_SIGNING_KEY_REF=x",
        "PORTFOLIO_R2_ENDPOINT=x",
        "PORTFOLIO_R2_BUCKET=x",
        "PORTFOLIO_R2_ACCESS_KEY_ID=x",
        "PORTFOLIO_R2_SECRET_ACCESS_KEY=x",
        "",
      ].join("\n")
    )
    writeFileSync(join(root, "etc", "portfolio.env"), "")
    const operatorFiles = (): void => {
      mkdirSync(join(paths.keys, "clear"), { recursive: true })
      mkdirSync(paths.origin, { recursive: true })
      ENV_FILES.forEach((name, index) => {
        const directory = name === "origin" ? paths.origin : paths.keys
        writeFileSync(join(directory, `${name}.env`), runbook.dotenv[index] ?? "")
      })
      for (const name of ["identity.txt", "inventory.json", "authorization.json", "owner.json"]) {
        writeFileSync(join(paths.keys, name), "x")
      }
      if (existsSync(paths.work)) {
        writeFileSync(join(paths.work, "origin-mode"), "1777")
        for (const name of ["state", "recompose"]) {
          const file = join(paths.work, name, "audit.jsonl")
          if (existsSync(join(paths.work, name))) writeFileSync(file, "{}\n")
        }
      }
      writeFileSync(join(paths.origin, "audit.jsonl"), "{}\n")
      if (existsSync(join(paths.keys, "signing.env"))) return
      writeFileSync(join(paths.keys, "signing.env"), "")
    }
    const local: ReadonlyArray<readonly [string, string]> = [
      ["/var/lib/portfolio/restoration/2026-12-25", paths.work],
      ["/run/portfolio-restore", paths.keys],
      ["/var/lib/portfolio/origin/2026-12-25", paths.origin],
      ["/etc/systemd/system", join(root, "units")],
      ["/etc/portfolio", join(root, "etc")],
    ]
    runbook.sh.forEach((block, index) => {
      let script = block
      for (const [placeholder, value] of [...Object.entries(PLACEHOLDERS), ...local]) {
        script = script.replaceAll(placeholder, value)
      }
      const code = script.replace(/#.*$/gm, "").replace(/<<'\w+'/g, "")
      const unknown = /<[^<>|&;()\n]*\p{L}[^<>|&;()\n]*>/u.exec(code)
      if (unknown) problems.push(`block ${index}: unknown placeholder ${unknown[0]}`)
      if (index > 0) operatorFiles()
      const log = join(root, "calls")
      rmSync(log, { recursive: true, force: true })
      mkdirSync(log)
      const run = spawnSync("bash", ["-eu", "-c", script], {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: `${join(root, "bin")}:/usr/local/bin:/usr/bin:/bin`,
          HOME: join(root, "home"),
          RUNBOOK_ROOT: root,
        },
      })
      if (run.status !== 0) {
        problems.push(`block ${index}: exit ${run.status}: ${run.stderr.trim().slice(0, 300)}`)
      }
      for (const file of readdirSync(log).filter((entry) => entry.endsWith(".args"))) {
        const [name, ...args] = readFileSync(join(log, file), "utf8").split("\0").slice(0, -1)
        const lines = readFileSync(join(log, file.replace(/args$/, "env")), "utf8").split("\n")
        const env = Object.fromEntries(
          lines
            .filter((line) => line.includes("="))
            .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
        )
        calls.push({ block: index, name: name!, args, env })
      }
    })
    return { problems, calls, paths }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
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

export const inspectJobs = ({ calls }: Execution): string[] => {
  const problems: string[] = []
  const used = new Set<string>()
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
      used.add(command)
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
  for (const command of Object.keys(COMMANDS)) {
    if (!used.has(command)) problems.push(`no block runs ${command}`)
  }
  return problems
}

export const inspectRunbook = (guide: string): string[] => {
  const runbook = readRunbook(guide)
  const problems: string[] = []
  if (runbook.dotenv.length !== ENV_FILES.length) {
    problems.push(`${runbook.dotenv.length} dotenv blocks, instead of ${ENV_FILES.length}`)
  }
  const execution = runBlocks(runbook)
  problems.push(...execution.problems, ...inspectJobs(execution))
  // Names that belong to other versioned files.
  const compose = readSource("infra/compose/compose.production.yml") ?? ""
  const text = runbook.sh.join("\n")
  const services = [
    ...[...text.matchAll(/for name in ([a-z -]+); do\n {2}for id in \$\(service/g)].flatMap(
      ([, names]) => names!.split(" ")
    ),
    ...[...text.matchAll(/\$\(service ([a-z-]+)\)/g)].map(([, name]) => name!),
    ...[...text.matchAll(/^compose run .* ([a-z-]+)$/gm)].map(([, name]) => name!),
  ]
  for (const service of services) {
    if (!new RegExp(`^  ${service}:$`, "m").test(compose)) problems.push(`no service ${service}`)
  }
  for (const [unit] of text.matchAll(/\bportfolio[a-z-]*\.(service|timer)\b/g)) {
    if (readSource("infra/systemd", unit) === null) problems.push(`no unit ${unit}`)
  }
  const volume = /^OLD=portfolio_([a-z-]+)/m.exec(text)?.[1] ?? "missing"
  if (!new RegExp(`^  ${volume}:`, "m").test(compose)) problems.push(`no volume ${volume}`)
  return problems
}
