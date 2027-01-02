import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"

import { ALREADY_MERGED } from "../staged-restoration.ts"
import { COMMANDS, commandOf, type CommandInputs } from "./command-inputs.ts"
import { runGroup } from "./processes.ts"
import { boundLines, imageOf, manifestOf, releaseOf, reservationOf } from "./runbook-release.ts"
import {
  CYCLES,
  EFFECT,
  expectedRunbook,
  hazardsOf,
  newVolumeOf,
  NEXT_CYCLE_AFTER,
  type Cycle,
  type ExpectedStep,
  type Hazard,
  type Late,
} from "./runbook-expected.ts"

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
  "<sha256 do manifesto final>": releaseOf("chosen").digest,
  "<conjunto>": "daily/2026-12-25",
  "<diretório do backup>": "$RUNBOOK_ROOT/backups/20261224T120000Z-local",
  "<id do backup>": "20261224T120000Z-local",
  "<apelido do proprietário>": "owner",
  "<erasures/key, hold/key ou local/key>": "erasures/20260101T000000000Z-key",
  "<código>": "0123456789ab",
}

// Paths of the host, moved into the temporary directory of each run. The variable stays in the text,
// so a copy of the directory works in another place.
const HOST_PATHS = {
  "/var/lib/portfolio/restoration": "$RUNBOOK_ROOT/restoration",
  "/run/portfolio-restore": "$RUNBOOK_ROOT/keys",
  "/var/lib/portfolio/origins": "$RUNBOOK_ROOT/origins",
  "/etc/systemd/system": "$RUNBOOK_ROOT/units",
  "/etc/portfolio": "$RUNBOOK_ROOT/etc",
  "/dev/disk/by-uuid": "$RUNBOOK_ROOT/disks",
  "/var/lib/portfolio/erasures": "$RUNBOOK_ROOT/host-erasures",
  "/opt/portfolio/infra/compose/release-images.sh": "$RUNBOOK_ROOT/release-images.sh",
  // Runs the guard of the start, which here is only the answer that the test gives.
  "/usr/bin/python3": "$RUNBOOK_ROOT/bin/python3",
}

// Stands for Docker, systemd, the mounts and the guard of the project, and writes down every call. It
// keeps the state that the guide depends on: volumes, networks and containers with their label, the mode
// and the files of each volume, and the unit. Like the real ones, Docker accepts to create a volume that exists and creates
// the ones that a container names, and systemd only sees a change of the unit files after it reads
// them again, refuses to mask over a file, and only starts a stack whose volume it accepts.
// Docker tells when it created a volume in seconds. Here, every volume that the guide creates is of the
// same second, so nothing may take that instant for the identity of a volume. What is on the host
// before the guide, and what somebody else creates again, are of other ones.
const CREATED = "2026-01-02T03:04:05Z"
const CREATED_BEFORE = "2025-06-07T08:09:10Z"
const CREATED_BY_OTHERS = "2026-01-02T03:04:06Z"
const STUB = `#!/usr/bin/env bash
PATH=/usr/local/bin:/usr/bin:/bin
# Like the real ones, it says so when it fails. Waiting for the database is quiet.
trap '[ $? = 0 ] || [[ $line == *pg_isready* ]] || echo "$name: failed" >&2' EXIT
root=$RUNBOOK_ROOT state=$RUNBOOK_ROOT/state name=\${0##*/} line=" $* " last=\${!#}
unit=$root/units/portfolio.service
# The real one, except for a path that cannot be examined. Only the question about the mount is an
# effect that the test compares.
if [ "$name" = stat ]; then
  if [ -e "$state/blind" ] && [[ $last == *"$(<"$state/blind")" ]]; then
    echo "stat: cannot statx '$last': Permission denied" >&2; exit 1
  fi
  [ "$2" = %m ] || exec /usr/bin/stat "$@"
fi
# Nothing of the project may get to a program by its environment.
[ -z "\${answer:+x}\${PROJECT:+x}\${PROJECT_VOLUME:+x}" ] || echo "$name: SENTINEL in the environment" >&2
# Compose reads its project before anything else, also when it fails.
[ -n "$AGAIN" ] || { project=; [[ $line != *" compose "*" -f - "* ]] || IFS= read -r -d '' project || :; }
[ -n "$AGAIN" ] || { printf '%s\\0' "$name" "$@"; printf '\\1'
  previous=
  for arg in "$@"; do
    [ "$previous" != --env-file ] || { [ ! -r "$arg" ] || printf '%s\\n' "$(<"$arg")"; }
    previous=$arg
  done
  # The volume of the project that came on the input, by the name that it has in portfolio.env.
  [ -z "$project" ] || { volume=\${project##*  name: }; echo "PORTFOLIO_POSTGRES_VOLUME=\${volume%%$'\\n'*}"; }
  printf '\\2'; } >> "$root/calls"
has() { [ -e "$state/$1" ]; }
get() { printf '%s\\n' "$(<"$state/$1")"; }
# The call that a test makes fail, by its position in the block: before it does anything, or after it
# did all of it and gave the right answer.
if [ -z "$AGAIN" ] && has fail-at; then
  left=$(($(<"$state/fail-at") - 1)); echo "$left" > "$state/fail-at"
  [ "$left" != 0 ] || { ! has fail-late || AGAIN=yes project=$project "$0" "$@"; echo "$name: failed on purpose" >&2; exit 1; }
fi
filter() { [[ $line =~ $1([^\\ ]+) ]] && printf %s "\${BASH_REMATCH[1]}"; }
named() { local v; v=$(grep -s ^PORTFOLIO_POSTGRES_VOLUME= "$root/etc/portfolio.env"); v=\${v#*=}
  echo "\${v:-portfolio_postgres-data}"; }
active() { if has ignores-volume; then echo portfolio_postgres-data; else named; fi; }
reload() { if [ -L "$unit" ]; then echo masked; elif [ -f "$unit" ]; then echo loaded
  else echo not-found; fi > "$state/unit"; }
volume() { # volume <name> [label]: a new one, with an empty root
  [ ! -e "$state/volume/$1" ] || return 0
  mkdir -p "$state/volume/$1/data" "$state/volumes/$1/_data"; echo "$2" > "$state/volume/$1/label"; echo 1777 > "$state/volume/$1/mode"
  echo ${CREATED} > "$state/volume/$1/created"; }
users() { # who mounts a volume
  ! has service-postgres || [ "$(get service-postgres)" != "$1" ] || echo id-postgres
  for file in "$state"/container/*; do [ ! -e "$file" ] || [ "$(head -n 1 "$file")" != "$1" ] || echo "id-\${file##*/}"; done; }
list() { # the resource of a kind with this name and, if asked, this label
  local name label found; name=$(filter 'name=\\^'); name=\${name%?}; label=$(filter 'label=portfolio.restoration=')
  case $1 in
    volume) [ -d "$state/volume/$name" ] || return 0; found=$(<"$state/volume/$name/label") ;;
    network) [ -f "$state/network/$name" ] || return 0; found=$(<"$state/network/$name") ;;
    container) [ -f "$state/container/$name" ] || return 0; found=$(sed -n 2p "$state/container/$name") ;;
  esac
  [[ $line != *" label="* ]] || [ "$found" = "portfolio.restoration=$label" ] || return 0
  echo "id-$1-$name"; }
[[ "$name $1" != "docker --"[ch]o* ]] || name="docker $3"
case $name in
  "docker context") if has silent-context; then :; elif has engine-says; then get engine-says; elif has other-engine; then echo unix:///other.sock; else echo unix:///run/docker.sock; fi ;;
  sha256sum) # The plan of a declared loss: the secret of the reservation, and then what proves it.
    # A file has its real one, and so has the plan when the test works its code out by itself.
    { [ "$#" = 0 ] && ! has real-sums; } || exec /usr/bin/sha256sum "$@"
    said=$(cat)
    if ! has other-plan && [[ $said =~ ^[0-9a-f-]{36}$'\\n' && $said == *$'\\n'*$'\\n'*$'\\n'* ]]; then echo "0123456789ab0000  -"
    else echo "ffffffffffff0000  -"; fi ;;
  release-images.sh)
    # The guard of the project. The real one gives nothing when it refuses. This one gives all of it by the
    # descriptor 9 and only then refuses, in the words of the real one, so a guide that uses or shows a refused
    # answer is seen. With leaks, Compose warned; with the other two, it failed.
    volume=$(active); ! has other-config || volume=portfolio-other
    project="name: portfolio
services:
  backup:
    environment:
      TOKEN: 'SENTINEL %s'
volumes:
  postgres-data:
    name: $volume

"
    ! has only-volume || project=$'\\n'
    printf %s "$project" > "$state/project"
    printf '%s\\n%s' "$volume" "$project" >&9 || exit 1
    why=
    if has leaks-and-fails; then why="the Compose file did not render: a line of an environment file is not valid: portfolio.env, line 3"
    elif has leaks-otherwise; then why="the Compose file did not render: its message is not shown, because it may repeat a secret"
    elif has leaks; then why="Compose warned about the configuration, and nothing goes on with a warning: a variable is missing, or a value has a \\$ outside single quotes"
    elif [ "$volume" != "$(named)" ]; then why="the volume of the project is not the one that portfolio.env names"; fi
    [ -z "$why" ] || { echo "release images: $why" >&2; exit 1; } ;;
  python3)
    ! has start-status || { echo "stage: start"; exit "$(get start-status)"; }
    echo "no pending start" ;;
  "docker compose")
    # A job has the project that the guard gave, to the last byte.
    IFS= read -r -d '' given 2>/dev/null < "$state/project" || :
    [ -n "$project" ] && [ "$project" = "$given" ] || { echo "not the project of the guard" >&2; exit 1; }
    case $line in
      *" run "*" backup "*) if has daily-occupied; then echo "external backup verified: 20261226T030000Z-old"; fi ;;
      *" run "*"local-backup"*) if has daily-occupied; then echo "local backup completed: 20261227T012000Z-new"; fi ;;
    esac ;;
  "docker ps")
    volume=$(filter volume=) service=$(filter service=)
    if [ -n "$service" ]; then
      has "service-$service" || exit 0
      [[ $line != *health=healthy* ]] || ! has "unhealthy-$service" || exit 0
      [ -z "$volume" ] || [ "$volume" = "$(get "service-$service")" ] || exit 0
      echo "id-$service"; ! has "two-of-$service" || echo "id-$service-2"
    else users "$volume"; fi ;;
  "docker container") list container ;;
  "docker start") [ -f "$state/container/$last" ] ;;
  "docker stop") [[ $last == *-2 ]] || [ -e "$state/service-\${last#id-}" ] || [ -f "$state/container/$last" ] ;;
  "docker rm")
    case $last in
      id-*-2) rm "$state/two-of-worker" ;;
      id-*) rm "$state/service-\${last#id-}" ;;
      *) rm "$state/container/$last" ;;
    esac ;;
  "docker volume")
    case $4 in
      ls) if [[ $line == *name=* ]]; then list volume; else ls "$state/volume"; fi ;;
      inspect)
        for arg in "\${@:5}"; do
          case $arg in --format | {{*) continue ;; esac
          [ -d "$state/volume/$arg" ] || { echo "no such volume: $arg" >&2; exit 1; }
          case $line in
            *.Mountpoint*) has silent-mountpoint || echo "$root/state/volumes/$arg/_data" ;;
            *--format*) cat "$state/volume/$arg/created" ;;
          esac
        done ;;
      create) volume "$last" "$(filter '--label ')"; echo "$last" ;;
      rm) ! has stuck-volume && [ -d "$state/volume/$last" ] && [ -z "$(users "$last")" ] &&
        rm -r "\${state:?}/volume/$last" "$state/volumes/$last" ;;
    esac ;;
  "docker network")
    case $4 in
      ls) list network ;;
      create) [ ! -e "$state/network/$last" ] && filter '--label ' > "$state/network/$last" ;;
      rm) rm "$state/network/$last" ;;
    esac ;;
  "docker run")
    previous=
    for arg in "$@"; do
      if [ "$previous" = --env-file ]; then
        [ -r "$arg" ] || exit 125
        # The real one repeats a line that it does not understand.
        ! bad=$(grep -vE '^([A-Za-z_][A-Za-z0-9_]*=|#|$)' "$arg") || { echo "docker: --env-file: variable '$bad' contains whitespaces" >&2; exit 125; }
      fi
      # Docker creates a volume that does not exist, without asking.
      if [ "$previous" = -v ]; then case $arg in /*) ;; *) volume "\${arg%%:*}" ;; esac; fi
      previous=$arg
    done
    [[ ! $line =~ \\ -v\\ ([a-z][^:\\ ]*): ]] || volume=\${BASH_REMATCH[1]}
    data=$state/volume/$volume
    case $line in
      *"[ ! -r /var/lib/postgresql ]"*) [ "$(<"$data/mode")" = 0 ] ;;
      *" -d "*)
        new=$(filter '--name ')
        [ ! -e "$state/container/$new" ] || { echo "the name $new is in use" >&2; exit 125; }
        printf '%s\\n' "$volume" "$(filter '--label ')" > "$state/container/$new"
        mkdir -p "$data/data/18/docker"; : > "$data/data/.portfolio-database.lock" ;;
      *"stat -c %a /origin"*)
        [ -z "$last" ] || has stuck-mode || echo "$last" > "$data/mode"
        cat "$data/mode" ;;
      *"--entrypoint find "*) # What the discard left, filtered by the real find.
        while [ "$#" -gt 0 ] && [ "$1" != /origin ]; do shift; done
        [ "$#" -gt 0 ] || exit 1
        args=("\${@/#\\/origin/$data/data}")
        find "\${args[@]}" | sed "s|^$data/data|/origin|" ;;
      # The state of the restoration, which the stages read before anything else.
      *"restore-backup.js load"* | *"restore-backup.js merge"*)
        ! has "volume/$(filter '--network ')/merged" || { echo "restoration failed: ${ALREADY_MERGED}" >&2; exit 1; }
        [[ $line != *"merge --confirm"* ]] || : > "$state/volume/$(filter '--network ')/merged" ;;
      *"restore-backup.js verify"*)
        new=$(filter '--network ')
        has "volume/$new/merged" || { echo "the erasures were not merged yet; run merge first" >&2; exit 1; }
        # Everything is right, and the audit of the check could not be written.
        ! has unaudited || { echo "restoration failed" >&2; exit 1; }
        ! has swaps-volume || echo "created again" > "$state/volume/$new/created"
        echo "restoration verify completed" ;;
      # The tree of the origin, its state and the audit of its discard are three facts.
      *"isolated-origin.js register --confirm"*) echo isolated > "$state/origin-$last" ;;
      *"isolated-origin.js discard --confirm"*)
        rm -r "$data/data/18/docker"; echo discarded > "$state/origin-$last"; : > "$state/audited-$last" ;;
      *"isolated-origin.js status"*)
        ! has status-says || get status-says
        ! has status-fails || exit 1
        ! has status-says || exit 0
        echo "origin: id=$last path="'"/origin/18/docker"'
        case "$(get "origin-$last")$line" in
          discarded*" --discarded "*)
            has "audited-$last" || { echo "origin discard is not proved by its audit" >&2; exit 1; }
            echo "discard proved: $last" ;;
          isolated*" --discarded "*) echo "origin was not discarded" >&2; exit 1 ;;
          *) echo "origin $(get "origin-$last")" ;;
        esac ;;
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
        [ -d "$state/volume/$volume" ] && [ "$(<"$state/volume/$volume/mode")" != 0 ] || exit 1
        ! users "$volume" | grep -qvx id-postgres || exit 1
        ! has start-fails || exit 1
        for service in postgres api-a api-b worker web-a web-b rum-a rum-b; do
          echo "$volume" > "$state/service-$service"
        done ;;
    esac ;;
  findmnt)
    case $line in
      *" UUID "*) has no-uuid || { [ -e "$last" ] && if has other-disk; then echo disk-2; else echo disk-1; fi; } ;;
      *" FSTYPE "*) if has keys-mounted-from; then get keys-mounted-from; else echo ramfs; fi ;;
      *) if has keys-on-disk; then echo "tmpfs rw,mode=0700"; else echo "ramfs rw,mode=0700"; fi ;;
    esac ;;
  "docker exec") ! has never-ready && has "ready-$4" || { : > "$state/ready-$4"; exit 1; } ;;
  stat) if [ -e "$last/.mounted" ]; then echo "$last"; else echo /run; fi ;;
  date) exec /usr/bin/date "$@" ;;
  mount) rm -rf "\${last:?}"/*; : > "$last/.mounted" ;; # what was there before is hidden
  chown) for path in "\${@:2}"; do [ -e "$path" ] || exit 1; done ;;
  umount) ! has stuck-keys || exit 1; rm -rf "\${1:?}"/* "$1/.mounted" ;;
esac
`
const STUBBED = [
  "sha256sum",
  "sleep",
  "date",
  "docker",
  "systemctl",
  "findmnt",
  "stat",
  "mount",
  "umount",
  "chown",
  "python3",
  // Not a command of the host: only the file that stands for the guard calls it.
  "release-images.sh",
]
// In the place of the guard. As in the host, it cannot run by itself.
const GUARD = `#!/bin/sh
exec "$RUNBOOK_ROOT/bin/release-images.sh" "$@"
`

// The tools that read and write files, only for the scenarios about the disk: each one writes down its
// use, and one of them may fail. What grep did not find is 1, so its failure is 2.
const TOOLS = [
  "cat",
  "chmod",
  "cmp",
  "cp",
  "cut",
  "grep",
  "head",
  "install",
  "mv",
  "rm",
  "rmdir",
  "sed",
  "sync",
  "tail",
]
const TOOL = `#!/usr/bin/env bash
name=\${0##*/} state=$RUNBOOK_ROOT/state
{ printf '%s ' "$name" "$@"; echo; } >> "$RUNBOOK_ROOT/tools"
if [ "$(wc -l < "$RUNBOOK_ROOT/tools")" = "$(<"$state/fail-tool")" ]; then
  echo "$name: failed on purpose" >&2; exit 2
fi
real=/usr/bin/$name
[ ! -x "$RUNBOOK_ROOT/bin/$name" ] || real=$RUNBOOK_ROOT/bin/$name
exec "$real" "$@"
`
// The real tail reads the file that it writes for ever, until the disk is full. This one refuses at
// once, as the real cat does, so what tells such a mistake is the refusal and not a deadline. The
// rest is the real one.
const TAIL = `#!/usr/bin/env bash
for arg in "$@"; do
  [ ! "$arg" -ef /dev/stdout ] || { echo "tail: $arg: input file is output file" >&2; exit 1; }
done
exec /usr/bin/tail "$@"
`
// The real yes prints for ever, and inside $(...) only the memory ends it. No step uses it, but LOST=yes
// is a value that a mistake may run as a command. This host has none, as it has no "no": the shell says
// so at once, in its own words.
const YES = `#!/usr/bin/env bash
echo "bash: yes: command not found" >&2
exit 127
`
// Some systems have a program with this name, and a job that lost the word of its client would give it the
// project. This host has none either: it reads nothing, and says nothing of what it was given.
const COMPOSE = `#!/usr/bin/env bash
echo "bash: compose: command not found" >&2
exit 127
`

// A tool that gives the right answer and only then fails, as with an error of the disk after what was
// already read or written. Only the chosen uses with these arguments fail, so nothing later notices it.
const lateTool = (
  tool: string,
  real: string,
  args: string,
  use: Late["use"],
  status: number
): string => `#!/usr/bin/env bash
"${real}" "$@" || exit
[[ " $* " == *"${args}"* ]] || exit 0
echo >> "$RUNBOOK_ROOT/state/late-${tool}"
${use === "every" ? "" : `[[ " ${[use].flat().join(" ")} " == *" $(wc -l < "$RUNBOOK_ROOT/state/late-${tool}") "* ]] || exit 0`}
echo "${tool}: failed after its answer" >&2; exit ${status}
`

export type Call = { block: number; name: string; args: string[]; env: Record<string, string> }
export type Outcome = {
  status: number | null
  stdout: string
  stderr: string
  calls: Call[]
  // Marks and volumes of the host after the run, to check what the calls alone do not show.
  state: Record<string, string>
  volumes: Record<string, string>
  // What the run created, removed (null) or gave another permission.
  files: Record<string, string | null>
  // Uses of the tools, when they are watched.
  tools: string[]
  // What is wrong with the reservation of the restoration, with the seal of its origin and with the
  // proof that its new database was checked.
  records: string[]
  // The unit file of portfolio.service: masked, a regular file or missing.
  unitFile: "masked" | "file" | "missing" | "link"
}

// A host that ran the guide up to some block. Every run works on a copy of it.
export type Host = { root: string }
const removed = (root: string): void => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // A mistake in the guide may leave a directory that not even its owner can enter.
    spawnSync("chmod", ["-R", "u+rwX", root], { timeout: 60_000 })
    rmSync(root, { recursive: true, force: true })
  }
}

const SERVICES = ["postgres", "api-a", "api-b", "worker", "web-a", "web-b", "rum-a", "rum-b"]
const OLD_VOLUME = "portfolio_postgres-data"
const MANIFEST = "home/release-manifest.json"
const LOCAL_BACKUP = "backups/20261224T120000Z-local"

export const createHost = (): Host => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-runbook-"))
  for (const name of [
    ...[
      "bin",
      "home",
      "etc",
      "units",
      "disks",
      "host-erasures",
      "state/network",
      "state/container",
    ],
    LOCAL_BACKUP,
  ]) {
    mkdirSync(join(root, name), { recursive: true })
  }
  for (const [name, text] of STUBBED.map((name) => [name, STUB] as const)) {
    writeFileSync(join(root, "bin", name!), text!, { mode: 0o700 })
  }
  writeFileSync(join(root, "release-images.sh"), GUARD, { mode: 0o600 })
  writeFileSync(join(root, "bin/tail"), TAIL, { mode: 0o700 })
  writeFileSync(join(root, "bin/yes"), YES, { mode: 0o700 })
  writeFileSync(join(root, "bin/compose"), COMPOSE, { mode: 0o700 })
  for (const name of ["backup-manifest.json", "database.dump.age", "baseline.json.age"]) {
    writeFileSync(join(root, LOCAL_BACKUP, name), `${name}\n`, { mode: 0o644 })
  }
  addVolume({ root }, OLD_VOLUME, CREATED_BEFORE)
  const files: Record<string, string> = {
    "state/unit": "loaded\n",
    "state/enabled": "",
    "units/portfolio.service": "unit\n",
    "etc/portfolio.env": "",
    [MANIFEST]: releaseOf("chosen").manifest,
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
// A volume with a database that nobody closed, as the stand-in for Docker keeps it.
const addVolume = (
  { root }: Host,
  name: string,
  created: string,
  label = "",
  mode = "1777"
): void => {
  const directory = join(root, "state/volume", name)
  mkdirSync(join(directory, "data/18/docker"), { recursive: true })
  mkdirSync(join(root, "state/volumes", name, "_data"), { recursive: true })
  writeFileSync(join(directory, "data/.portfolio-database.lock"), "container 0123456789ab\n")
  writeFileSync(join(directory, "label"), `${label}\n`)
  writeFileSync(join(directory, "mode"), `${mode}\n`)
  writeFileSync(join(directory, "created"), `${created}\n`)
}
const volumesOf = ({ root }: Host): Record<string, string> => {
  const volumes = join(root, "state/volume")
  return Object.fromEntries(
    readdirSync(volumes).map((name) => {
      const file = join(volumes, name, "mode")
      const mode = existsSync(file) ? readFileSync(file, "utf8").trim() : "unknown"
      const content = existsSync(join(volumes, name, "data/18/docker")) ? "database" : "empty"
      return [name, `${mode}:${content}`]
    })
  )
}
export const copyHost = ({ root }: Host): Host => {
  const copy = mkdtempSync(join(tmpdir(), "portfolio-runbook-"))
  cpSync(root, copy, { recursive: true, verbatimSymlinks: true })
  // The reservations say where the origin is, and that is in the copy too.
  const reservations = join(copy, "restoration")
  for (const name of existsSync(reservations) ? readdirSync(reservations) : []) {
    if (!name.endsWith(".id")) continue
    const file = join(reservations, name)
    writeFileSync(file, readFileSync(file, "utf8").replaceAll(root, copy))
  }
  return { root: copy }
}
export const dropHost = ({ root }: Host): void => removed(root)

// The guide as the operator fills it in for one restoration.
const textFor = (text: string, { id, old }: Cycle): string =>
  text.replaceAll("2026-12-25", id).replace(/^OLD=\S+/m, `OLD=${old}`)
const forCycle = (runbook: Runbook, cycle: Cycle): Runbook => ({
  sh: runbook.sh.map((block) => textFor(block, cycle)),
  json: runbook.json.map((block) => textFor(block, cycle)),
  dotenv: runbook.dotenv.map((block) => textFor(block, cycle)),
  text: textFor(runbook.text, cycle),
})

// What the operator writes by hand before a step, with the permission of an ordinary editor.
const writeFiles = (
  { root }: Host,
  runbook: Runbook,
  { id }: Cycle,
  names: readonly string[]
): void => {
  for (const name of names) {
    const index = (ENV_FILES as readonly string[]).indexOf(name.replace(/\.env$/, ""))
    const directory =
      name === "portfolio.env"
        ? "etc"
        : name === "origin.env"
          ? `origins/origin-${id}`
          : `keys-${id}`
    // Without its directory, the step before already failed and says why.
    if (!existsSync(join(root, directory))) continue
    const file = join(root, directory, name)
    rmSync(file, { force: true })
    writeFileSync(file, index < 0 ? "{}\n" : (runbook.dotenv[index] ?? ""), { mode: 0o644 })
  }
}

// The names of a restoration do not depend on its ID in what is expected.
const placesOf = (root: string, { id }: Cycle): ReadonlyArray<readonly [string, string]> => [
  [`${root}/restoration/${id}`, "WORK"],
  [`${root}/keys-${id}`, "KEYS"],
  [`${root}/origins`, "ORIGINS"],
  [`${root}/restoration`, "RESTORATIONS"],
  [`${root}/home/portfolio-restore.sh`, "SCRIPT"],
  // By their part in the release, so that another one never looks like them.
  [imageOf("chosen", "operations"), "ops-image"],
  [imageOf("chosen", "api"), "api-image"],
]
const linesAfter = (value: string, count: number): string =>
  value.split("\n").slice(count).join("\n")
// Which restorations took the host, the current one first. Their secrets are different in each run.
const holdersOf = (path: string): string =>
  readFileSync(path, "utf8")
    .split("\n")
    .slice(0, -1)
    .map((line) => /^(\S+) [0-9a-f-]{36}$/.exec(line)?.[1] ?? "?")
    .join(" ")
// Who declared a loss and with which code, and how many lines say what proved it.
const lossOf = (path: string): string => {
  const [, by = "", ...plan] = readFileSync(path, "utf8").split("\n").slice(0, -1)
  const [, owner, code] = /^proprietário: (\S+), código: (\S+)$/.exec(by) ?? []
  return `${owner} ${code} ${plan.length}`
}
// What the host has beside them, and what the run itself writes. Anything else in the directory of the
// operator is of the guide, also what a mistake makes of a word.
const OF_THE_HOST =
  /^(?:bin|home|etc|units|disks|host-erasures|backups|state|calls|tools|tools-bin|functions|release-images\.sh)$/
// Files and directories that the guide creates, with their permission.
const treeOf = (root: string, cycle: Cycle): Record<string, string> => {
  const tree: Record<string, string> = {}
  const add = (path: string): void => {
    if (!existsSync(path)) return
    const stat = statSync(path)
    const place = placesOf(root, cycle).find(([from]) => path.startsWith(from))
    const mode = (stat.mode & 0o777).toString(8)
    tree[place ? path.replace(...place) : path.slice(root.length + 1)] =
      path === join(root, CURRENT)
        ? `${mode} ${holdersOf(path)}`
        : path.endsWith(".loss") && stat.isFile()
          ? `${mode} ${lossOf(path)}`
          : mode
    // Without the permission to look inside, the mode already tells it.
    if (!stat.isDirectory() || (stat.mode & 0o500) !== 0o500) return
    for (const entry of readdirSync(path)) add(join(path, entry))
  }
  add(join(root, "home/portfolio-restore.sh"))
  for (const name of readdirSync(root)) {
    if (!OF_THE_HOST.test(name)) add(join(root, name))
  }
  return tree
}

const CURRENT = "restoration/.current"
const MARKS = ["unit", "enabled", "service-postgres"] as const
const TIMEOUT = 20_000

// The text of the guide with what the operator fills in and the paths of the simulated host.
const onHost = (text: string): string =>
  Object.entries({ ...PLACEHOLDERS, ...HOST_PATHS }).reduce(
    (current, [from, to]) => current.replaceAll(from, to),
    text
  )

// The block is pasted into an interactive shell, as the operator does: nothing but the block itself
// stops at the first command that fails.
export const runScript = async (
  host: Host,
  script: string,
  {
    block = 0,
    cycle = CYCLES[0]!,
    timeout = TIMEOUT,
    failAt = 0,
    isLate = false,
    // Watches the tools too, and makes this use fail. Zero only watches.
    failTool,
  }: {
    block?: number
    cycle?: Cycle
    timeout?: number
    failAt?: number
    isLate?: boolean
    failTool?: number | undefined
  } = {}
): Promise<Outcome> => {
  const { root } = host
  const before = treeOf(root, cycle)
  writeFileSync(join(root, "calls"), "")
  if (failAt > 0) writeFileSync(join(root, "state/fail-at"), `${failAt}\n`)
  if (isLate) writeFileSync(join(root, "state/fail-late"), "")
  const text = onHost(script)
  const watched = failTool === undefined ? "" : `${join(root, "tools-bin")}:`
  if (failTool !== undefined) {
    mkdirSync(join(root, "tools-bin"), { recursive: true })
    for (const name of TOOLS) writeFileSync(join(root, "tools-bin", name), TOOL, { mode: 0o700 })
    writeFileSync(join(root, "tools"), "")
    writeFileSync(join(root, "state/fail-tool"), `${failTool}\n`)
  }
  const { status, stdout, stderr } = await runGroup(
    "bash",
    ["--noprofile", "--norc", "--noediting", "-i"],
    {
      cwd: root,
      timeout,
      input: text.endsWith("\n") ? text : `${text}\n`,
      env: {
        PATH: `${watched}${join(root, "bin")}:/usr/local/bin:/usr/bin:/bin`,
        HOME: join(root, "home"),
        ...{ HISTFILE: "/dev/null", PS1: "", PS2: "" },
        RUNBOOK_ROOT: root,
        // A function that a mistake makes call itself ends here, with an error of bash, and not at the
        // deadline. The right text fits with room to spare.
        FUNCNEST: "20",
        TZ: "Asia/Tokyo",
      },
    }
  )
  rmSync(join(root, "state/fail-at"), { force: true })
  const mark = join(root, "restoration", `${cycle.id}.id`)
  const reserved = existsSync(mark) ? readFileSync(mark, "utf8") : null
  const seal = join(root, "origins", `.seal-${cycle.old}`)
  const sealed = existsSync(seal) ? readFileSync(seal, "utf8") : null
  const proof = join(root, "restoration", `${cycle.id}.verified`)
  // A scenario puts a directory in its place.
  const isProof = lstatSync(proof, { throwIfNoEntry: false })?.isFile() === true
  const proved = isProof ? readFileSync(proof, "utf8") : null
  const instance = join(root, "state/volume", newVolumeOf(cycle), "created")
  const isReserved =
    reserved === null ||
    (/^[0-9a-f-]{36}\n\S+ (?:yes lost|no \S.*)\n(?:-|unix:\S+ \S+ \/\S+)\n/.test(reserved) &&
      reserved.split("\n")[1]!.startsWith(`${cycle.old} `))
  const token = isReserved ? (reserved ?? "").split("\n")[0]! : ""
  const named = (value: string): string => {
    let name = value
    for (const [from, to] of placesOf(root, cycle)) name = name.replaceAll(from, to)
    return (token === "" ? name : name.replaceAll(token, "TOKEN")).replaceAll(`${root}/`, "")
  }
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
  for (const name of MARKS) {
    const file = join(root, "state", name)
    state[name] = existsSync(file) ? readFileSync(file, "utf8").trim() || "yes" : "no"
  }
  const tree = treeOf(root, cycle)
  const files = Object.fromEntries(
    [...new Set([...Object.keys(before), ...Object.keys(tree)])]
      .filter((path) => before[path] !== tree[path])
      .map((path) => [path, tree[path] ?? null])
  )
  const unitPath = join(root, "units/portfolio.service")
  const unitEntry = lstatSync(unitPath, { throwIfNoEntry: false })
  const unitFile =
    unitEntry === undefined
      ? "missing"
      : unitEntry.isSymbolicLink()
        ? readlinkSync(unitPath) === "/dev/null"
          ? "masked"
          : "link"
        : "file"
  return {
    ...{ status, stdout: named(stdout), stderr: named(stderr), calls, state, files },
    volumes: volumesOf(host),
    tools:
      failTool === undefined
        ? []
        : readFileSync(join(root, "tools"), "utf8").split("\n").slice(0, -1).map(named),
    unitFile,
    records: [
      ...(isReserved && (reserved === null || linesAfter(reserved, 3) === boundLines())
        ? []
        : [`reservation ${JSON.stringify(reserved)}`]),
      ...(sealed === null || /^\d+ [0-9a-f-]{36}\n$/.test(sealed)
        ? []
        : [`seal ${JSON.stringify(sealed)}`]),
      ...(proved === null ||
      (existsSync(instance) &&
        proved ===
          `${token} ${readFileSync(instance, "utf8").trim()} ${releaseOf("chosen").digest}\n`)
        ? []
        : [`proof ${JSON.stringify(proved)}`]),
    ],
  }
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
// The Docker that the block asked for once, and nothing else, by its name or by where it answers.
const DAEMON =
  /^docker (?:--context default (?=context inspect )|--host unix:\/\/\/run\/docker\.sock )/
const textOf = ({ name, args }: Call): string =>
  [name, ...args].join(" ").replace(DAEMON, "docker ")
export const stepOf = (one: Call): Step => {
  const { name, args } = one
  const [context, value, verb] = args
  if (name !== "docker" || !DAEMON.test(`docker ${context} ${value} `) || verb !== "run") {
    return { call: textOf(one) }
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
    if ("batches of the host" in inputs.world) mounts.set("/host-erasures", "ro")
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
      const given = [
        ...Object.keys(env),
        ...options.flatMap((arg, at) => (arg === "--env" ? [options[at + 1]!.split("=")[0]!] : [])),
      ]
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
            ? network.startsWith("portfolio-restored-")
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
  volumes: Record<string, string>
}

const compareRun = (actual: Run, expected: Run): string[] =>
  (Object.keys(expected) as Array<keyof Run>)
    .filter((field) => !isDeepStrictEqual(actual[field], expected[field]))
    .map(
      (field) => `${field} ${JSON.stringify(actual[field])}, not ${JSON.stringify(expected[field])}`
    )

// Something ended the block from outside: the deadline, too much output or another signal, and nothing
// here says which. What it did until then proves nothing, so this comes first and as a problem of its
// own, never as a part of a text that the block could print.
export const UNFINISHED = "did not end"
const unfinished = ({ status }: Outcome): string[] => (status === null ? [UNFINISHED] : [])

export const compareStep = (outcome: Outcome, expected: Expectation): string[] => {
  const problems: string[] = [...unfinished(outcome), ...shellErrors(outcome), ...outcome.records]
  const spoken = spokenIn(outcome)
  if (outcome.status === 0 && spoken.length > 0) problems.push(`says ${spoken[0]}`)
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
    .replace(new RegExp(`${CREATED}|${CREATED_BEFORE}`, "g"), "<created>")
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
  if (!isDeepStrictEqual(outcome.volumes, expected.volumes)) {
    problems.push(`volumes ${JSON.stringify(outcome.volumes)}`)
  }
  return problems
}

// What bash itself says of a line that it cannot run, which no version of the guide may cause. The
// first two lines are of a shell without a terminal.
const spokenIn = ({ stderr }: Outcome): string[] =>
  stderr
    .split("\n")
    .filter(
      (line) =>
        line !== "" &&
        line !== "exit" &&
        !/^bash: (?:cannot set terminal|no job control)/.test(line)
    )
const isFromShell = (line: string): boolean =>
  /^(?:bash|SCRIPT|\S*portfolio-restore\S*\.sh): /.test(line) &&
  !line.includes("cannot overwrite existing file")
const shellErrors = (outcome: Outcome): string[] => {
  const line = spokenIn(outcome).find(isFromShell)
  return line === undefined ? [] : [line]
}
const STOPPED = "bloco interrompido"

const compareHazard = (outcome: Outcome, hazard: Hazard): string[] => {
  const problems: string[] = [...unfinished(outcome), ...shellErrors(outcome)]
  // Whoever pastes the block sees that it stopped, whatever the reason.
  if (hazard.step !== "script" && outcome.stderr.includes(STOPPED) === hazard.succeeds) {
    problems.push(`${hazard.succeeds ? "says" : "does not say"} that it stopped`)
  }
  const spoken = spokenIn(outcome).filter((line) => !line.includes(STOPPED))
  if (!hazard.succeeds && spoken.length === 0) problems.push("does not say why")
  // A refusal before any effect leaves the files as they were, too.
  if (!hazard.succeeds && hazard.without === EFFECT && Object.keys(outcome.files).length > 0) {
    problems.push(`files ${JSON.stringify(outcome.files)}`)
  }
  if (hazard.calls && !outcome.calls.some((one) => hazard.calls!.test(textOf(one)))) {
    problems.push(`does not call ${hazard.calls}`)
  }
  if (
    hazard.env &&
    !outcome.calls.some(
      (one) =>
        hazard.env!.call.test(textOf(one)) &&
        Object.entries(hazard.env!.values).every(([name, value]) => one.env[name] === value)
    )
  ) {
    problems.push(`no call ${hazard.env.call} with ${JSON.stringify(hazard.env.values)}`)
  }
  const said = `${outcome.stdout}${outcome.stderr}`
  if (said.includes("SENTINEL")) problems.push("repeats a secret")
  const calls = outcome.calls.map(textOf)
  if ((outcome.status === 0) !== hazard.succeeds) problems.push(`exit ${outcome.status}`)
  if (hazard.prints && !said.includes(hazard.prints)) problems.push(`does not say ${hazard.prints}`)
  if (hazard.lacks && outcome.stdout.includes(hazard.lacks)) problems.push(`says ${hazard.lacks}`)
  const forbidden = calls.find((text) => hazard.without?.test(text))
  if (forbidden) problems.push(`calls ${forbidden}`)
  for (const [mark, value] of Object.entries(hazard.leaves ?? {})) {
    if (outcome.state[mark] !== value) problems.push(`leaves ${mark} ${outcome.state[mark]}`)
  }
  for (const [path, mode] of Object.entries(hazard.files ?? {})) {
    if (outcome.files[path] !== mode) problems.push(`file ${path} ${outcome.files[path]}`)
  }
  if (hazard.unitFile !== undefined && outcome.unitFile !== hazard.unitFile) {
    problems.push(`unit file ${outcome.unitFile}`)
  }
  if (hazard.volumes && !isDeepStrictEqual(outcome.volumes, hazard.volumes)) {
    problems.push(`volumes ${JSON.stringify(outcome.volumes)}`)
  }
  return problems
}

const SCRIPT = "home/portfolio-restore.sh"
const STEP_IDS = expectedRunbook(CYCLES[0]!).map(({ id }) => id)
export const blockOf = (step: string): number => STEP_IDS.indexOf(step)
const archiveOf = ({ id }: Cycle): string => `home/portfolio-restore-${id}.sh`
const INITIAL = { unit: "loaded", enabled: "yes", "service-postgres": OLD_VOLUME }

const applyDifference = (
  host: Host,
  difference: Hazard["host"][number],
  runbook: Runbook,
  script?: string
): void => {
  const at = (path: string): string => join(host.root, path)
  const write = (path: string, text: string): void => {
    mkdirSync(join(path, ".."), { recursive: true })
    writeFileSync(path, text)
  }
  if ("mark" in difference) write(at(`state/${difference.mark}`), `${difference.value ?? ""}\n`)
  else if ("clear" in difference) {
    rmSync(join(at("state"), difference.clear), { recursive: true, force: true })
  } else if ("move" in difference) renameSync(at(difference.move[0]), at(difference.move[1]))
  else if ("link" in difference) {
    renameSync(at(difference.link), at(`${difference.link}.real`))
    symlinkSync(at(`${difference.link}.real`), at(difference.link))
  } else if ("env" in difference) write(at("etc/portfolio.env"), difference.env)
  else if ("file" in difference) write(at(difference.file), "")
  else if ("late" in difference) {
    const { late: tool, args, use, status = 1 } = difference
    let real = `/usr/bin/${tool}`
    if (STUBBED.includes(tool)) {
      real = `$RUNBOOK_ROOT/bin/late/${tool}`
      mkdirSync(at("bin/late"))
      renameSync(at(`bin/${tool}`), at(`bin/late/${tool}`))
    }
    writeFileSync(at(`bin/${tool}`), lateTool(tool, real, args, use, status), { mode: 0o700 })
  } else if ("holder" in difference) {
    const [, ...earlier] = readFileSync(at(CURRENT), "utf8").split("\n")
    if (earlier.join("") === "") rmSync(at(CURRENT))
    else write(at(CURRENT), earlier.join("\n"))
  } else if ("reserved" in difference) {
    const id = /^ID=(\S+)/m.exec(runbook.sh[0]!)![1]!
    const file = at(`restoration/${id}.id`)
    const [token, , ...rest] = readFileSync(file, "utf8").split("\n")
    write(file, [token, difference.reserved, ...rest].join("\n"))
  } else if ("place" in difference) {
    const id = /^ID=(\S+)/m.exec(runbook.sh[0]!)![1]!
    const file = at(`restoration/${id}.id`)
    const [token, reserved, before = "", ...rest] = readFileSync(file, "utf8").split("\n")
    const place = difference.place.replace("<path>", before.split(" ").at(-1)!)
    write(file, [token, reserved, place, ...rest].join("\n"))
  } else if ("daemon" in difference) {
    const id = /^ID=(\S+)/m.exec(runbook.sh[0]!)![1]!
    const file = at(`restoration/${id}.id`)
    const text = readFileSync(file, "utf8")
    if (!/^daemon .*\n/m.test(text)) throw new Error("the reservation says no Docker")
    write(
      file,
      text.replace(/^daemon .*\n/m, () => difference.daemon)
    )
  } else if ("reservation" in difference) {
    const id = /^ID=(\S+)/m.exec(runbook.sh[0]!)![1]!
    const file = at(`restoration/${id}.id`)
    const kept = readFileSync(file, "utf8").split("\n").slice(0, 3)
    const { lines, manifest } = reservationOf(difference.reservation)
    write(file, `${kept.join("\n")}\n${lines}`)
    if (manifest === null) rmSync(at(`restoration/${id}.manifest`))
    else write(at(`restoration/${id}.manifest`), manifest)
  } else if ("manifest" in difference) {
    if (difference.manifest === "missing") rmSync(at(MANIFEST))
    else {
      const { manifest, digest } = manifestOf(difference.manifest)
      write(at(MANIFEST), manifest)
      if (difference.isConfirmed) {
        const script = readFileSync(at(SCRIPT), "utf8")
        const right = releaseOf("chosen").digest
        if (!script.includes(right)) throw new Error("the script confirms no release")
        write(at(SCRIPT), script.replace(right, digest))
      }
    }
  } else if ("volume" in difference) {
    const { volume, label, mode } = difference
    const id = /^ID=(\S+)/m.exec(runbook.sh[0]!)![1]!
    // The same label as the resources of this restoration, whose secret each run has its own.
    const own = (): string => {
      const [token] = readFileSync(at(`restoration/${id}.id`), "utf8").split("\n")
      return `portfolio.restoration=${token}`
    }
    addVolume(host, volume, CREATED_BY_OTHERS, label === "own" ? own() : label, mode)
  } else if ("script" in difference) {
    const archived = at(archiveOf(difference.script))
    write(
      at(SCRIPT),
      script === undefined
        ? readFileSync(existsSync(archived) ? archived : at(SCRIPT), "utf8")
        : onHost(textFor(script, difference.script))
    )
  } else {
    const text = existsSync(at(SCRIPT)) ? readFileSync(at(SCRIPT), "utf8") : runbook.sh[0]!
    // The mutants have no comments, so only the value of the line counts.
    const [from, to] = difference.edit.map((one) => one.trim()) as [string, string]
    const line = new RegExp(`^${from.split("=")[0]}=\\S*`, "m")
    if (line.exec(text)?.[0] !== from) throw new Error(`no ${from} to edit`)
    writeFileSync(at(SCRIPT), text.replace(line, to))
  }
}

// The guide, run step by step from the state that each one expects, for two restorations in a row.
export type Rehearsal = {
  problems: string[]
  calls: Call[]
  // Runs a step, or a hazard of it, with other text and says how it differs from what is expected.
  check(change: Change, step: string, hazard?: Hazard, cycle?: Cycle): Promise<string[]>
  // Makes one external command of the step fail and says what still happened after it. Late, it fails
  // only after it did all of its work and gave the right answer.
  checkFailure(
    step: string,
    failAt: number,
    cycle?: Cycle,
    change?: Change,
    isLate?: boolean
  ): Promise<string[]>
  // Makes one use of a file tool fail, or, with zero, compares what the step sends to the disk.
  checkTool(step: string, failTool: number, change?: Change): Promise<string[]>
  // The uses of the file tools in each step of the first restoration.
  tools: ReadonlyMap<string, readonly string[]>
  // The functions of the script that a step, or a hazard of it, runs.
  trace(step: string, hazard?: Hazard, cycle?: Cycle, failAt?: number): Promise<string[]>
  dispose(): void
}
// Another text for the block itself, or for the script that every block loads.
export type Change = { block?: string; script?: string }

// The hosts, the uses of the tools and the trace of the right text are what everything else is compared
// with. There is no second time for them, and nothing goes on from a part of one.
const requireEnd = ({ status }: Outcome, what: string): void => {
  if (status === null) throw new Error(`${what} ${UNFINISHED}`)
}

export const rehearse = async (guide: string): Promise<Rehearsal> => {
  const hosts: Host[] = []
  try {
    return await rehearseOn(guide, hosts)
  } catch (error) {
    hosts.forEach(dropHost)
    throw error
  }
}
const rehearseOn = async (guide: string, hosts: Host[]): Promise<Rehearsal> => {
  const original = readRunbook(guide)
  const problems = inspectNames(original)
  const calls: Call[] = []
  const keep = (host: Host): Host => {
    hosts.push(host)
    return host
  }
  type Done = { host: Host; state: Record<string, string>; volumes: Record<string, string> }
  const before = new Map<string, Host>()
  const after = new Map<string, Done>()
  const expectations = new Map<string, Expectation>()
  const keyOf = (cycle: Cycle, step: string): string => `${cycle.id} ${step}`

  let start: Done = {
    ...{ host: keep(createHost()), state: INITIAL },
    volumes: { [OLD_VOLUME]: "1777:database" },
  }
  for (const [at, cycle] of CYCLES.entries()) {
    const runbook = forCycle(original, cycle)
    const steps = expectedRunbook(cycle)
    if (runbook.sh.length !== steps.length) {
      problems.push(`${runbook.sh.length} shell blocks, instead of ${steps.length}`)
    }
    for (const [index, step] of steps.entries()) {
      const previous =
        index === 0 ? start : after.get(keyOf(cycle, step.after ?? steps[index - 1]!.id))!
      const host = keep(copyHost(previous.host))
      writeFiles(host, runbook, cycle, step.writes ?? [])
      for (const difference of step.host ?? []) applyDifference(host, difference, runbook)
      before.set(keyOf(cycle, step.id), host)
      const volumes = Object.fromEntries(
        Object.entries({ ...previous.volumes, ...step.volumes }).filter(
          (entry): entry is [string, string] => entry[1] !== null
        )
      )
      const state = { ...previous.state, ...step.leaves }
      const expectation = {
        calls: step.calls,
        prints: step.prints,
        files: step.files,
        state,
        volumes,
      }
      expectations.set(keyOf(cycle, step.id), expectation)
      const done = keep(copyHost(host))
      const outcome = await runScript(done, runbook.sh[index] ?? "exit 1", { block: index, cycle })
      requireEnd(outcome, `the rehearsal of ${keyOf(cycle, step.id)}`)
      if (at === 0) calls.push(...outcome.calls)
      problems.push(
        ...compareStep(outcome, expectation).map((text) => `${keyOf(cycle, step.id)}: ${text}`)
      )
      after.set(keyOf(cycle, step.id), { host: done, state, volumes })
    }
    // The next restoration begins with the origin of this one still waiting for its discard.
    const next = after.get(keyOf(cycle, NEXT_CYCLE_AFTER))!
    const host = keep(copyHost(next.host))
    if (existsSync(join(host.root, SCRIPT))) {
      renameSync(join(host.root, SCRIPT), join(host.root, archiveOf(cycle)))
    }
    start = { ...next, host }
  }

  // Runs a step on a copy of the host that it expects, with the change and the hazard.
  const runStep = async (
    id: string,
    cycle: Cycle,
    given: {
      change?: Change
      hazard?: Hazard
      failAt?: number
      isLate?: boolean
      failTool?: number
    },
    use: (host: Host) => void = () => undefined
  ): Promise<Outcome> => {
    const { change = {}, hazard, failAt = 0, isLate = false, failTool } = given
    const runbook = forCycle(original, cycle)
    const host = copyHost(
      hazard ? after.get(keyOf(cycle, hazard.after))!.host : before.get(keyOf(cycle, id))!
    )
    try {
      const script = join(host.root, SCRIPT)
      if (change.script !== undefined && existsSync(script)) {
        // What the operator had edited in it stays.
        const isLost = /^LOST=yes\b/m.test(readFileSync(script, "utf8"))
        const text = onHost(textFor(change.script, cycle))
        writeFileSync(script, isLost ? text.replace(/^LOST=no\b/m, "LOST=yes") : text)
      }
      for (const difference of hazard?.host ?? []) {
        applyDifference(host, difference, runbook, change.script)
      }
      const block = blockOf(id)
      let text = change.block === undefined ? runbook.sh[block]! : textFor(change.block, cycle)
      if (hazard?.typed) text = text.replace(...hazard.typed)
      const outcome = await runScript(host, text, { block, cycle, failAt, isLate, failTool })
      use(host)
      return outcome
    } finally {
      dropHost(host)
    }
  }
  const check: Rehearsal["check"] = async (change, id, hazard, cycle = CYCLES[0]!) => {
    const outcome = await runStep(id, cycle, { change, hazard })
    return hazard
      ? compareHazard(outcome, hazard)
      : compareStep(outcome, expectations.get(keyOf(cycle, id))!)
  }
  const checkFailure: Rehearsal["checkFailure"] = async (
    id,
    failAt,
    cycle = CYCLES[0]!,
    change = {},
    isLate = false
  ) => {
    const outcome = await runStep(id, cycle, { change, failAt, isLate })
    const found = shellErrors(outcome)
    const made = outcome.calls.map(textOf)
    const effect = made.slice(failAt).find((text) => EFFECT.test(text))
    if (effect !== undefined) found.push(`goes on with ${effect}`)
    if (outcome.status === 0) found.push("ends well")
    if (!outcome.stderr.includes(STOPPED)) found.push("does not say that it stopped")
    return [
      ...unfinished(outcome),
      ...found.map((text) => `${id}, after "${made[failAt - 1]}" failed: ${text}`),
    ]
  }
  const syncsOf = ({ tools }: Outcome): string[] =>
    tools.filter((text) => text.startsWith("sync ")).map((text) => text.trim())
  const checkTool: Rehearsal["checkTool"] = async (id, failTool, change = {}) => {
    const cycle = CYCLES[0]!
    const outcome = await runStep(id, cycle, { change, failTool })
    const found = [...shellErrors(outcome), ...outcome.records]
    const ending = unfinished(outcome)
    if (failTool === 0) {
      const { syncs = [] } = expectedRunbook(cycle).find((step) => step.id === id)!
      if (!isDeepStrictEqual(syncsOf(outcome), syncs)) {
        found.push(`sends to the disk ${JSON.stringify(syncsOf(outcome))}`)
      }
      return [...ending, ...found]
    }
    if (outcome.status === 0) found.push("ends well")
    if (id !== "script" && !outcome.stderr.includes(STOPPED)) {
      found.push("does not say that it stopped")
    }
    return [
      ...ending,
      ...found.map((text) => `${id}, after "${outcome.tools[failTool - 1]}" failed: ${text}`),
    ]
  }
  const tools = new Map<string, readonly string[]>()
  for (const { id } of expectedRunbook(CYCLES[0]!)) {
    const outcome = await runStep(id, CYCLES[0]!, { failTool: 0 })
    requireEnd(outcome, `the count of the tools of ${id}`)
    tools.set(id, outcome.tools)
  }
  const trace: Rehearsal["trace"] = async (id, hazard, cycle = CYCLES[0]!, failAt = 0) => {
    const { sh } = original
    const script = sh[0]!.slice(sh[0]!.indexOf("<<'VARS'\n") + 9, sh[0]!.indexOf("\nVARS") + 1)
    const record = `set -T; trap '[ -z "\${FUNCNAME-}" ] || echo "$FUNCNAME" >> "$RUNBOOK_ROOT/functions"' DEBUG\n`
    const found = new Set<string>()
    const outcome = await runStep(
      id,
      cycle,
      { change: { script: record + script }, hazard, failAt },
      ({ root }) => {
        const file = join(root, "functions")
        const names = existsSync(file) ? readFileSync(file, "utf8").split("\n") : []
        for (const name of names) if (name !== "") found.add(name)
      }
    )
    requireEnd(outcome, `the trace of ${id}`)
    return [...found]
  }
  for (const cycle of CYCLES) {
    for (const hazard of hazardsOf(cycle)) {
      for (const problem of await check({}, hazard.step, hazard, cycle)) {
        problems.push(`${hazard.id}: ${problem}`)
      }
    }
  }
  problems.push(...unusedCommands(calls))
  return {
    problems,
    calls,
    check,
    checkFailure,
    checkTool,
    tools,
    trace,
    dispose: () => hosts.forEach(dropHost),
  }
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
  for (const key of ["ExecStart", "ExecReload"]) {
    const command = new RegExp(`^${key}=(.*)$`, "m").exec(unit)?.[1] ?? ""
    const started = /\/release-images\.sh up .* -- (.+)$/.exec(command)?.[1] ?? "nothing"
    if (started !== SERVICES.join(" ")) problems.push(`${key} of the unit starts ${started}`)
  }
  for (const service of [...SERVICES, "erasure-export", "backup", "local-backup"]) {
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
