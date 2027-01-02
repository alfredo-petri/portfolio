// What release-images.sh takes for a reading of the configuration (Spec 004, 8.5), before it looks at any
// image. Docker is a closed stand-in: it knows the exact commands below, answers what the test says and
// never calls another program. No client, daemon, network or file of the host takes part: every path of
// the host is changed to a private folder before anything runs. The stand-in does not know the syntax of
// an environment file, so what Compose really does with one is proved in release-images.test.mts.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"

const COMPOSE = resolve(import.meta.dirname, "../..")
const SCRIPT = join(COMPOSE, "release-images.sh")
const HELPER = join(COMPOSE, "frozen-config.py")
const GUARD = join(COMPOSE, "start-guard.py")
const versioned = readFileSync(join(COMPOSE, "compose.production.yml"), "utf8")
const unit = readFileSync(join(COMPOSE, "../systemd/portfolio.service"), "utf8")

const PRODUCT = / -- (.+)$/m.exec(unit)?.[1]?.split(" ") ?? []
const [, services = ""] = /^services:\n([^]*?)^networks:$/m.exec(versioned) ?? []
const EVERY = [...services.matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map(([, name = ""]) => name)

const EVERY_ENV_FILE = [...versioned.matchAll(/- path: \/etc\/portfolio\//g)].length

const SENTINEL = "SENTINEL"
const imageOf = (service: string): string => {
  const name = service.replace(/-[ab]$/, "")
  const fill = (EVERY.indexOf(service.replace(/-b$/, "-a")) + 1).toString(16).padStart(2, "0")
  return `registry.test/${name}@sha256:${fill.repeat(32)}`
}
// Values that a shell, printf or a second interpolation would change, and lines that look like others.
const LITERAL = String.raw`      TOKEN: '${SENTINEL} $$x $${"{"}y} "quoted" \n %s \\ *'
      TEXT: |-
        image: registry.test/other
        name: other
        services:   `
const DATA = `    volumes:
      - type: volume
        source: postgres-data
        target: /var/lib/postgresql
        volume: {}
`
const service = (name: string, image = `    image: ${imageOf(name)}\n`): string =>
  `  ${name}:\n    environment:\n${LITERAL}\n${image}    restart: unless-stopped\n${name === "postgres" ? DATA : ""}`
const VOLUMES = `volumes:
  postgres-data:
    name: portfolio_postgres-data
    external: true
  signoz-metadata-data:
    name: portfolio_signoz-metadata-data
`
const render = (names = EVERY, volumes = VOLUMES, own = (name: string) => service(name)): string =>
  `name: portfolio\nservices:\n${names.map(own).join("")}networks:\n  net-api-pg:\n    name: portfolio-net-api-pg\n${volumes}`

// The mounts of the database as Compose tells them in JSON, and the ones that other services have there.
type Mount = Record<string, unknown>
const OWN: Mount = {
  ...{ type: "volume", source: "postgres-data", target: "/var/lib/postgresql", volume: {} },
}
const GATE: Mount = {
  ...{ type: "bind", source: "/run/portfolio-firewall/loaded", target: "/run/portfolio-firewall" },
  ...{ read_only: true, bind: { create_host_path: false } },
}
const TELEMETRY: Mount = { ...OWN, source: "signoz-metadata-data" }
const mounting = (
  postgres: object,
  name: unknown = "portfolio_postgres-data",
  change = (services: Record<string, unknown>) => services
): string => {
  const services = change({
    ...Object.fromEntries(EVERY.map((one) => [one, { image: imageOf(one) }])),
    ...{
      postgres: { image: imageOf("postgres"), ...postgres },
      "signoz-metadata-db": { image: imageOf("signoz-metadata-db"), volumes: [TELEMETRY] },
    },
  })
  const volumes = {
    "other-data": { name: `portfolio-${SENTINEL}` },
    "postgres-data": { name, external: true },
    "signoz-metadata-data": { name: "portfolio_signoz-metadata-data" },
  }
  return `${JSON.stringify({ name: "portfolio", services, volumes }, null, 2)}\n`
}
// What Compose tells of a project of this file, which mounts the volume that it declares.
const mountOf = (text: string, mounts = [GATE, OWN]): string => {
  const refs = new Map<string, string>()
  const block = /^services:\n([^]*?)^networks:$/m.exec(text)?.[1] ?? ""
  const blocks = block.matchAll(/^ {2}([\w-]+):\n((?: {4}[^\n]*\n)*)/gm)
  for (const [, service = "", fields = ""] of blocks) {
    const value = /^ {4}image: (.+)$/m.exec(fields)?.[1]
    if (value) refs.set(service, value.startsWith('"') ? (JSON.parse(value) as string) : value)
  }
  return mounting(
    { volumes: mounts },
    /^ {2}postgres-data:\n {4}name: (.*)$/m.exec(text)?.[1],
    (services) =>
      Object.fromEntries(
        EVERY.map((service) => [
          service,
          { ...(services[service] as object), image: refs.get(service) },
        ])
      )
  )
}

type Answer = { out?: string; err?: string; status?: number }
type Reading = "render" | "mount" | "images" | "postgres" | "whole"
const READINGS: readonly Reading[] = ["render", "mount", "images", "postgres"]
const GOOD: Record<Reading, string> = {
  render: render(),
  mount: mountOf(render()),
  images: `${PRODUCT.map(imageOf).join("\n")}\n`,
  postgres: `${imageOf("postgres")}\n`,
  // The images of every service, which only the restoration asks for.
  whole: `${EVERY.map(imageOf).join("\n")}\n`,
}

// What Compose tells in JSON of the project of GOOD.render, as far as these tests look at it.
const TOLD = `${JSON.stringify({ name: "portfolio", services: { "api-a": { environment: { TOKEN: SENTINEL } } } }, null, 2)}\n`

const PROJECT = "--context test compose --project-name portfolio --project-directory /opt/portfolio"
// The restoration names the Docker by its address, and asks for the project of its three jobs.
const HOSTED = PROJECT.replace("--context test", "--host unix:///run/test.sock")
const JOBS = ["erasure-export", "backup", "local-backup"]
const quote = (text: string): string => `'${text.replaceAll("'", String.raw`'\''`)}'`
const reply = ({ out = "", err = "", status = 0 }: Answer): string =>
  `printf '%s' ${quote(out)}; printf '%s' ${quote(err)} >&2; exit ${status}`

// The marker that frozen-config.py puts in a copy: a variable that nobody has, and its message.
const MARKER = /\{(FROZEN_[0-9a-f]+_\d+_(\d+)):\?([0-9a-f]+)\}/g
type Scene = {
  // Content of each file of /etc/portfolio, or null for one that does not exist.
  files?: Record<string, string | null>
  place?: (etc: string) => void
  // Shell commands of the first reading, before and after it opens the files.
  before?: (etc: string) => string
  after?: (etc: string) => string
  // Record which supplied paths can be opened, even when the actual reading stops at the first error.
  observeCopies?: boolean
  // What Compose does with a marker in a variable named ACTIVE or CONTROL, the ones that it expands.
  client?: string
  // The answers in JSON: the one of the marked copies, where @MARK@ stands for the marker, and the one of
  // the project that the first reading gave.
  verify?: Answer
  same?: Answer
  source?: (compose: string) => string | Buffer
  // The names of the files of --env-file, and the one of -f, in the place of the usual ones.
  named?: (etc: string) => readonly string[]
  file?: (path: string) => string
  // A change in the copy of each script that this test runs.
  helper?: (python: string) => string
  shell?: (text: string) => string
  // Options of the shell and variables that come with it, exported.
  flags?: readonly string[]
  // What is wrong with the capture before its first line runs.
  capture?: "absent" | "unreadable" | "no interpreter"
  inherited?: Record<string, string>
  // The answer of the start, and what Docker says of the volume to the real postgres-volume.sh. Without
  // it, a script that only tells its arguments is in the place of that one.
  up?: Answer
  volume?: Volume
  stderr?: "read-only" | "broken pipe"
  // The Docker command in the place of the usual one, and how the project is asked for: the usual way is
  // the one of the restoration. With `socket`, the descriptor 9 comes from outside and is a socket.
  command?: string
  channel?: (guard: string, root: string) => string
  socket?: boolean
  asked?: readonly string[]
  pullAfterFirst?: Answer
  // Shell commands of the client during the start and after the answer of the check of the volume, and
  // what Docker says to the other questions of start-guard.py. The identifier that the check leaves in
  // its file, and whether its container is still there.
  starting?: (root: string) => string
  // The same while it waits for the health, and when the volume is looked at after the start.
  looking?: (root: string) => string
  protecting?: (root: string) => string
  probing?: (root: string) => string
  address?: Answer
  healthy?: Answer
  listed?: Answer
  cid?: string
  lingers?: boolean
  // What the client does before it says whether that container is still there.
  asking?: string
  // A change in the copy of start-guard.py, which gets shorter phases, and what its folder has before it.
  guard?: (python: string) => string
  state?: (directory: string) => void
  // What happens before each other execution in the same place. Its results come in `later`.
  later?: readonly ((root: string) => void)[]
}
const CID = "9e".repeat(32)
const BOOTS = ["0a1b2c3d-0000-4000-8000-00000000000a", "0a1b2c3d-0000-4000-8000-00000000000b"]
type Container = { id: string; project?: string; service?: string; oneOff?: string }
type Volume = {
  // The containers on the volume before the start and after it.
  before?: readonly Container[]
  after?: readonly Container[]
  // The names of containers that are not on it.
  outside?: readonly string[]
  // Another answer to a list, by its moment and number: "before.1", "after.1", "after.2".
  lists?: Record<string, Answer>
  volumes?: Answer
  probe?: Answer
  // The containers that still run after their stop, and the ones whose stop fails.
  stays?: readonly string[]
  denied?: readonly string[]
  // Whether Docker also says a secret beside each answer.
  noisy?: boolean
}
const EXPANDS = `say "failed to read $path: line 1: required variable $name is missing a value: $why"`

// All that a process of these tests gets: the only program in the path is the stand-in of its folder.
const closed = (root: string) => ({
  PATH: join(root, "bin"),
  HOME: join(root, "home"),
  TMPDIR: join(root, "tmp"),
})

const DATABASE = "portfolio_postgres-data"
const NOISE = `${SENTINEL}\n`
// Give stderr one end of a pipe, after closing the other end. There is no reader to race with.
const UNWRITABLE_STDERR = `
import os
import subprocess
import sys

read_end, write_end = os.pipe()
target, unused = (read_end, write_end) if sys.argv[1] == "read-only" else (write_end, read_end)
os.close(unused)
sys.exit(subprocess.run(sys.argv[2:], stderr=target, check=False).returncode)
`
// The question whose answer has no free text: Docker compares the labels, and says only one of two words.
const LABEL = '.Label "com.docker.compose.'
const CLASSES = `{{.ID}} {{if and (eq (${LABEL}project") "portfolio") (eq (${LABEL}service") "postgres") (eq (${LABEL}oneoff") "False")}}product{{else}}other{{end}}`
// The part of the stand-in that answers about the volume, as Docker does: it cuts an identifier without
// --no-trunc, gives the labels as they are to any other question, line breaks too, and looks for a name
// before the start of an identifier. A container stops only for the list of the running ones, and an
// identifier is only written to a file of the test, never used in a path.
const volumeStandIn = (root: string, calls: string, own: Volume) => {
  const noise = own.noisy ? NOISE : ""
  const says = (answer: Answer = {}, out = noise) => reply({ out, err: noise, ...answer })
  const oneOf = (ids: readonly string[] = []) => quote(` ${ids.join(" ")} `)
  const lists = Object.entries(own.lists ?? {})
    .map(([at, answer]) => `    ${at}) ${says(answer, "")} ;;\n`)
    .join("")
  const shown = (containers: readonly Container[] = []) =>
    containers
      .map(({ id, project = "", service = "", oneOff = "" }) => {
        const labels = `${project}/${service}/${oneOff}`
        const kind = labels === "portfolio/postgres/False" ? "product" : "other"
        return `    show ${quote(id)} ${quote(labels)} ${kind}\n`
      })
      .join("")
  const functions = `show() {
  if [ "$asked" = running ]; then
    for one in $halted; do case $1 in "$one"*) return ;; esac; done
  fi
  id=$1
  [ -n "$whole" ] || [ "\${#id}" -ne 64 ] || id=$(printf '%.12s' "$id")
  if [ -n "$classes" ]; then printf '%s %s\\n' "$id" "$3"; else printf '%s|%s\\n' "$id" "$2"; fi
}
listed() {
  set -f
  asked=$1; whole=; classes=; phase=before; number=1
  case $2 in *' --no-trunc '*) whole=1 ;; esac
  case $2 in *${quote(CLASSES)}) classes=1 ;; esac
  if [ -e ${root}/upped ]; then
    phase=after
    while [ -e ${root}/list.$number ]; do number=$((number + 1)); done
    : > ${root}/list.$number
  fi
  echo "list $1" >> ${calls}
  case $phase.$number in
${lists}  esac
  printf '%s' ${quote(noise)} >&2
  halted=
  [ ! -e ${root}/halted ] || while IFS= read -r one; do halted="$halted $one"; done < ${root}/halted
  if [ $phase = before ]; then :
${shown(own.before)}  else :
${shown(own.after)}  fi
  exit 0
}
halt() {
  printf 'stop %s\\n' "$1" >> ${calls}
  case ${oneOf(own.outside)} in
    *" $1 "*) printf 'outside %s\\n' "$1" >> ${calls}; ${says()} ;;
  esac
  case ${oneOf(own.stays)} in *" $1 "*) ;; *) printf '%s\\n' "$1" >> ${root}/halted ;; esac
  case ${oneOf(own.denied)} in *" $1 "*) ${says({ status: 1 })} ;; esac
  ${says()}
}`
  const volumes = says({ out: `${DATABASE}\nother-${SENTINEL}\n`, ...own.volumes })
  const cases = `  "--context test volume ls --quiet") echo volumes >> ${calls}; ${volumes} ;;
  "--context test ps --all "*"--filter volume=${DATABASE} --format "*) listed all "$*" ;;
  "--context test ps "*"--filter volume=${DATABASE} --format "*) listed running "$*" ;;
  "--context test container inspect --format {{.Id}} {{json .Config.StopTimeout}} "*) echo tolerances >> ${calls}
    shift 6; for one; do printf '%s null\\n' "$one"; done; ${says({ out: "" })} ;;
  "--context test stop $last") halt "$last" ;;`
  return { functions, cases }
}

const run = (
  mode: "check" | "up" | "project" | "prepare",
  answers: Partial<Record<Reading, Answer>> = {},
  inspect = `printf 'digest:"%s"\\nend\\n' "$last"`,
  scene: Scene = {}
) => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-render-"))
  try {
    const etc = join(root, "env")
    for (const name of ["bin", "env", "home", "seen", "tmp"]) mkdirSync(join(root, name))
    const files: Record<string, string | null> = {
      ...{ "portfolio.env": "A=1\n", "api.env": `TOKEN='${SENTINEL}'\n` },
      ...scene.files,
    }
    for (const [name, text] of Object.entries(files)) {
      if (text !== null) writeFileSync(join(etc, name), text)
    }
    scene.place?.(etc)
    const { source = (text) => text, helper = (text) => text } = scene
    const compose = source(versioned.replaceAll("/etc/portfolio", etc))
    assert.doesNotMatch(compose.toString(), /\/etc\/portfolio/)
    writeFileSync(join(root, "compose.production.yml"), compose)

    const good = {
      ...GOOD,
      mount: mountOf(answers.render?.out ?? GOOD.render),
    }
    const answer = (reading: Reading) => reply({ out: good[reading], ...answers[reading] })
    const verified = reply({ out: TOLD, ...scene.verify }).replaceAll("@MARK@", `'"$mark"'`)
    const derived = `${PROJECT} --env-file /dev/null -f -`
    const calls = join(root, "calls")
    const { volume } = scene
    const standIn = volume ? volumeStandIn(root, calls, volume) : { functions: "", cases: "" }
    const noise = volume?.noisy ? { out: NOISE, err: NOISE } : {}
    const probed = reply({ ...noise, ...volume?.probe })
    const every = `${PRODUCT.join("\n")}\nsignoz-ui\n`
    const label = (name: string) => `--filter label=com.docker.compose.${name}`
    const ofProject = `--context test ps --all ${label("project=portfolio")} ${label("oneoff=False")}`
    const servicesOf = '--format {{.Label "com.docker.compose.service"}}'
    const started = reply({ ...(volume?.noisy ? { out: NOISE, err: NOISE } : {}), ...scene.up })
    const pulled = reply({ out: NOISE, err: NOISE })
    const pullAfterFirst = reply({ out: NOISE, err: NOISE, ...scene.pullAfterFirst })
    const observeCopies = scene.observeCopies
      ? `for file in $files; do
  kind=\${file%%:*}; path=\${file#*:}
  access=unavailable
  if [ ! -d "$path" ] && true 2>/dev/null < "$path"; then access=readable; fi
  printf '%s %s %s\\n' "$kind" "$access" "$path" >> ${root}/copies-seen
done`
      : ":"
    // It reads with the shell alone, because there is no other program in the path. What is left after
    // the last line break is kept as it came.
    writeFileSync(
      join(root, "bin/docker"),
      `#!/bin/sh
printf '%s\\n' "$*" >> ${root}/arguments
export -p >> ${root}/exported
[ ! -e /proc/self/fd/9 ] || echo "the channel" >> ${root}/probes
keep() { { while IFS= read -r line; do printf '%s\\n' "$line"; done; printf '%s' "$line"; } > "${root}/$1"; }
say() { printf '%s\\n' "$1" >&2; exit 1; }
files_of() {
  path=
  while IFS= read -r line; do
    case $line in
      '  control:') stage=control ;;
      '      - path: '*) path=\${line#*: } ;;
      '        required: false') [ -z "$path" ] || [ ! -e "$path" ] || files="$files env_file:$path"; path= ;;
      '        required: true') [ -z "$path" ] || files="$files env_file:$path"; path= ;;
    esac
  done
}
configure() {
  stage=render; files=; source=; previous=
  for word; do
    case $previous in --env-file) files="$files --env-file:$word" ;; -f) source=$word ;; esac
    previous=$word
  done
  first=
  [ -e ${root}/started ] || { first=1; : > ${root}/started; ${scene.before?.(etc) ?? ":"}; }
  number=1
  while [ -e ${root}/seen/$number.given ]; do number=$((number + 1)); done
  if [ "$source" = - ]; then keep seen/$number.given; else keep seen/$number.given < "$source"; fi
  files_of < ${root}/seen/$number.given
  ${observeCopies}
  index=0; marked=; mark=
  for file in $files; do
    kind=\${file%%:*}; path=\${file#*:}; index=$((index + 1))
    [ -r "$path" ] && [ ! -d "$path" ] || say "env file $path not found ${SENTINEL}"
    printf '%s\\n' "$path" >> ${root}/paths
    keep seen/$number.$index < "$path"
    while IFS= read -r line; do
      case $line in *'{FROZEN_'*':?'*) marked="$marked$kind:$path $line
" ;; esac
    done < "$path"
  done
  [ -z "$first" ] || { ${scene.after?.(etc) ?? ":"}; }
  for file in $files; do
    { printf '# written\\n' >> "\${file#*:}"; } 2>/dev/null && echo "written" >> ${root}/probes
  done
  if [ "$stage" = control ]; then
    for file in $files; do stage="control \${file%%:*}"; done
  elif [ -n "$marked" ]; then stage=verify
  elif [ "$previous" = json ]; then stage=same
  fi
  case "$stage $previous" in
    "verify json" | "same json" | "render config" | control*config) ;;
    *) echo "unexpected form of $stage" >> ${calls}; exit 97 ;;
  esac
  echo "$stage" >> ${calls}
  echo "$stage" > ${root}/seen/$number.stage
  while IFS= read -r line; do
    name=FROZEN_\${line#*'{FROZEN_'}; name=\${name%%:*}
    why=\${line#*"$name:?"}; why=\${why%%'}'*}
    [ -z "$line" ] || mark="{$name:?$why}"
    path=\${line#*:}; path=\${path%% *}
    case $line in *' ACTIVE'*=* | *' CONTROL='*) ${scene.client ?? EXPANDS} ;; esac
  done <<LINES
$marked
LINES
  case $stage in
    control*) echo "name: ${SENTINEL}"; exit 0 ;;
    verify) ${verified} ;;
    same) ${reply({ out: TOLD, ...scene.same })} ;;
  esac
  ${answer("render")}
}
closed() {
  while IFS= read -r path; do [ ! -e "$path" ] || echo "still there" >> ${root}/probes; done < ${root}/paths
}
# As a real one, it does not take a text that ends in half a key.
parses() {
  row=
  while IFS= read -r one || [ -n "$one" ]; do
    case $one in *[!\\ ]*) row=$one ;; esac
  done < ${root}/whole
  case $row in *:*) ;; *) say "yaml: could not find expected ':' after $row ${SENTINEL}" ;; esac
}
${standIn.functions}
for last; do :; done
# The record as it is on disk now, for what the test looks at later.
recorded() {
  [ ! -e ${root}/state/attempt.json ] || while IFS= read -r line || [ -n "$line" ]; do
    printf '%s %s\\n' "$1" "$line" >> ${root}/records
  done < ${root}/state/attempt.json
}
case "$*" in
  "--context test ps --all "*"--filter volume="*) [ ! -e ${root}/upped ] || { ${scene.protecting?.(root) ?? ":"}; } ;;
esac
case "$*" in
  "--context test context inspect --format {{.Endpoints.docker.Host}} test") echo address >> ${calls}; recorded address; ${reply({ out: "unix:///run/test.sock\n", ...scene.address })} ;;
  "--context test run --rm --pull never --cidfile ${root}/state/probe-"*".cid --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --user postgres --entrypoint grep --mount type=volume,src=${DATABASE},dst=/var/lib/postgresql,readonly,volume-nocopy "*" -qx 18 /var/lib/postgresql/18/docker/PG_VERSION") echo probe >> ${calls}; recorded probe
    [ ! -e "$8" ] || exit 125
    printf '%s' ${quote(scene.cid ?? CID)} > "$8"; ${scene.probing?.(root) ?? ":"}; ${probed} ;;
  "--context test ps --all --no-trunc --quiet --filter id=${CID}") echo gone >> ${calls}; ${scene.asking ?? ":"}; ${reply({ out: scene.lingers ? `${CID}\n` : "" })} ;;
  ${quote(`${ofProject} --filter health=healthy ${servicesOf}`)}) echo healthy >> ${calls}; recorded healthy; ${scene.looking?.(root) ?? ":"}; ${reply({ out: every, ...scene.healthy })} ;;
  ${quote(`${ofProject} ${servicesOf}`)}) echo listed >> ${calls}; ${reply({ out: every, ...scene.listed })} ;;
${standIn.cases}
  ${quote(`${derived} --profile * config --format json`)} | ${quote(`${HOSTED} --env-file /dev/null -f - --profile * config --format json`)})
    echo mount >> ${calls}; closed; keep mount; ${answer("mount")} ;;
  ${quote(`${derived} config --images ${PRODUCT.join(" ")}`)}) echo images >> ${calls}; closed; keep images; ${answer("images")} ;;
  ${quote(`${derived} config --images postgres`)}) echo postgres >> ${calls}; closed; keep postgres; ${answer("postgres")} ;;
  "--context test image inspect --format "*) echo "inspect $last" >> ${calls}; ${inspect} ;;
  "--context test image pull "*)
    shift 4
    [ "\${1:-}" != --quiet ] || shift
    [ "\${1:-}" != -- ] || shift
    if [ "$#" -eq 1 ]; then
      printf 'pull %s\\n' "$1" >> ${calls}
      if [ -e ${root}/pulled ]; then ${pullAfterFirst}; fi
      : > ${root}/pulled
      ${pulled}
    fi
    echo "unexpected pull arguments" >> ${calls}; exit 97 ;;
  ${quote(`${derived} up -d --pull never --remove-orphans ${PRODUCT.join(" ")}`)}) echo up >> ${calls}; echo $PPID > ${root}/guarding; recorded up; closed; keep up; : > ${root}/upped; ${scene.starting?.(root) ?? ":"}; ${started} ;;
  ${quote(`${HOSTED} --env-file /dev/null -f - --profile * config --images`)}) echo whole >> ${calls}; closed; keep whole; parses; ${answer("whole")} ;;
  "${PROJECT} --env-file "*" --profile * config" | "${PROJECT} --env-file "*" --profile * config --format json") configure "$@" ;;
  "${HOSTED} --env-file "*" --profile * config" | "${HOSTED} --env-file "*" --profile * config --format json") configure "$@" ;;
  *) echo "unexpected $*" >> ${calls}; exit 97 ;;
esac
`,
      { mode: 0o700 }
    )
    const { shell = (text) => text } = scene
    const original = readFileSync(SCRIPT, "utf8")
    if (scene.shell) assert.notEqual(shell(original), original, "the change is in the script")
    const interpreter =
      scene.capture === "no interpreter" ? `${root}/bin/absent` : "/usr/bin/python3"
    writeFileSync(
      join(root, "release-images.sh"),
      shell(original).replaceAll("/usr/bin/python3", interpreter)
    )
    if (existsSync(HELPER)) {
      const python = readFileSync(HELPER, "utf8")
      if (scene.helper) assert.notEqual(helper(python), python, "the change is in the helper")
      writeFileSync(join(root, "frozen-config.py"), helper(python))
    }
    const state = join(root, "state")
    mkdirSync(state, { mode: 0o700 })
    writeFileSync(join(root, "boot_id"), `${BOOTS[0]}\n`)
    if (existsSync(GUARD)) {
      const python = readFileSync(GUARD, "utf8")
        .replace('"/var/lib/portfolio/start-guard"', JSON.stringify(state))
        .replace('"/proc/sys/kernel/random/boot_id"', JSON.stringify(join(root, "boot_id")))
      const { guard = (text) => text } = scene
      if (scene.guard) assert.notEqual(guard(python), python, "the change is in the guard")
      assert.ok(!/"\/var\/lib\/portfolio|"\/proc\/sys/.test(python), "no place of the host")
      writeFileSync(join(root, "start-guard.py"), guard(python))
    }
    scene.state?.(state)
    if (scene.capture === "absent") rmSync(join(root, "frozen-config.py"))
    if (scene.capture === "unreadable") chmodSync(join(root, "frozen-config.py"), 0)
    if (volume) {
      copyFileSync(join(COMPOSE, "postgres-volume.sh"), join(root, "postgres-volume.sh"))
    } else {
      writeFileSync(
        join(root, "postgres-volume.sh"),
        `echo "volume $*" >> ${calls}\n[ "$1" != all ] || echo ${CID} product\n`
      )
    }
    const given = ["portfolio.env", ...(files["signoz.env"] ? ["signoz.env"] : [])]
    const names = scene.named?.(etc) ?? given.map((name) => `${etc}/${name}`)
    const envFiles = names.map((path) => `--env-file ${path}`).join(" ")
    const file = `${root}/compose.production.yml`
    const own = `${envFiles} -f ${scene.file?.(file) ?? file}`
    const command = scene.command ?? (mode === "project" ? HOSTED : PROJECT)
    const asked = scene.asked ?? (mode === "project" ? JOBS : PRODUCT)
    const args = [mode, "docker", ...`${command} ${own}`.split(" "), "--", ...asked]
    assert.doesNotMatch(args.join(" "), /\/etc\/portfolio/)
    // The restoration keeps the project in a variable, and only after the script ended well. The dot
    // keeps its last line breaks. Only a test writes that variable to a file.
    const { channel = (guard) => `${guard} 9>&1 >/dev/null` } = scene
    writeFileSync(
      join(root, "consumer.sh"),
      `answer=$({ ${channel(`/bin/sh ${root}/release-images.sh "$@"`, root)}; } && printf .) && status=0 || status=$?
printf '%s' "$answer" > ${root}/answer
[ ! -e ${root}/paths ] || while IFS= read -r path; do
  [ ! -e "$path" ] || echo "still there" >> ${root}/probes
done < ${root}/paths
exit $status
`
    )
    const script = mode === "project" ? "consumer.sh" : "release-images.sh"
    const invocation = ["/bin/sh", ...(scene.flags ?? []), join(root, script), ...args]
    const [program = "", ...parameters] = scene.stderr
      ? ["/usr/bin/python3", "-I", "-B", "-c", UNWRITABLE_STDERR, scene.stderr, ...invocation]
      : invocation
    const invoke = () =>
      spawnSync(program, parameters, {
        cwd: root,
        encoding: "utf8",
        env: { ...scene.inherited, ...closed(root) },
        stdio: Array.from({ length: scene.socket ? 10 : 3 }, () => "pipe" as const),
        // Far above any of them, and the process that is ended is the one of this test.
        timeout: 60_000,
        killSignal: "SIGKILL",
      })
    const result = invoke()
    const read = (name: string): string =>
      existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : ""
    // The standard input of each reading and the files that it opened, in order.
    const seen: { stage: string; given: string; texts: string[] }[] = []
    for (let number = 1; existsSync(join(root, `seen/${number}.stage`)); number += 1) {
      const texts: string[] = []
      while (existsSync(join(root, `seen/${number}.${texts.length + 1}`))) {
        texts.push(read(`seen/${number}.${texts.length + 1}`))
      }
      const stage = read(`seen/${number}.stage`).trim()
      seen.push({ stage, given: read(`seen/${number}.given`), texts })
    }
    const callsOf = () => read("calls").split("\n").slice(0, -1)
    const first = callsOf()
    const left = () => ({ files: readdirSync(state).sort(), record: read("state/attempt.json") })
    const after = left()
    const records = read("records")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [at = "", ...text] = line.split(" ")
        return { at, stage: (JSON.parse(text.join(" ")) as { stage: string }).stage }
      })
    const later = (scene.later ?? []).map((happens) => {
      happens(root)
      for (const name of ["calls", "upped", "list.1", "list.2", "list.3", "halted"]) {
        rmSync(join(root, name), { force: true })
      }
      const { status, stdout, stderr } = invoke()
      return { status, stdout, stderr, calls: callsOf(), ...left() }
    })
    return {
      ...{ status: result.status, stdout: result.stdout, stderr: result.stderr },
      ...{ calls: first, records, later, left: after },
      copies: read("copies-seen").split("\n").slice(0, -1),
      ...{ arguments: read("arguments"), etc, probes: read("probes"), seen },
      given: { images: read("images"), postgres: read("postgres"), up: read("up") },
      // What the restoration keeps, and what got to a place that is not its channel.
      ...{
        ...{ root, whole: read("whole"), mount: read("mount") },
        exported: read("exported"),
        answer: read("answer"),
        astray: `${read("astray")}${result.output[9] ?? ""}`,
      },
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const MODES = ["check", "up"] as const

describe("manual preparation by digest (Spec 004, 8.5 B1, T45)", () => {
  const digest = `@sha256:${"e".repeat(64)}`
  const last = "rum-b"
  const reference = `registry.test:5000/portfolio/rum:release-2${digest}`
  const withLast = (image: string) => {
    const referenceFor = (name: string) => (name === last ? image : imageOf(name))
    // The JSON contains the strings themselves, even when the first render needs YAML quotes.
    const text = render(EVERY, VOLUMES, (name) =>
      service(name, `    image: ${JSON.stringify(referenceFor(name))}\n`)
    )
    return {
      render: { out: text },
      mount: { out: mountOf(text) },
      images: { out: `${PRODUCT.map(referenceFor).join("\n")}\n` },
      whole: { out: `${EVERY.map(referenceFor).join("\n")}\n` },
    }
  }
  const assertRefused = (result: ReturnType<typeof run>, label: string) => {
    assert.ok(result.status !== null && result.status !== 0, label)
    assert.match(result.stderr, /^release images: [^\n]+\n$/, label)
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /SENTINEL|\bpronto\b|registry\.test|@sha256:/,
      label
    )
    assert.ok(!result.calls.some((call) => call.startsWith("unexpected")), label)
  }

  it("validates the captured project, pulls only its digests and admits them after every pull", () => {
    assert.equal(PRODUCT.at(-1), last)
    const captured = withLast(reference)
    const {
      status,
      stdout,
      stderr,
      calls,
      arguments: args,
      etc,
      given,
      mount,
    } = run("prepare", captured, undefined, {
      after: (path) => `printf 'A=late\\n' > '${path}/portfolio.env'
printf 'changed\\n' > '${path}/../compose.production.yml'`,
    })
    assert.equal(status, 0, stderr)
    assert.doesNotMatch(stdout + stderr, /SENTINEL|registry\.test|@sha256:/)
    const pulls = calls.filter((call) => call.startsWith("pull "))
    const inspections = calls.filter((call) => call.startsWith("inspect "))
    const references = [
      ...new Set(PRODUCT.map((name) => (name === last ? reference : imageOf(name)))),
    ]
    assert.deepEqual(new Set(pulls), new Set(references.map((image) => `pull ${image}`)))
    assert.deepEqual(new Set(inspections), new Set(references.map((image) => `inspect ${image}`)))
    const firstPull = calls.findIndex((call) => call.startsWith("pull "))
    const readings = calls.slice(0, firstPull)
    for (const reading of ["render", "mount", "images"])
      assert.ok(readings.includes(reading), reading)
    assert.deepEqual(
      calls.slice(firstPull),
      [...pulls, ...inspections],
      "pulls finish before admission"
    )
    assert.ok(!calls.some((call) => /^(?:unexpected|volume |up$)/.test(call)))
    assert.equal(calls.filter((call) => call === "render").length, 1)
    assert.ok(!args.includes(etc), "none of the clients reopen the originals")
    assert.equal(mount, captured.render.out)
    assert.equal(given.images, captured.render.out)
    assert.equal(given.up, "")
  })

  it("refuses malformed input or a bad last reference before any pull or inspection", () => {
    const answers: readonly (readonly [string, Partial<Record<Reading, Answer>>])[] = [
      ["warning with status zero", { render: { err: NOISE } }],
      ["short image inventory", { images: { out: PRODUCT.slice(0, -1).map(imageOf).join("\n") } }],
      ["invalid port", withLast(`registry.test:invalid/rum${digest}`)],
      ["port out of range", withLast(`registry.test:65536/rum${digest}`)],
      ["invalid repository path", withLast(`registry.test/portfolio//rum${digest}`)],
      ["invalid tag", withLast(`registry.test/portfolio/rum:-tag${digest}`)],
      ["option instead of a repository", withLast(`--all-tags${digest}`)],
      ["test-content name", withLast(`registry.test/portfolio-web-test-content:tag${digest}`)],
      ["invalid digest", withLast(`registry.test/rum${digest.slice(0, -1)}Z`)],
      ["two digests", withLast(`registry.test/rum${digest}${digest}`)],
    ]
    for (const [name, answer] of answers) {
      const result = run("prepare", answer)
      assertRefused(result, name)
      assert.ok(result.calls.includes("render"), name)
      assert.ok(!result.calls.some((call) => /^(?:pull |inspect |volume |up$)/.test(call)), name)
    }
  })

  it("validates the effective database volume before inspecting or pulling any image", () => {
    const withVolume = (name: string) => ({
      render: { out: GOOD.render.replace(`name: ${DATABASE}`, `name: ${name}`) },
    })
    for (const name of [DATABASE, "portfolio-a", `portfolio-${"a9-".repeat(18)}`]) {
      const result = run("prepare", withVolume(name))
      assert.equal(result.status, 0, result.stderr)
      assert.ok(
        result.calls.some((call) => call.startsWith("pull ")),
        name
      )
      assert.ok(!result.calls.some((call) => /^(?:volume |up$)/.test(call)), name)
    }
    for (const name of [
      "other-project",
      "portfolio-",
      "portfolio-A",
      `portfolio-${"x".repeat(55)}`,
    ]) {
      const input = withVolume(name)
      const result = run("prepare", input)
      assertRefused(result, name)
      assert.equal(result.stdout, "", name)
      assert.match(result.stderr, /effective database volume/)
      assert.ok(!result.stderr.includes(name), name)
      assert.deepEqual(result.calls, ["render", "mount"], name)
    }
    assert.equal(
      run("check", withVolume("other-project")).status,
      0,
      "check keeps its own contract"
    )
  })

  it("refuses a change to just the database mount before inspecting or pulling images", () => {
    const input = { mount: { out: mountOf(GOOD.render, [GATE, TELEMETRY]) } }
    const refusal = run("prepare", input)
    assert.deepEqual(
      [refusal.status, refusal.stdout, refusal.stderr],
      [
        1,
        "",
        "release images: the database of the project does not mount its own volume, whole and alone\n",
      ]
    )
    assert.deepEqual(refusal.calls, ["render", "mount"])

    const helper = (text: string) =>
      text.replace(
        "name = volume_mounted(project, services)",
        'name = project["volumes"]["postgres-data"]["name"] if mode == "prepare" else volume_mounted(project, services)'
      )
    const unguarded = run("prepare", input, undefined, { helper })
    assert.equal(unguarded.status, 0, unguarded.stderr)
    assert.ok(unguarded.calls.includes(`pull ${imageOf("postgres")}`))
    assert.ok(unguarded.calls.includes(`inspect ${imageOf("postgres")}`))
    assert.equal(run("up", input, undefined, { helper }).status, 1, "only prepare lost its guard")
  })

  it("uses a quoted bracketed registry and tag in all four modes", () => {
    const image = `[2001:db8::1]:5000/portfolio/rum:Release_2${digest}`
    const input = withLast(image)
    for (const mode of ["prepare", "check", "up", "project"] as const) {
      const result = run(mode, input)
      assert.equal(result.status, 0, `${mode}: ${result.stderr}`)
      assert.equal(result.calls.includes(`pull ${image}`), mode === "prepare", mode)
      assert.equal(result.calls.includes(`inspect ${image}`), mode !== "project", mode)
      if (mode === "up") assert.equal(result.given.up, input.render.out)
      if (mode === "project") {
        assert.equal(result.answer, `${DATABASE}\n${input.render.out}.`)
        assert.equal(result.stdout, "")
      }
    }
  })

  it("does not substitute the rendered image or an independent list for a missing JSON binding", () => {
    const image = `[2001:db8::1]:5000/portfolio/rum:Release_2${digest}`
    const input = withLast(image)
    const mount = { out: input.mount.out.replace(JSON.stringify(image), "null") }
    assert.notEqual(mount.out, input.mount.out)
    for (const mode of ["check", "up", "project"] as const) {
      const result = run(mode, { ...input, mount })
      assertRefused(result, mode)
      assert.match(result.stderr, /did not name an image for each service/, mode)
      assert.ok(!result.calls.some((call) => /^(?:pull |inspect |volume |up$)/.test(call)), mode)
      assert.equal(result.answer, "", mode)
    }
  })

  it("refuses duplicate JSON image keys even when their references agree", () => {
    const image = `[2001:db8::1]:5000/portfolio/rum:Release_2${digest}`
    const input = withLast(image)
    const field = `"image": ${JSON.stringify(image)}`
    const mount = { out: input.mount.out.replace(field, `${field}, ${field}`) }
    assert.notEqual(mount.out, input.mount.out)
    for (const mode of ["prepare", "check", "up", "project"] as const) {
      const result = run(mode, { ...input, mount })
      assertRefused(result, mode)
      assert.deepEqual(result.calls, ["render", "mount"], mode)
      assert.equal(result.answer, "", mode)
    }
  })

  it("does not accept a subset, extra service or duplicate on the manual command", () => {
    for (const asked of [
      PRODUCT.slice(0, -1),
      [...PRODUCT, "backup"],
      [...PRODUCT.slice(0, -1), "postgres"],
      [PRODUCT.join(" ")],
    ]) {
      const result = run("prepare", {}, undefined, { asked })
      assertRefused(result, asked.join(" "))
      assert.ok(
        !result.calls.some((call) => /^(?:pull |inspect |volume |up$)/.test(call)),
        asked.join(" ")
      )
    }
  })

  it("refuses a late pull error even when the local inspection would succeed", () => {
    const result = run("prepare", {}, undefined, { pullAfterFirst: { status: 37 } })
    assertRefused(result, "a second pull failed after the first succeeded")
    assert.ok(result.calls.filter((call) => call.startsWith("pull ")).length >= 2)
    assert.ok(!result.calls.some((call) => /^(?:inspect |volume |up$)/.test(call)))
  })

  it("refuses unreadable images, mismatched digests and each test-content mark after pulling", () => {
    const facts = `printf 'digest:"%s"\\nend\\n' "$last"`
    const refusals = [
      ["failed inspection", `${facts}; ${reply({ err: NOISE, status: 1 })}`],
      ["wrong digest", reply({ out: `digest:"registry.test/other${digest}"\nend\n` })],
      ["content mark even when empty", `printf 'label:"io.portfolio.content":""\\n'; ${facts}`],
      [
        "title mark",
        `printf 'label:"org.opencontainers.image.title":"portfolio-web-test-content"\\n'; ${facts}`,
      ],
    ] as const
    for (const [name, inspect] of refusals) {
      const result = run("prepare", {}, inspect)
      assertRefused(result, name)
      assert.ok(
        result.calls.some((call) => call.startsWith("pull ")),
        name
      )
      assert.ok(
        result.calls.some((call) => call.startsWith("inspect ")),
        name
      )
      assert.ok(!result.calls.some((call) => /^(?:volume |up$)/.test(call)), name)
    }
  })

  it("does not pull in check, up or project", () => {
    for (const mode of ["check", "up", "project"] as const) {
      const result = run(mode)
      assert.equal(result.status, 0, `${mode}: ${result.stderr}`)
      assert.ok(!result.calls.some((call) => /^(?:pull |unexpected)/.test(call)), mode)
    }
  })
})

// One line of its own words, no effect, and nothing asked after the reading that was refused.
const refuses = (reading: Reading, answer: Answer, says: RegExp, name: string): void => {
  for (const mode of MODES) {
    const { status, stdout, stderr, calls } = run(mode, { [reading]: answer })
    const label = `${mode} ${reading}: ${name}`
    assert.equal(status, 1, label)
    assert.equal(stdout, "", label)
    assert.doesNotMatch(stderr, /SENTINEL/, label)
    assert.match(stderr, /^release images: [^\n]+\n$/, label)
    assert.match(stderr, says, label)
    assert.deepEqual(calls, READINGS.slice(0, READINGS.indexOf(reading) + 1), label)
  }
}

describe("readings of the configuration before any image (Spec 004, 8.5)", () => {
  it("knows the product and every service of the versioned Compose file", () => {
    assert.equal(PRODUCT.length, 8)
    assert.ok(EVERY.length > PRODUCT.length && PRODUCT.every((name) => EVERY.includes(name)))
    const [, list = ""] = /^PROJECT="([^"]*)"$/m.exec(readFileSync(SCRIPT, "utf8")) ?? []
    assert.deepEqual(list.split(/\s+/).toSorted(), EVERY.toSorted())
  })

  it("takes a complete project in silence, and reads all of it before the first image", () => {
    const images = [...new Set(PRODUCT.map(imageOf))].map((image) => `inspect ${image}`)
    const checked = run("check")
    assert.deepEqual([checked.status, checked.stdout, checked.stderr], [0, "", ""])
    assert.deepEqual(checked.calls, [...READINGS, ...images])
    const started = run("up")
    assert.deepEqual([started.status, started.stdout, started.stderr], [0, "", ""])
    const volume = "docker test portfolio_postgres-data"
    assert.deepEqual(started.calls, [
      ...[...READINGS, ...images],
      `volume before ${volume}`,
      ...["address", "probe", "up", "healthy", "listed"],
      `volume all ${volume}`,
    ])
    assert.deepEqual(started.records, [
      { at: "probe", stage: "probe" },
      { at: "up", stage: "start" },
      { at: "healthy", stage: "protection" },
    ])
    assert.deepEqual(started.left, { files: [], record: "" })
  })

  it("reads the files once, and gives the same text to everything after it", () => {
    const { arguments: args, calls, etc, given, mount } = run("up")
    assert.equal(calls.filter((call) => call === "render").length, 1)
    assert.ok(!args.includes(etc), "Compose does not know where the files are")
    assert.deepEqual(given, { images: GOOD.render, postgres: GOOD.render, up: GOOD.render })
    assert.equal(mount, GOOD.render, "the mounts are the ones of the text that starts")
    assert.doesNotMatch(args, /SENTINEL/, "no value in an argument")
  })

  it("takes a project with or without a last line break, and changes no byte of it", () => {
    const block = `${GOOD.render}    labels:\n      LAST: |+\n        text`
    for (const text of [GOOD.render, block].flatMap((own) => {
      const bare = own.replace(/\n$/, "")
      return [bare, `${bare}\n`, `${bare}\n\n`, `${bare}\n\n\n`, `${bare}\n  `]
    })) {
      const label = JSON.stringify(text.slice(-24))
      assert.equal(run("check", { render: { out: text } }).status, 0, label)
      const { status, stderr, given } = run("up", { render: { out: text } })
      assert.deepEqual([status, stderr], [0, ""], label)
      assert.deepEqual(given, { images: text, postgres: text, up: text }, label)
    }
  })

  for (const reading of ["images", "postgres"] as const) {
    it(`takes the whole answer about ${reading} with or without a last line break`, () => {
      const bare = GOOD[reading].slice(0, -1)
      for (const out of [bare, `${bare}\n`]) {
        for (const mode of MODES) {
          const { status, stderr } = run(mode, { [reading]: { out } })
          assert.deepEqual([status, stderr], [0, ""], `${mode} ${JSON.stringify(out.slice(-6))}`)
        }
      }
    })
  }

  it("never repeats what Compose says when a reading fails", () => {
    const failures: readonly (readonly [string, RegExp])[] = [
      [`failed to read /etc/portfolio/api.env: line 3: "!TOKEN=${SENTINEL}"\n`, /environment file/],
      [
        `error while interpolating ${SENTINEL}: required variable ${SENTINEL} is missing a value\n`,
        /variable is missing/,
      ],
      [`Invalid template: "${SENTINEL}"\n`, /did not render/],
      ["", /did not render/],
    ]
    for (const reading of READINGS) {
      for (const [err, says] of failures) {
        for (const status of [1, 15, 125])
          refuses(reading, { err, status }, says, `${status} ${err}`)
      }
      // The answer of a reading that failed holds secrets too, and does not count.
      refuses(reading, { status: 1 }, /did not render/, "a whole answer")
      refuses(reading, { out: `${SENTINEL}\n`, status: 1 }, /did not render/, "its output")
    }
  })

  it("refuses a warning that ends well, even a blank one", () => {
    const warnings = [
      `level=warning msg="The \\"${SENTINEL}\\" variable is not set. Defaulting to a blank string."\n`,
      `level=warning msg="something new about ${SENTINEL}"\n`,
      ...["\n", "\n\n", " ", "\t\n", "\r\n", "."],
      // Whatever the script puts around an answer to tell it from the rest, a warning may say too.
      ...["answer:\n", `answer:\nlevel=warning msg="${SENTINEL}"\n`, "answer:\n\nend", "end"],
      ...[":", ":0:", ":1:", "0", "0\n"],
    ]
    for (const reading of READINGS) {
      for (const err of warnings) refuses(reading, { err }, /warned/, JSON.stringify(err))
    }
    // Also one that knows the size of the answer, or that repeats the whole of it.
    for (const reading of READINGS) {
      const size = GOOD[reading].length
      for (const err of [
        `:${size}:`,
        `:${size + 1}:`,
        GOOD[reading],
        `answer:\n${GOOD[reading]}`,
      ]) {
        refuses(reading, { err }, /warned/, `${JSON.stringify(err.slice(0, 20))} of ${size}`)
      }
    }
    refuses("render", { err: warnings[0] ?? "" }, /\$ outside single quotes/, "what to look at")
  })

  it("refuses a project without a service, an image or the volume of the database", () => {
    const without = (name: string) => render(EVERY.filter((other) => other !== name))
    const incomplete: Record<string, string> = {
      nothing: "",
      "only a blank line": "\n",
      "only its name": "name: portfolio\n",
      "no volume": render(EVERY, ""),
      "another volume": render(EVERY, VOLUMES.replace("  postgres-data:", "  other-data:")),
      "a volume without a name": render(
        EVERY,
        VOLUMES.replace("    name: portfolio_postgres-data\n", "")
      ),
      "a cut in the middle": render().slice(0, render().indexOf("  worker:")),
      ...Object.fromEntries(
        ["", "  postgres-data", "  postgres-data:\n    na", "  postgres-data:\n    name: "].map(
          (rest) => [`a cut at ${JSON.stringify(rest)}`, render(EVERY, `volumes:\n${rest}`)]
        )
      ),
      ...Object.fromEntries(EVERY.map((name) => [`no ${name}`, without(name)])),
      ...Object.fromEntries(
        PRODUCT.map((name) => [
          `no image of ${name}`,
          render(EVERY, VOLUMES, (one) => (one === name ? service(one, "") : service(one))),
        ])
      ),
      "two images of one service": render(EVERY, VOLUMES, (one) =>
        one === "worker" ? service(one, `    image: a\n    image: b\n`) : service(one)
      ),
    }
    for (const [name, out] of Object.entries(incomplete)) {
      refuses("render", { out }, /without every service|without the volume/, name)
    }
  })

  const lines = PRODUCT.map(imageOf)
  const other = `registry.test/${SENTINEL}@sha256:${"e".repeat(64)}`

  it("refuses a list with an image less, one more or half of the last one", () => {
    const last = lines.at(-1) ?? ""
    const postgres = imageOf("postgres")
    const answers: Record<"images" | "postgres", Record<string, readonly string[]>> = {
      images: {
        ...{ nothing: [], "one less": lines.slice(1), "no last one": lines.slice(0, -1) },
        ...{ "one more": [...lines, other], "one of them twice": [...lines, last] },
        "another in its place": [...lines.slice(1), other],
        "half of the last one": [...lines.slice(0, -1), last.slice(0, -1)],
      },
      postgres: {
        ...{ nothing: [], "another image": [other], "two images": [postgres, other] },
        ...{ "it twice": [postgres, postgres], "half of it": [postgres.slice(0, -1)] },
      },
    }
    for (const reading of ["images", "postgres"] as const) {
      for (const [name, own] of Object.entries(answers[reading])) {
        for (const end of ["", "\n"]) {
          const label = `${name}, then ${JSON.stringify(end)}`
          refuses(reading, { out: own.join("\n") + end }, /did not name/, label)
        }
      }
    }
  })

  it("refuses the image of a slot told as the one of another service", () => {
    for (const [from, to] of [
      ...[["api-b", "web-a"] as const, ["api-a", "worker"] as const],
      ...[["web-b", "rum-a"] as const, ["rum-a", "postgres"] as const],
    ]) {
      const moved = lines.with(PRODUCT.indexOf(from), imageOf(to))
      // As many lines and the same images: only how many times each one comes is different.
      assert.deepEqual([moved.length, new Set(moved)], [lines.length, new Set(lines)])
      refuses("images", { out: `${moved.join("\n")}\n` }, /did not name/, `${from} as ${to}`)
    }
  })

  it("refuses a blank line in a list", () => {
    for (const reading of ["images", "postgres"] as const) {
      const text = GOOD[reading]
      for (const out of ["\n", `\n${text}`, `${text}\n`, `${text}\n\n`, `${text} `]) {
        refuses(reading, { out }, /did not name/, JSON.stringify(out.slice(-12)))
      }
    }
    const between = [...lines.slice(0, 3), "", ...lines.slice(3)]
    refuses("images", { out: `${between.join("\n")}\n` }, /did not name/, "between two images")
  })

  it("takes the images of the services in any order, with the ones that two slots share", () => {
    assert.ok(new Set(lines).size < lines.length)
    for (const own of [
      lines.toReversed(),
      lines.toSorted(),
      [...lines.slice(3), ...lines.slice(0, 3)],
    ]) {
      for (const mode of MODES) {
        const { status, stderr } = run(mode, { images: { out: `${own.join("\n")}\n` } })
        assert.deepEqual([status, stderr], [0, ""], own.join(" "))
      }
    }
  })

  it("tells which service has a refused image, and never its reference", () => {
    const image = `registry.test/${SENTINEL}@sha256:${"d".repeat(64)}`
    const change = (text: string) => text.replaceAll(imageOf("worker"), image)
    const answers = { render: { out: change(GOOD.render) }, images: { out: change(GOOD.images) } }
    const only = (body: string) =>
      `case $last in *${SENTINEL}*) ${body} ;; *) printf 'digest:"%s"\\nend\\n' "$last" ;; esac`
    for (const [body, says] of [
      [
        `echo "Error: No such image: $last" >&2; exit 1`,
        "is not on this machine: download it first",
      ],
      [`echo "${SENTINEL}" >&2; exit 1`, "could not be read"],
      [`echo end`, "does not have the digest of its reference"],
      [
        `printf 'digest:"%s"\\nlabel:"io.portfolio.content":"${SENTINEL}"\\nend\\n' "$last"`,
        "has test content (label io.portfolio.content)",
      ],
    ] as const) {
      for (const mode of MODES) {
        const { status, stdout, stderr, calls } = run(mode, answers, only(body))
        assert.deepEqual([status, stdout], [1, ""], says)
        assert.equal(stderr, `release images: the image of worker ${says}\n`)
        assert.ok(
          calls.every((call) => /^(?:render|mount|images|postgres|inspect )/.test(call)),
          says
        )
      }
    }
  })
})

const AFTER = [
  ...READINGS.slice(1),
  ...[...new Set(PRODUCT.map(imageOf))].map((i) => `inspect ${i}`),
]
// Passes in silence, with these readings before the derived ones, and gives only the real project on.
const passes = (scene: Scene, before: readonly string[], name: string) => {
  const checked = run("check", {}, undefined, scene)
  assert.deepEqual([checked.status, checked.stdout, checked.stderr], [0, "", ""], name)
  assert.deepEqual(checked.calls, [...before, ...AFTER], name)
  const started = run("up", {}, undefined, scene)
  assert.deepEqual([started.status, started.stderr], [0, ""], name)
  assert.deepEqual(started.calls.slice(0, before.length), before, name)
  const { render: text } = GOOD
  assert.deepEqual(started.given, { images: text, postgres: text, up: text }, name)
  return started
}
// One fixed line, no name of a path or value, and nothing asked after the reading that was refused.
const stops = (scene: Scene, says: string, before: readonly string[], name: string): void => {
  for (const mode of MODES) {
    const { status, stdout, stderr, calls } = run(mode, {}, undefined, scene)
    const label = `${mode}: ${name}`
    assert.deepEqual([status, stdout], [1, ""], label)
    assert.equal(stderr, `release images: ${says}\n`, label)
    assert.deepEqual(calls, before, label)
  }
}

describe("one capture of each file (Spec 004, 8.5)", () => {
  const API = "ONE=first\nTWO='second'"

  it("knows by name only the environment files of the product", () => {
    const [, list = ""] = /^FILES = \(([^)]*)\)$/m.exec(readFileSync(HELPER, "utf8")) ?? []
    const names = [...list.matchAll(/"([^"]+)"/g)].map(([, name]) => name)
    const used = [...versioned.matchAll(/- path: \/etc\/portfolio\/(\S+)$/gm)].map(
      ([, name]) => name
    )
    assert.deepEqual(names.toSorted(), ["portfolio.env", "signoz.env", ...new Set(used)].toSorted())
  })

  it("gives Compose the bytes of the capture, also to two services, whatever happens to the file", () => {
    const write = (text: string) => (etc: string) => `printf '%s' ${quote(text)} > ${etc}/api.env`
    const files = { "api.env": API }
    for (const [name, scene] of Object.entries<Scene>({
      "no change": { files },
      changed: { files, before: write(`CHANGED=${SENTINEL}\n`) },
      "changed and back": { files, before: write("CHANGED=1\n"), after: write(API) },
      "a new optional file": {
        files,
        before: (etc) => `printf 'LATE=1\\n' > ${etc}/worker.env`,
      },
      "another Compose file": {
        files,
        before: (etc) => `printf 'services: {}\\n' > ${etc}/../compose.production.yml`,
      },
    })) {
      const { seen } = passes(scene, ["render"], name)
      const texts = seen[0]?.texts.filter((text) => text !== "")
      assert.deepEqual(texts, ["A=1\n", API, API], name)
    }
  })

  it("gives copies that nobody can write, and that end with the reading", () => {
    const { seen, probes } = passes({ files: { "api.env": API } }, ["render"], "a sealed copy")
    assert.equal(seen[0]?.texts.filter((text) => text === API).length, 2, "opened twice, and whole")
    assert.equal(probes, "", "the stand-in tried to write in each one, and looked for it later")
  })

  it("asks Compose to need every file, so that a copy cannot be taken for an absent one", () => {
    const path = "copies[os.fsdecode(found[1])]"
    const gone = (python: string) =>
      python.replace(
        `env_file(${path})`,
        `env_file(${path}.replace("/fd/", "/gone/", 1) if found[1].endswith(b"/api.env") else ${path})`
      )
    const says =
      "the Compose file did not render: its message is not shown, because it may repeat a secret"
    for (const api of [API, null]) {
      const worker = "CONTROL_COPY=readable\n"
      const scene = { files: { "api.env": api, "worker.env": worker }, observeCopies: true }
      const control = run("up", {}, undefined, scene)
      assert.deepEqual([control.status, control.stderr], [0, ""])
      assert.ok(control.calls.includes("up"))
      const first = control.seen[0]
      assert.ok(first)
      assert.ok(first.texts.includes(worker))
      const apiCopies = first.texts.filter((text) => text === (api ?? ""))
      if (api === null) {
        assert.ok(apiCopies.length >= 2, "absent optional files have readable empty copies")
      } else {
        assert.equal(apiCopies.length, 2)
      }
      assert.equal(control.copies.length, 1 + EVERY_ENV_FILE)
      for (const copy of control.copies) {
        assert.match(copy, /^(--env-file|env_file) readable \/proc\/\d+\/fd\/\d+$/)
      }

      for (const mode of MODES) {
        const result = run(mode, {}, undefined, { ...scene, helper: gone })
        const label = `${mode}: ${api === null ? "absent optional file" : "existing optional file"}`
        assert.deepEqual(
          [result.status, result.stdout, result.stderr],
          [1, "", `release images: ${says}\n`],
          label
        )
        assert.deepEqual(result.calls, [], label)
        assert.equal(result.copies.length, 1 + EVERY_ENV_FILE, label)
        assert.match(result.copies[0] ?? "", /^--env-file readable \/proc\/\d+\/fd\/\d+$/, label)
        const missing = result.copies.filter((copy) => copy.includes(" unavailable "))
        assert.equal(missing.length, 2, "both services need the same copy of api.env")
        assert.equal(missing[0], missing[1])
        assert.match(missing[0] ?? "", /^env_file unavailable \/proc\/\d+\/gone\/\d+$/)
        for (const copy of result.copies.filter((copy) => !missing.includes(copy))) {
          assert.match(copy, / readable \/proc\/\d+\/fd\/\d+$/, label)
        }
        assert.ok(
          result.copies.every((copy) => !copy.includes(result.etc)),
          "no original path"
        )
      }
    }
  })

  it("takes an absent optional file as an empty one, and refuses any other that it cannot read", () => {
    const { seen } = passes({ files: { "api.env": null } }, ["render"], "absent")
    assert.deepEqual(new Set(seen[0]?.texts), new Set(["A=1\n", ""]))
    const says = "api.env could not be read"
    const files = { "api.env": null }
    stops({ files, place: (etc) => mkdirSync(join(etc, "api.env")) }, says, [], "a folder")
    const link = (etc: string) => symlinkSync(join(etc, SENTINEL), join(etc, "api.env"))
    stops({ files, place: link }, says, [], "a link to nothing")
    if (process.getuid?.() !== 0) {
      stops({ place: (etc) => chmodSync(join(etc, "api.env"), 0) }, says, [], "no permission")
    }
    stops({ files: { "portfolio.env": null } }, "portfolio.env could not be read", [], "needed")
  })

  it("refuses a file that changes while it is read", () => {
    const during = (name: string, action: string) => (python: string) =>
      python.replace(
        "content = file.read()",
        `content = file.read(); path.endswith("${name}") and ${action}`
      )
    const says = "api.env changed while it was read"
    stops({ helper: during("api.env", "os.utime(path)") }, says, [], "written again")
    stops({ helper: during("api.env", "os.truncate(path, 1)") }, says, [], "cut")
    const other = "a file of the configuration changed while it was read"
    stops({ helper: during(".yml", "os.utime(path)") }, other, [], "the Compose file")
  })

  it("refuses when a copy cannot be made or sealed", () => {
    const says = "the configuration could not be kept in memory, or Docker did not start"
    for (const [from, to] of [
      ["os.memfd_create(", "os.memfd_absent("],
      ["fcntl.F_ADD_SEALS, SEALS", "fcntl.F_GET_SEALS"],
    ] as const) {
      stops({ helper: (python) => python.replace(from, to) }, says, [], from)
    }
  })

  const first = /^ {4}env_file:\n {6}- path: (\S+)\n {8}required: false$/m
  // Refused by the form of the Compose file, before any other file is read: reading one of these would
  // give another refusal.
  const unknown = (source: (text: string) => string | Buffer, name: string): void => {
    const files = { "portfolio.env": null, "api.env": null }
    const place = (etc: string) => {
      for (const own of Object.keys(files)) mkdirSync(join(etc, own))
    }
    stops({ files, place }, "portfolio.env could not be read", [], "the control")
    const compose = (text: string) => {
      const changed = source(text)
      assert.notEqual(changed, text, name)
      return changed
    }
    const says = "the Compose file reads files in a way that is not known"
    stops({ files, place, source: compose }, says, [], name)
  }

  it("refuses a Compose file that reads files in another way, before it reads any of them", () => {
    const named = (key: string) => (text: string) =>
      text.replace(
        first,
        (_, path: string) => `    ${key}:\n      - path: ${path}\n        required: false`
      )
    const top = (lines: string) => (text: string) => `${lines}\n${text}`
    for (const [name, source] of Object.entries<(text: string) => string | Buffer>({
      "a short form": (text) => text.replace(first, "    env_file: $1"),
      "a required file": (text) => text.replace(first, "    env_file:\n      - path: $1"),
      "another file of Compose": (text) => `include:\n  - other.yml\n${text}`,
      "an extended service": (text) => text.replace(first, "    extends: { file: x, service: y }"),
      // The same keys, as YAML also lets them be written.
      "env_file in quotes": named('"env_file"'),
      "env_file with an escape": named(String.raw`"env\u005ffile"`),
      "env_file with a short escape": named(String.raw`"env\x5ffile"`),
      "include in double quotes": top('"include":\n  - other.yml'),
      "include in single quotes": top("'include':\n  - other.yml"),
      "include with an escape": top(String.raw`"incl\x75de":` + "\n  - other.yml"),
      "include as an explicit key": top("? include\n: - other.yml"),
      "include with a tag": top("!!str include:\n  - other.yml"),
      "include in base64": top("!!binary aW5jbHVkZQ==:\n  - other.yml"),
      "include with an anchor": top("&key include:\n  - other.yml"),
      "include by an alias": top(String.raw`x-key: &key "incl\x75de"` + "\n*key :\n  - other.yml"),
      "include after a comment that ends in a carriage return": top("# x\rinclude:\n  - other.yml"),
      "extends in quotes": (text) => text.replace(first, '    "extends": { file: x, service: y }'),
      "label_file in quotes": (text) => text.replace(first, "    'label_file': x"),
      "label_file inside braces": (text) =>
        text.replace(/^services:$/m, "services:\n  other: { image: x, label_file: y }"),
      "another encoding": (text) => Buffer.from(`\ufeff${text}`, "utf16le"),
    })) {
      unknown(source, name)
    }
  })

  // The first entry stays as it is, and what comes with it is what counts.
  const second = "      - path: /other.env\n        required: false"
  for (const [name, rest] of Object.entries({
    "a second file": second,
    "a second file that is needed": "      - path: /other.env",
    "a second file in the short form": "      - /other.env",
    "a second file after a comment": `      # note\n${second}`,
    "a second file after a comment without indentation": `# note\n${second}`,
    "a second file after an empty line": `\n${second}`,
    "a second file after a line of spaces": `          \n${second}`,
    "a second file after comments and empty lines": `\n    # note\n\n        # note\n${second}`,
    "another field of the entry": "        format: raw",
    "another field after a comment and an empty line": "    # note\n\n        format: raw",
    "a value that goes on": "          more",
  })) {
    it(`refuses ${name}, before it reads any file`, () => {
      unknown((text) => text.replace(first, (whole) => `${whole}\n${rest}`), name)
    })
  }

  // The host finds the same file by each of these, and a list of names has it twice.
  const point = (path: string): string => path.replace(/\/(?=[^/]+$)/, "/./")
  const NAMES: Record<string, (path: string) => string> = {
    "a point": point,
    "two slashes": (path) => path.replace(/\/(?=[^/]+$)/, "//"),
    "two slashes at the start": (path) => `/${path}`,
    "three slashes at the start": (path) => `//${path}`,
    "its folder and back": (path) => path.replace(/\/([^/]+)\/(?=[^/]+$)/, "/$1/../$1/"),
    "another folder and back": (path) => path.replace(/\/(?=[^/]+$)/, "/none/../"),
    "a slash at the end": (path) => `${path}/`,
    "a point at the end": (path) => `${path}/.`,
  }
  // Another name in one of the entries: 1 is the one of api-a, and 2 the one of api-b, for the same file.
  const renamed = (entry: number, written: (path: string) => string) => (text: string) => {
    let at = 0
    return text.replace(new RegExp(first, "gm"), (whole: string, path: string) => {
      at += 1
      return at === entry ? whole.replace(path, () => written(path)) : whole
    })
  }
  const FORM = "the Compose file reads files in a way that is not known"
  const COMMAND = "the command is not the one of portfolio.service"
  // Every file of the configuration is a folder here, so opening one would give another refusal.
  const closedFiles: Scene = {
    files: { "portfolio.env": null, "api.env": null },
    place: (etc) => {
      for (const name of ["portfolio.env", "api.env"]) mkdirSync(join(etc, name))
    },
  }
  const opensNothing = (scene: Scene, says: string, name: string): void => {
    stops(scene, says, [], name)
    const result = run("project", {}, undefined, scene)
    assert.ok(result.answer === "" && result.astray === "", `project: ${name}: an empty channel`)
    assert.deepEqual(
      [result.status, result.stdout, result.stderr, result.calls],
      [1, "", `release images: ${says}\n`, []],
      `project: ${name}`
    )
  }

  it("would see a file that is opened in the tests of its names", () => {
    opensNothing(closedFiles, "portfolio.env could not be read", "the usual names")
  })

  for (const [name, written] of Object.entries(NAMES)) {
    it(`refuses a file named with ${name}, beside its usual name, and opens none`, () => {
      opensNothing({ ...closedFiles, source: renamed(2, written) }, FORM, "env_file")
      const named = (etc: string) => [`${etc}/portfolio.env`, written(`${etc}/portfolio.env`)]
      opensNothing({ ...closedFiles, named }, COMMAND, "--env-file")
    })
  }

  it("refuses another name alone, before the usual one, without its root or in -f", () => {
    opensNothing({ ...closedFiles, source: renamed(1, point) }, FORM, "the first entry")
    for (const named of [
      (etc: string) => [point(`${etc}/portfolio.env`)],
      (etc: string) => [point(`${etc}/portfolio.env`), `${etc}/portfolio.env`],
      () => ["env/portfolio.env"],
      () => ["./env/portfolio.env"],
    ]) {
      opensNothing({ ...closedFiles, named }, COMMAND, String(named))
    }
    opensNothing({ ...closedFiles, file: point }, COMMAND, "-f")
  })

  it("refuses the Compose file as an environment file, which would open it again", () => {
    const itself = (path: string) => join(path, "../../compose.production.yml")
    opensNothing({ ...closedFiles, source: renamed(1, itself) }, FORM, "env_file")
    const named = (etc: string) => [`${etc}/portfolio.env`, join(etc, "../compose.production.yml")]
    opensNothing({ ...closedFiles, named }, FORM, "--env-file")
  })

  // Something that happens as soon as the capture of a file ends, before the next one is opened.
  const KEPT = "        self.seen[identity] = "
  const after = (name: string, action: string) => (python: string) =>
    python.replace(KEPT, `        if path.endswith("/${name}"):\n            ${action}\n${KEPT}`)
  const late = (name: string) => after(name, 'open(path, "w").write("LATE=1\\n")')
  const nameless = (python: string) => python.replace("os.path.normpath(path) == path", "True")
  const twice = (python: string) => python.replace("if identity in self.seen:", "if False:")

  it("never has two versions of a file that changes after it was read", () => {
    const named = (etc: string) => [`${etc}/portfolio.env`, point(`${etc}/portfolio.env`)]
    for (const [name, scene, says] of [
      ["api.env", { source: renamed(2, point) }, FORM],
      ["portfolio.env", { named }, COMMAND],
    ] as const) {
      const files = { [name]: "ONE=1\n" }
      const usual = passes({ files, helper: late(name) }, ["render"], `${name}, by one name`)
      assert.ok(usual.seen[0]?.texts.includes("ONE=1\n"), name)
      assert.ok(!usual.seen[0]?.texts.includes("LATE=1\n"), name)
      opensNothing({ files, ...scene, helper: late(name) }, says, `${name}, by two names`)
      // The identity of the file refuses it too. Without both, this test sees two versions in one project.
      const known = (python: string) => nameless(late(name)(python))
      const changed = `${name} changed while it was read`
      opensNothing({ files, ...scene, helper: known }, changed, `${name}, by its identity`)
      const helper = (python: string) => twice(known(python))
      const { seen } = run("check", {}, undefined, { files, ...scene, helper })
      for (const text of ["ONE=1\n", "LATE=1\n"]) assert.ok(seen[0]?.texts.includes(text), name)
    }
  })

  // Two names that are right, and one file. The first one that is opened comes first.
  const LINKS = { "a symbolic link": symlinkSync, "a hard link": linkSync }
  const PAIRS: readonly (readonly [string, string, Scene["named"]?])[] = [
    ["api.env", "worker.env"],
    ["portfolio.env", "worker.env"],
    [
      "portfolio.env",
      "signoz.env",
      (etc) => ["portfolio.env", "signoz.env"].map((name) => `${etc}/${name}`),
    ],
  ]
  // The capture ends at once if it reads the bytes of a file by this name.
  const unread = (name: string) => (python: string) =>
    python.replace(
      "content = file.read()",
      `content = file.read(); path.endswith("/${name}") and sys.exit(9)`
    )
  const HIDDEN =
    "the Compose file did not render: its message is not shown, because it may repeat a secret"

  for (const [kind, link] of Object.entries(LINKS)) {
    for (const [name, alias, named] of PAIRS) {
      const files = { [name]: "ONE=1\n" }
      const place = (etc: string) => link(join(etc, name), join(etc, alias))
      const scene: Scene = { files, place, ...(named ? { named } : {}) }

      it(`takes ${kind} from ${alias} to ${name} as the same capture, and reads it once`, () => {
        const helper = unread(alias)
        const { seen } = passes({ ...scene, helper }, ["render"], alias)
        const copies = seen[0]?.texts.filter((text) => text === "ONE=1\n") ?? []
        const entries = [name, alias].map(
          (one) => versioned.split(`- path: /etc/portfolio/${one}\n`).length - 1
        )
        const expected = named ? 2 : entries.reduce((sum, one) => sum + Math.max(one, 1), 0)
        assert.equal(copies.length, expected, "every name has the bytes of the capture")
        const { status, stderr, answer } = run("project", {}, undefined, { ...scene, helper })
        assert.deepEqual([status, stderr], [0, ""], "project")
        assert.ok(answer === `${DATABASE}\n${GOOD.render}.`, "the whole project")
        // Another file with the same bytes is read, so this test sees a reading by that name.
        const other: Scene = { files: { ...files, [alias]: "ONE=1\n" }, helper }
        opensNothing({ ...other, ...(named ? { named } : {}) }, HIDDEN, "another file")
      })

      it(`refuses ${kind} from ${alias} to ${name} after a change, before it reads it again`, () => {
        const says = `${alias} changed while it was read`
        for (const [change, action] of Object.entries({
          "other bytes": 'open(path, "w").write("LATE=1\\n")',
          "the same bytes, and another time": "os.utime(path, (1, 1))",
        })) {
          const helper = (python: string) => unread(alias)(after(name, action)(python))
          opensNothing({ ...scene, helper }, says, change)
        }
      })
    }

    it(`refuses ${kind} to the Compose file, before it reads it again`, () => {
      for (const alias of ["api.env", "portfolio.env"]) {
        const place = (etc: string) => {
          const file = join(etc, "../compose.production.yml")
          // Its text comes later, to this same file.
          writeFileSync(file, "")
          link(file, join(etc, alias))
        }
        opensNothing({ files: { [alias]: null }, place, helper: unread(alias) }, FORM, alias)
      }
    })
  }

  it("takes a file that was put in the place of another one for what it is", () => {
    const files = { "api.env": "ONE=1\n" }
    const place = (etc: string) => {
      writeFileSync(join(etc, "next"), "LATE=1\n")
      symlinkSync(join(etc, "api.env"), join(etc, "worker.env"))
    }
    const helper = after("api.env", 'os.replace(os.path.dirname(path) + "/next", path)')
    const { seen } = passes({ files, place, helper }, ["render"], "replaced")
    for (const text of ["ONE=1\n", "LATE=1\n"]) assert.ok(seen[0]?.texts.includes(text), text)
  })

  it("has no file of the host open when the client starts, nor gives one to it", () => {
    const before = (etc: string) =>
      `for own in /proc/$PPID/fd/* /proc/$$/fd/*; do
    for file in ${etc}/*.env ${etc}/../compose.production.yml; do
      [ ! "$own" -ef "$file" ] || echo "a file of the host" >> ${etc}/../probes
    done
  done`
    assert.equal(passes({ before }, ["render"], "closed").probes, "")
    const helper = (python: string) => python.replace("file.close()", "pass")
    assert.match(run("check", {}, undefined, { before, helper }).probes, /a file of the host/)
  })

  it("takes comments and empty lines after the only entry, and leaves no path of the host", () => {
    const note = "\n\n        # note\n      # - path: /other.env\n\n# note\n"
    const source = (text: string) => text.replaceAll(new RegExp(first, "gm"), (own) => own + note)
    const { seen, etc } = passes({ source }, ["render"], "only comments")
    const given = seen[0]?.given ?? ""
    assert.equal(given.match(/^ {6}- path: \/proc\/\d+\/fd\/\d+$/gm)?.length, EVERY_ENV_FILE)
    assert.ok(!given.includes(`- path: ${etc}`))
  })

  it("takes any text in the comments that are whole lines, and gives it to Compose as it is", () => {
    const comment = '# include: other.yml\n  # "env_file": não é lido — ação, 日本, ✓\n'
    const source = (text: string) => comment + text
    const { seen } = passes({ source }, ["render"], "only comments")
    assert.ok(seen[0]?.given.startsWith(comment))
  })

  for (const [name, change] of Object.entries<string | Buffer>({
    // YAML may end the comment at each of these, or not take the file as this reads it.
    "a carriage return": "# não\rinclude: [other.yml]\n",
    "a next line": "# não\u0085include: [other.yml]\n",
    "a line separator": "# não\u2028include: [other.yml]\n",
    "a paragraph separator": "# não\u2029include: [other.yml]\n",
    "a form feed": "# não\finclude: [other.yml]\n",
    "a null": "# não\0include: [other.yml]\n",
    "a mark of byte order": "\ufeff# não\n",
    "bytes that are not UTF-8": Buffer.from("# n\u00e3o\n", "latin1"),
    // Not a comment, although it looks like one.
    "a space that is not one before the comment": "\u00a0# note\n",
    "a text out of the comments": "x-note: ação\n",
    "a text in a comment after a value": "x-note: a # ação\n",
  })) {
    it(`refuses ${name} in the Compose file, before it reads any file`, () => {
      unknown((text) => Buffer.concat([Buffer.from(change), Buffer.from(text)]), name)
    })
  }

  it("refuses a project that still names an environment file", () => {
    const out = GOOD.render.replace(
      "    restart: unless-stopped\n",
      `    env_file:\n      - path: /${SENTINEL}\n`
    )
    refuses("render", { out }, /still names an environment file/, "left in the project")
  })
})

describe("a $ that Compose replaces without a word (Spec 004, 8.5)", () => {
  const replaced = (file: string, line: number) =>
    `${file}, line ${line}: Compose would replace the $ there, so use single quotes`
  // What is asked until the markers say where a $ is replaced, and the whole of it when none is.
  const ONE = ["render", "control env_file", "verify"]
  const WHOLE = [...ONE, "same"]
  const PROVED =
    "Compose did not prove that it tells when it replaces a $, so no file with one is accepted"
  const literal = { "api.env": `LITERAL='${SENTINEL} $B'\n` }
  const active = { "api.env": `# first\nACTIVE=${SENTINEL}$B\n` }

  it("asks nothing more when no $ can start a name", () => {
    const text = `END=a$\nPRICE=R$ 5,00\nDIGIT=$5\nDOT="$."\nCALL=$(x)\nQUOTED='$'\nPAIR=a$$\n`
    const { seen } = passes({ files: { "api.env": text } }, ["render"], "no name")
    assert.ok(seen[0]?.texts.includes(text))
  })

  it("marks a copy only where a name starts, and changes no other byte of it", () => {
    const pairs = [
      ["ONE='a$B'", "ONE='a$<>B'"],
      ["# $B", "# $<>B"],
      ["TWO=x # ${B}", "TWO=x # $<>{B}"],
      ["END=a$", "END=a$"],
      ["PRICE='R$ 5'", "PRICE='R$ 5'"],
      ["DIGIT=$5", "DIGIT=$5"],
      ["PAIR=a$$B", "PAIR=a$$<>B"],
      ["THREE=$$$B", "THREE=$$$<>B"],
      [String.raw`ESCAPED="\$B"`, String.raw`ESCAPED="\$<>B"`],
      [String.raw`BOTH="\$$B"`, String.raw`BOTH="\$$<>B"`],
      ["NESTED='${A:-$_b}'", "NESTED='$<>{A:-$<>_b}'"],
      ["LINES='one", "LINES='one"],
      ["two $B'", "two $<>B'"],
    ] as const
    const text = pairs.map(([line]) => line).join("\n")
    const { seen } = passes({ files: { "api.env": text } }, WHOLE, "every form")
    assert.ok(seen[0]?.texts.includes(text), "the real project comes from the bytes of the file")
    const copy = seen[2]?.texts.find((own) => own.startsWith("ONE=")) ?? ""
    assert.equal(copy.replaceAll(MARKER, "<>"), pairs.map(([, line]) => line).join("\n"))
    for (const [index, line] of copy.split("\n").entries()) {
      for (const [, , number] of line.matchAll(MARKER)) assert.equal(Number(number), index + 1)
    }
  })

  it("gives the files of --env-file in their order and byte by byte, in every reading", () => {
    const files = {
      "portfolio.env": String.raw`ONE="a\$B \\ \n"` + "\r\nTWO='$B'",
      "signoz.env": String.raw`ONE='\$B' # "$B"` + "\n\n",
      "api.env": String.raw`X="\\\$B $$B"` + "\n",
    }
    const before = ["render", "control --env-file", "control env_file", "verify", "same"]
    const { seen, etc, arguments: args } = passes({ files }, before, "two files")
    const [first, last] = [seen[0], seen[3]]
    assert.ok(first && last)
    assert.deepEqual(first.texts.slice(0, 2), [files["portfolio.env"], files["signoz.env"]])
    assert.equal(first.texts.filter((text) => text === files["api.env"]).length, 2)
    assert.notDeepEqual(last.texts, first.texts)
    assert.deepEqual(
      last.texts.map((text) => text.replaceAll(MARKER, "")),
      first.texts
    )
    // On the standard input, the versioned file with a copy that is needed in the place of each path.
    const plain = (text: string) => text.replaceAll(/\/proc\/\d+\/fd\/\d+/g, "COPY")
    const project = versioned
      .replaceAll("/etc/portfolio", etc)
      .replaceAll(/- path: \S+\n {8}required: false/g, "- path: COPY\n        required: true")
    assert.deepEqual([plain(first.given), plain(last.given)], [project, project])
    const readings = args
      .split("\n")
      .filter((line) => line.startsWith(`${PROJECT} --env-file /proc/`))
    const command = `${PROJECT} --env-file COPY --env-file COPY -f - --profile * config`
    // In JSON, because Compose divides the long lines of YAML, and a marker makes a line longer.
    assert.deepEqual(
      [plain(readings[0] ?? ""), plain(readings[3] ?? "")],
      [command, `${command} --format json`]
    )
    // The last one has no file: it reads again the same text that goes on.
    assert.deepEqual(
      [plain(readings[4] ?? ""), seen[4]?.given, seen[4]?.texts],
      [`${PROJECT} --env-file COPY -f - --profile * config --format json`, GOOD.render, [""]]
    )
  })

  it("proves each way of giving a file by itself, with the same command", () => {
    const portfolio = { "portfolio.env": "LITERAL='$B'\n" }
    passes({ files: literal }, WHOLE, "env_file")
    passes({ files: portfolio }, ["render", "control --env-file", "verify", "same"], "--env-file")
    const both = ["render", "control --env-file", "control env_file", "verify", "same"]
    const { seen, arguments: args } = passes({ files: { ...literal, ...portfolio } }, both, "both")
    for (const { stage, texts } of seen.filter((own) => own.stage.startsWith("control"))) {
      const marked = texts.filter((text) => text !== "")
      assert.equal(marked.length, 1, `${stage}: one file, with one marker`)
      assert.equal(marked[0]?.replaceAll(MARKER, "<>"), "DEFINED=1\nCONTROL=$<>DEFINED\n")
    }
    const readings = args
      .split("\n")
      .filter((line) => line.startsWith(`${PROJECT} --env-file /proc/`))
    const shape = readings.map((line) => line.replaceAll(/\/proc\/\d+\/fd\/\d+/g, "COPY"))
    const command = `${PROJECT} --env-file COPY -f - --profile * config`
    const json = `${command} --format json`
    assert.deepEqual(shape, [command, command, command, json, json])
  })

  it("refuses a $ that Compose replaces, with the file and the line and nothing else", () => {
    stops({ files: active }, replaced("api.env", 2), ONE, "env_file")
    stops(
      { files: { "portfolio.env": `ACTIVE="${SENTINEL} \${B}"\n` } },
      replaced("portfolio.env", 1),
      ["render", "control --env-file", "verify"],
      "--env-file"
    )
    // Nothing of the profile starts, and it still counts.
    stops({ files: { "heartbeat.env": "ACTIVE=$B\n" } }, replaced("heartbeat.env", 1), ONE, "a job")
  })

  it("does not take another failure, or an echo of the line, for the proof", () => {
    const echo = `say "failed to read $path: unexpected character in $line ${SENTINEL}"`
    for (const [name, client] of Object.entries({
      "it goes on": ":",
      "only a status": "exit 1",
      "an echo of the line": echo,
      "another variable": `say "required variable ${SENTINEL} is missing a value: $why"`,
      "another message": `say "required variable $name is missing a value: ${SENTINEL}"`,
      "the right words, and no failure": `(${EXPANDS}); exit 0`,
    })) {
      for (const files of [literal, active]) {
        stops({ files, client }, PROVED, ONE.slice(0, 2), name)
      }
      // The control was right, and only the last reading is not.
      const only = `case $stage in verify) ${client} ;; *) ${EXPANDS} ;; esac`
      if (name === "it goes on") continue
      const says = "Compose did not confirm that it keeps every $ of the environment files"
      stops({ files: active, client: only }, says, ONE, `${name}, after the control`)
    }
  })

  // The library of Compose puts the file before the words, and some failures also have a line.
  const SAID = "required variable $name is missing a value: $why"
  const FORMS = {
    "the file and a line": `failed to read $path: line 1: ${SAID}`,
    "only the file": `failed to read $path: ${SAID}`,
    "only the words": SAID,
  }
  for (const [name, text] of Object.entries(FORMS)) {
    it(`takes the refusal of Compose with ${name}, alone in its line`, () => {
      const client = `say "${text}"`
      passes({ files: literal, client }, WHOLE, "the control")
      stops({ files: active, client }, replaced("api.env", 2), ONE, "the last reading")
    })
  }

  // The marker is there and the status is not zero, so only what comes with it is different.
  const WARNING = `level=warning msg="something new about ${SENTINEL}"`
  const right = FORMS["the file and a line"]
  for (const [name, client] of Object.entries({
    "a warning before it": `echo '${WARNING}' >&2; say "${right}"`,
    "a warning after it": `echo "${right}" >&2; say '${WARNING}'`,
    "a blank line before it": `echo >&2; say "${right}"`,
    "a blank line after it": `echo "${right}" >&2; say ""`,
    "another text before it in the line": `say "${SENTINEL}: ${right}"`,
    "another text after it in the line": `say "${right} ${SENTINEL}"`,
    "the same words twice": `echo "${right}" >&2; say "${right}"`,
    "a file that is not the copy": `say "failed to read /proc/1/fd/3: ${SAID}"`,
  })) {
    it(`does not take for the proof the refusal with ${name}, and repeats nothing`, () => {
      for (const files of [literal, active]) {
        stops({ files, client }, PROVED, ONE.slice(0, 2), "the control")
      }
      const only = `case $stage in verify) ${client} ;; *) ${EXPANDS} ;; esac`
      const says = "Compose did not confirm that it keeps every $ of the environment files"
      stops({ files: active, client: only }, says, ONE, "the last reading")
    })
  }

  it("takes the same project, with the markers where the $ is literal", () => {
    const project = (value: string) => TOLD.replace(SENTINEL, () => value)
    const scene = {
      files: literal,
      verify: { out: project("$$@MARK@B and $$@MARK@C") },
      same: { out: project("$$B and $$C") },
    }
    for (const mode of MODES) {
      const { status, stderr, given } = run(mode, {}, undefined, scene)
      assert.deepEqual([status, stderr], [0, ""], mode)
      const real = GOOD.render
      assert.deepEqual(given, { images: real, postgres: real, up: mode === "up" ? real : "" }, mode)
    }
  })

  const UNCONFIRMED = "Compose did not confirm that it keeps every $ of the environment files"
  const FAILED: Record<string, Answer> = {
    "a status": { status: 1 },
    "a warning": { err: `level=warning msg="${SENTINEL}"\n` },
    "a blank warning": { err: "\n" },
  }
  const PARTS: Record<string, Answer> = {
    nothing: { out: "" },
    "a blank line": { out: "\n" },
    "only its name": { out: '{"name": "portfolio"}\n' },
    "a cut in the middle": { out: TOLD.slice(0, TOLD.indexOf("TOKEN")) },
    "no last line break": { out: TOLD.trimEnd() },
    "another value": { out: TOLD.replace(SENTINEL, "other") },
    "one more space in a value": { out: TOLD.replace(SENTINEL, `${SENTINEL} `) },
    "a value in two lines": { out: TOLD.replace(SENTINEL, String.raw`${SENTINEL}\n`) },
  }

  it("refuses a last reading that failed, warned, or ended well with nothing or a part", () => {
    for (const [name, verify] of Object.entries(FAILED)) {
      stops({ files: literal, verify }, UNCONFIRMED, ONE, name)
    }
    for (const [name, verify] of Object.entries(PARTS)) {
      assert.notEqual(verify.out, TOLD, name)
      stops({ files: literal, verify }, UNCONFIRMED, WHOLE, name)
    }
  })

  it("refuses when the project that goes on is not the one of that reading", () => {
    for (const [name, same] of Object.entries({ ...FAILED, ...PARTS })) {
      stops({ files: literal, same }, UNCONFIRMED, WHOLE, name)
    }
    // Two answers that are alike and say nothing do not prove anything.
    for (const out of ["", "\n"]) {
      stops({ files: literal, verify: { out }, same: { out } }, UNCONFIRMED, WHOLE, "both empty")
    }
  })

  it("does not take the proof of a way of giving a file for the other one", () => {
    const files = { ...literal, "portfolio.env": "LITERAL='$B'\n" }
    const both = ["render", "control --env-file", "control env_file"]
    for (const [kind, before] of [
      ["--env-file", both.slice(0, 2)],
      ["env_file", both],
    ] as const) {
      const client = `case $kind in ${kind}) : ;; *) ${EXPANDS} ;; esac`
      stops({ files, client }, PROVED, before, `blind to ${kind}`)
    }
  })
})

describe("the volume of the database around the start (Spec 004, 8.5)", () => {
  // Whole identifiers, and the short form, which another container may have for a name.
  const PRODUCT_ID = `a1b2c3d4e5f6${"a1".repeat(26)}`
  const SECOND_ID = `b2c3d4e5f6a1${"b2".repeat(26)}`
  const INTRUDER = `0f1e2d3c4b5a${"0f".repeat(26)}`
  const ONE_OFF = "0d".repeat(32)
  const THIRD = "c0ffee".padEnd(64, "0")
  const short = (id: string): string => id.slice(0, 12)
  const ofProduct = { project: "portfolio", service: "postgres", oneOff: "False" }
  const product: Container = { id: PRODUCT_ID, ...ofProduct }
  const second: Container = { id: SECOND_ID, ...ofProduct }
  const intruder: Container = { id: INTRUDER, project: `other-${SENTINEL}` }
  const oneOff: Container = { id: ONE_OFF, ...ofProduct, oneOff: "True" }
  // Labels are free text, and one with a line break can write a line that looks like another container.
  const posing = (line: string): Container => ({
    ...{ id: INTRUDER, project: `a/b/c\n${line}`, service: "postgres", oneOff: "False" },
  })

  const FAILED =
    "release images: the start failed, and containers may have changed: check them before you repeat"
  const says = (text: string): string => `postgres volume: ${text}`
  const NO_LIST = says("Docker did not list the containers")
  const stoppedOthers = (...ids: string[]) =>
    says(`unexpected container(s) mount ${DATABASE} and were stopped: ${ids.join(" ")}`)
  const notStopped = (outcome: string) =>
    says(`could not stop the unexpected container(s) on ${DATABASE}; ${outcome}`)
  const BOTH = notStopped("the expected container was stopped too")
  const UNKNOWN = notStopped(
    "the stop of the expected container was not confirmed, so PostgreSQL may still be running"
  )
  const found = (count: number) =>
    `expected one portfolio/postgres container on ${DATABASE}, found ${count}`
  const alone = (...ids: string[]) =>
    says(`${found(0)}, and did not stop the other(s): ${ids.join(" ")}`)

  const pendingOf = ({ left }: ReturnType<typeof run>) =>
    `start guard: attempt ${(JSON.parse(left.record) as { attempt: string }).attempt} stays pending in stage start: do not repeat before a reconciliation`

  type End = {
    up?: number
    volume: Volume
    status: number
    lines: readonly string[]
    stops?: readonly string[]
    starts?: boolean
    // The stage that stays in the record, when it is not the usual one.
    stage?: string
  }
  // First what was done, and then what was told: a wrong message would hide a wrong stop.
  const ends = (end: End, name: string): void => {
    const { up = 0, volume, status, lines, stops = [], starts = true, stage } = end
    const result = run("up", {}, undefined, { up: { status: up }, volume })
    // Before the record, a refusal leaves nothing. After it, the record says what may still be pending.
    const attempt = /"attempt": "([0-9a-f]{32})"/.exec(result.left.record)?.[1] ?? ""
    const left = stage ?? (starts ? (up ? "start" : status ? "ended" : undefined) : undefined)
    assert.equal(result.left.record.includes(`"stage": "${left}"`), left !== undefined, name)
    const pending = left
      ? [
          `start guard: attempt ${attempt} stays pending in stage ${left}: do not repeat before a reconciliation`,
        ]
      : []
    const start = result.calls.indexOf("up")
    assert.equal(start >= 0, starts, `${name}: whether it starts`)
    const asked = result.calls.filter((call) => /^(?:stop|unexpected|outside) /.test(call))
    assert.deepEqual(
      asked,
      stops.map((id) => `stop ${id}`),
      `${name}: what it stops`
    )
    const next = up ? 1 : 3
    if (starts)
      assert.equal(result.calls[start + next], "list all", `${name}: the list after the start`)
    assert.doesNotMatch(result.stdout + result.stderr, /SENTINEL/, name)
    assert.deepEqual(
      [result.status, result.stdout, result.stderr],
      [status, "", [...lines, ...pending].map((line) => `${line}\n`).join("")],
      name
    )
  }

  // Each failure of the start has a status of its own, which is the one that has to come out.
  const ENDS: Record<string, End> = {
    "starts with only the container of the product": {
      ...{ volume: { after: [product] }, status: 0, lines: [] },
    },
    "stops an intruder beside the product": {
      volume: { after: [product, intruder] },
      ...{ status: 1, lines: [stoppedOthers(INTRUDER)], stops: [INTRUDER] },
    },
    "stops the intruder, and not a container with its short identifier for a name": {
      volume: { after: [product, intruder], outside: [short(INTRUDER)] },
      ...{ status: 1, lines: [stoppedOthers(INTRUDER)], stops: [INTRUDER] },
    },
    "stops the intruder, and not a container that a line of its labels names": {
      volume: { after: [product, posing(`${short(THIRD)}|x`)], outside: [short(THIRD)] },
      ...{ status: 1, lines: [stoppedOthers(INTRUDER)], stops: [INTRUDER] },
    },
    "does not take an intruder for the product by a line of its labels": {
      volume: { after: [posing(`${short(THIRD)}|portfolio`)], outside: [short(THIRD)] },
      ...{ status: 1, lines: [alone(INTRUDER)] },
    },
    "stops the product too when the intruder does not stop": {
      volume: { after: [product, intruder], stays: [INTRUDER], denied: [INTRUDER] },
      ...{ status: 1, lines: [BOTH], stops: [INTRUDER, PRODUCT_ID], stage: "protection" },
    },
    "does not stop an intruder without the product": {
      ...{ volume: { after: [intruder] }, status: 1, lines: [alone(INTRUDER)] },
    },
    "refuses when no container is on the volume": {
      ...{ volume: {}, status: 1, lines: [says(found(0))] },
    },
    "refuses two containers of the product": {
      ...{ volume: { after: [product, second] }, status: 1, lines: [says(found(2))] },
    },
    "refuses when the last list does not come": {
      volume: { after: [product], lists: { "after.1": { status: 1 } } },
      ...{ status: 1, lines: [NO_LIST] },
    },
    "refuses when the last list is only an empty line": {
      volume: { after: [product], lists: { "after.1": { out: "\n" } } },
      ...{ status: 1, lines: [NO_LIST] },
    },
    "a start that failed, with only the container of the product": {
      ...{ up: 3, volume: { after: [product] }, status: 3, lines: [FAILED] },
    },
    "a start that failed, with no container on the volume": {
      ...{ up: 4, volume: {}, status: 4, lines: [FAILED] },
    },
    "a start that failed, with two containers of the product": {
      ...{ up: 5, volume: { after: [product, second] }, status: 5, lines: [FAILED] },
    },
    "a start that failed, with an intruder beside the product": {
      ...{ up: 6, volume: { after: [product, intruder] }, status: 6 },
      ...{ lines: [FAILED, stoppedOthers(INTRUDER)], stops: [INTRUDER] },
    },
    "a start that failed, with the short identifier of the intruder for the name of another": {
      ...{ up: 20, status: 20, lines: [FAILED, stoppedOthers(INTRUDER)], stops: [INTRUDER] },
      volume: { after: [product, intruder], outside: [short(INTRUDER)] },
    },
    "a start that failed, with two intruders beside the product": {
      ...{ up: 7, volume: { after: [intruder, product, oneOff] }, status: 7 },
      ...{ lines: [FAILED, stoppedOthers(INTRUDER, ONE_OFF)], stops: [INTRUDER, ONE_OFF] },
    },
    "a start that failed, with an intruder that does not stop": {
      ...{ up: 8, status: 8, lines: [FAILED, BOTH], stops: [INTRUDER, PRODUCT_ID] },
      volume: { after: [product, intruder], stays: [INTRUDER], denied: [INTRUDER] },
    },
    "a start that failed, with an intruder that runs after a stop that ended well": {
      ...{ up: 9, status: 9, lines: [FAILED, BOTH], stops: [INTRUDER, PRODUCT_ID] },
      volume: { after: [product, intruder], stays: [INTRUDER] },
    },
    "a start that failed, with an intruder and a product that do not stop": {
      ...{ up: 10, status: 10, lines: [FAILED, UNKNOWN], stops: [INTRUDER, PRODUCT_ID] },
      volume: {
        after: [product, intruder],
        ...{ stays: [INTRUDER, PRODUCT_ID], denied: [INTRUDER, PRODUCT_ID] },
      },
    },
    "a start that failed, with an intruder and without the product": {
      ...{ up: 11, volume: { after: [intruder] }, status: 11, lines: [FAILED, alone(INTRUDER)] },
    },
    "a start that failed, and the list after it too": {
      ...{ up: 12, status: 12, lines: [FAILED, NO_LIST] },
      volume: { after: [product, intruder], lists: { "after.1": { status: 1 } } },
    },
    "a start that failed, and the list after it was cut": {
      ...{ up: 13, status: 13, lines: [FAILED, NO_LIST] },
      volume: {
        after: [product],
        lists: { "after.1": { out: `${PRODUCT_ID} product\n`, status: 1 } },
      },
    },
    "a start that failed, and no list after the stop of the intruder": {
      ...{ up: 14, status: 14, lines: [FAILED, BOTH], stops: [INTRUDER, PRODUCT_ID] },
      volume: { after: [product, intruder], lists: { "after.2": { status: 1 } } },
    },
    "a start that failed, and no list after any stop": {
      ...{ up: 15, status: 15, lines: [FAILED, UNKNOWN], stops: [INTRUDER, PRODUCT_ID] },
      volume: {
        after: [product, intruder],
        lists: { "after.2": { status: 1 }, "after.3": { status: 1 } },
      },
    },
    "a start that failed, and a list that is not one after the stop of the intruder": {
      ...{ up: 16, status: 16, lines: [FAILED, BOTH], stops: [INTRUDER, PRODUCT_ID] },
      volume: {
        after: [product, intruder],
        lists: { "after.2": { out: `${SENTINEL} product\n` } },
      },
    },
    "a start that failed, and a list that is not one after the stop of the product": {
      ...{ up: 17, status: 17, lines: [FAILED, UNKNOWN], stops: [INTRUDER, PRODUCT_ID] },
      volume: {
        after: [product, intruder],
        lists: { "after.2": { status: 1 }, "after.3": { out: `${SENTINEL} other\n` } },
      },
    },
  }
  for (const [name, end] of Object.entries(ENDS)) {
    it(`${name}: tells it, and looks at the volume after the start`, () => {
      ends(end, name)
    })
    it(`${name}: repeats nothing of what Docker says`, () => {
      ends({ ...end, volume: { ...end.volume, noisy: true } }, name)
    })
  }

  it("keeps any status of a start that failed, alone and with an intruder", () => {
    for (const up of [1, 2, 18, 125, 126, 127, 130, 143, 255]) {
      ends({ up, volume: { after: [product] }, status: up, lines: [FAILED] }, `${up}`)
      const both = { lines: [FAILED, stoppedOthers(INTRUDER)], stops: [INTRUDER] }
      ends({ up, volume: { after: [product, intruder] }, status: up, ...both }, `${up}, intruder`)
    }
  })

  it("stops only the intruder and keeps the start status even without diagnostics", () => {
    for (const stderr of [undefined, "read-only", "broken pipe"] as const) {
      const result = run("up", {}, undefined, {
        up: { status: 42 },
        volume: { after: [product, intruder], noisy: true },
        ...(stderr ? { stderr } : {}),
      })
      const label = stderr ?? "working stderr"
      const start = result.calls.indexOf("up")
      assert.ok(start >= 0, label)
      assert.deepEqual(
        result.calls.slice(start),
        ["up", "list all", "tolerances", `stop ${INTRUDER}`, "list running"],
        label
      )
      assert.deepEqual(
        [result.status, result.stdout, result.stderr],
        [42, "", stderr ? "" : `${FAILED}\n${stoppedOthers(INTRUDER)}\n${pendingOf(result)}\n`],
        label
      )
    }
  })

  // One line that is not of a container makes the whole list no list: nothing of it is used or shown.
  for (const [name, id] of Object.entries({
    "an empty identifier": "",
    "a short identifier": short(INTRUDER),
    "an identifier with a digit less": INTRUDER.slice(1),
    "an identifier with a digit more": `${INTRUDER}0`,
    "an identifier in capital letters": INTRUDER.toUpperCase(),
    "an identifier with another letter": `${INTRUDER.slice(1)}g`,
    "an option": "--force",
    "an identifier and an option": `${INTRUDER} --force`,
    "a path": `../${INTRUDER}`,
    "a pattern": "*",
    "a text": SENTINEL,
  })) {
    it(`gives ${name} to no command, before the start or after it`, () => {
      const wrong = { id }
      const ours = { id, ...ofProduct }
      const outside = [short(INTRUDER)]
      for (const after of [
        [product, wrong],
        [wrong, product, intruder],
        [ours, intruder],
        [wrong],
      ]) {
        ends({ volume: { after, outside }, status: 1, lines: [NO_LIST] }, "after a start")
        const failed = { up: 19, status: 19, lines: [FAILED, NO_LIST] }
        ends({ ...failed, volume: { after, outside } }, "after a start that failed")
      }
      for (const before of [[wrong], [ours], [product, wrong]]) {
        const refused = { status: 1, lines: [NO_LIST], starts: false }
        ends({ ...refused, volume: { before } }, "before the start")
      }
    })
  }

  it("takes nothing from a list with a line of another form", () => {
    for (const line of [
      ...[PRODUCT_ID, `${PRODUCT_ID} `, `${PRODUCT_ID} Product`, `${PRODUCT_ID}|product`],
      ...[`${PRODUCT_ID}  product`, ` ${PRODUCT_ID} product`, `${PRODUCT_ID} product other`],
      ...["product", `${PRODUCT_ID} product\n`, `\n${PRODUCT_ID} product`, SENTINEL],
    ]) {
      const lists = { "after.1": { out: `${INTRUDER} other\n${line}\n` } }
      ends({ volume: { lists }, status: 1, lines: [NO_LIST] }, JSON.stringify(line))
    }
  })

  const BEFORE: Record<string, { volume: Volume; line: string; stage?: string }> = {
    "an intruder": {
      volume: { before: [product, intruder, oneOff] },
      line: `${DATABASE} is also used by a container to remove first: ${INTRUDER} ${ONE_OFF}`,
    },
    "no list of the containers": {
      volume: { lists: { "before.1": { status: 1 } } },
      line: "Docker did not list the containers",
    },
    "an empty line in the place of the list": {
      volume: { lists: { "before.1": { out: "\n" } } },
      line: "Docker did not list the containers",
    },
    "no list of the volumes": {
      volume: { volumes: { status: 1 } },
      line: "Docker did not list the volumes",
    },
    "no volume": {
      volume: { volumes: { out: `other-${SENTINEL}\n` } },
      line: `${DATABASE} does not exist, and an empty database is never created in its place`,
    },
    "no database": {
      volume: { probe: { status: 1 } },
      line: `${DATABASE} has no PostgreSQL 18 database that the server can read`,
      // This one comes from a container, so after the record.
      stage: "ended",
    },
  }
  for (const [name, { volume, line, stage }] of Object.entries(BEFORE)) {
    it(`starts and stops nothing with ${name} before the start, and repeats nothing of Docker`, () => {
      for (const noisy of [false, true]) {
        const refused = { status: 1, lines: [says(line)], starts: false, ...(stage && { stage }) }
        ends({ ...refused, volume: { ...volume, noisy } }, `${name}, ${noisy}`)
      }
    })
  }
})

// The restoration reads the project once, checks it and gives that same text to its jobs. The project has
// secrets, so it never goes to an output: only to the descriptor 9, which has to be an anonymous pipe that
// nothing else uses. The first line is the volume of the database, and the rest is the project.
describe("the project that the restoration asks for (Spec 004, 8.5)", () => {
  const WHOLE = GOOD.render
  const OTHER = "portfolio-restored-2026-12-25"
  const LINE = `PORTFOLIO_POSTGRES_VOLUME=${OTHER}\n`
  const on = (volume: string, telemetry = "portfolio_signoz-metadata-data"): string =>
    render(
      EVERY,
      VOLUMES.replace(`name: ${DATABASE}\n`, `name: ${volume}\n`).replace(
        "name: portfolio_signoz-metadata-data\n",
        `name: ${telemetry}\n`
      )
    )
  type Asked = { scene?: Scene; answer?: Answer; whole?: Answer; before?: readonly string[] }
  const gives = (text: string, volume: string, name: string, asked: Asked = {}): void => {
    const { scene = {}, before = ["render"] } = asked
    const calls = [...before, "mount", "whole"]
    const result = run("project", { render: { out: text } }, undefined, scene)
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""], name)
    assert.deepEqual(result.calls, calls, `${name}: what it asks`)
    assert.ok(result.mount === text, `${name}: the mounts are the ones of the same text`)
    assert.ok(result.whole === text, `${name}: the client reads the same text again`)
    assert.ok(result.answer === `${volume}\n${text}.`, `${name}: the volume and the whole project`)
    assert.equal(result.probes, "", `${name}: no copy is left when the project is there`)
    assert.doesNotMatch(result.arguments, /SENTINEL/, name)
  }
  // First that nothing was given, in the channel or out of it, and then what was told.
  const keeps = (says: string, name: string, asked: Asked = {}): void => {
    const { scene = {}, answer = {}, whole = {}, before = ["render"] } = asked
    const result = run("project", { render: answer, whole }, undefined, scene)
    assert.ok(result.answer === "", `${name}: nothing gets to the restoration`)
    assert.ok(result.astray === "", `${name}: nothing gets to another place`)
    assert.ok(!`${result.stdout}${result.stderr}`.includes(SENTINEL), `${name}: no echo`)
    assert.deepEqual(
      [result.status, result.stdout, result.stderr],
      [1, "", `release images: ${says}\n`],
      name
    )
    assert.deepEqual(result.calls, before, `${name}: what it asks`)
  }

  it("gives the volume and the whole project, byte by byte, after one reading", () => {
    const bare = WHOLE.replace(/\n$/, "")
    for (const text of [bare, `${bare}\n`, `${bare}\n\n\n`, `${bare}\n  `]) {
      gives(text, DATABASE, JSON.stringify(text.slice(-12)))
    }
  })

  it("gives the real project, and never the one of the marked copies", () => {
    const files = { "api.env": `LITERAL='${SENTINEL} $B'\n` }
    gives(WHOLE, DATABASE, "a marker", {
      scene: { files },
      before: ["render", "control env_file", "verify", "same"],
    })
  })

  it("takes the volume of the database, and not another thing with that name", () => {
    const files = { "portfolio.env": `A=1\n${LINE}` }
    gives(on(OTHER, DATABASE), OTHER, "the usual name on another volume", { scene: { files } })
    const says = "the volume of the project is not the one that portfolio.env names"
    const answer = { out: on(DATABASE, OTHER) }
    keeps(says, "the asked name only on another volume", { scene: { files }, answer })
    const network = WHOLE.replace("name: portfolio-net-api-pg\n", `name: ${OTHER}\n`)
    assert.notEqual(network, WHOLE)
    keeps(says, "the asked name only on a network", { scene: { files }, answer: { out: network } })
  })

  it("compares the volume with the captured file, which it does not read again", () => {
    const files = { "portfolio.env": LINE }
    const change = (text: string) => (etc: string) =>
      `printf '%s' ${quote(text)} > ${etc}/portfolio.env`
    for (const text of ["", "PORTFOLIO_POSTGRES_VOLUME=portfolio-late\n"]) {
      gives(on(OTHER), OTHER, "changed", { scene: { files, before: change(text) } })
    }
    // A variable of the shell, or signoz.env, would change the project and not the file.
    const says = "the volume of the project is not the one that portfolio.env names"
    keeps(says, "another one in the file", { scene: { files } })
    keeps(says, "none in the file", { answer: { out: on(OTHER) } })
  })

  it("takes the usual volume without the variable, with an empty one and with a comment", () => {
    for (const text of ["", "PORTFOLIO_POSTGRES_VOLUME=\n", `#${LINE}`, `;${LINE}`, "A=1"]) {
      gives(WHOLE, DATABASE, JSON.stringify(text), { scene: { files: { "portfolio.env": text } } })
    }
  })

  for (const [name, text] of Object.entries({
    "in quotes": `PORTFOLIO_POSTGRES_VOLUME="${OTHER}"\n`,
    "in single quotes": `PORTFOLIO_POSTGRES_VOLUME='${OTHER}'\n`,
    "with a space": `PORTFOLIO_POSTGRES_VOLUME= ${OTHER}\n`,
    "with a space at the end": `PORTFOLIO_POSTGRES_VOLUME=${OTHER} \n`,
    "with a comment": `PORTFOLIO_POSTGRES_VOLUME=${OTHER} # ${SENTINEL}\n`,
    "after a space": ` ${LINE}`,
    "after export": `export ${LINE}`,
    twice: `${LINE}${LINE}`,
    "with a carriage return": `PORTFOLIO_POSTGRES_VOLUME=${OTHER}\r\n`,
    "with a name of another project": `PORTFOLIO_POSTGRES_VOLUME=${SENTINEL}\n`,
  })) {
    it(`refuses the variable of the volume ${name}, which systemd and Compose may read in two ways`, () => {
      const says =
        "PORTFOLIO_POSTGRES_VOLUME has to be in one line of portfolio.env, without quotes or spaces"
      const scene = { files: { "portfolio.env": text } }
      keeps(says, name, { scene, answer: { out: on(OTHER) }, before: [] })
    })
  }

  it("does not ask that of the start, which has its own check of the name", () => {
    const text = `PORTFOLIO_POSTGRES_VOLUME="${OTHER}"\n`
    passes({ files: { "portfolio.env": text } }, ["render"], "the start")
  })

  // Reading a file would give another refusal, and Compose is not called either.
  const UNREAD: Scene = {
    files: { "portfolio.env": null },
    place: (etc) => mkdirSync(join(etc, "portfolio.env")),
  }
  const CHANNEL = "the project is only given to the restoration, by a channel of its own"
  for (const [name, scene] of Object.entries<Scene>({
    "no channel": { channel: (guard) => `${guard} 9>&-` },
    "a file": { channel: (guard, root) => `${guard} 9>${root}/astray >/dev/null` },
    "the end of a file": { channel: (guard, root) => `${guard} 9>>${root}/astray >/dev/null` },
    "a sink": { channel: (guard) => `${guard} 9>/dev/null` },
    "a socket, as the one of the journal": {
      channel: (guard) => `${guard} >/dev/null`,
      socket: true,
    },
    "the standard output": { channel: (guard) => `${guard} 9>&1` },
    "a pipe that only reads": { channel: (guard) => `: | ${guard} 9<&0 >/dev/null` },
  })) {
    it(`gives no project to ${name}, and reads no file for it`, () => {
      keeps(CHANNEL, name, { scene: { ...UNREAD, ...scene }, before: [] })
    })
  }

  it("gives no project to a channel that is also the standard error", () => {
    const channel = (guard: string) => `${guard} 9>&1 2>&1 >/dev/null`
    const { status, stdout, stderr, calls, answer } = run("project", {}, undefined, {
      ...UNREAD,
      channel,
    })
    assert.deepEqual([status, stdout, stderr, calls], [1, "", "", []])
    assert.ok(answer === `release images: ${CHANNEL}`, "only the refusal is there")
  })

  // With files that are right, so only the check of the channel is between the project and each place.
  const PLACES: readonly (readonly [string, "astray" | "answer" | "nowhere", Scene])[] = [
    ["a file", "astray", { channel: (guard, root) => `${guard} 9>${root}/astray >/dev/null` }],
    [
      "the end of a file",
      "astray",
      { channel: (guard, root) => `${guard} 9>>${root}/astray >/dev/null` },
    ],
    ["a socket", "astray", { channel: (guard) => `${guard} >/dev/null`, socket: true }],
    ["a sink", "nowhere", { channel: (guard) => `${guard} 9>/dev/null` }],
    ["the standard output", "answer", { channel: (guard) => `${guard} 9>&1` }],
    ["the standard error", "answer", { channel: (guard) => `${guard} 9>&1 2>&1 >/dev/null` }],
  ]
  // Whether the project got to the place, or the script said that it did when nobody got it.
  const strays = (place: "astray" | "answer" | "nowhere", scene: Scene): boolean => {
    const { status, astray, answer } = run("project", {}, undefined, scene)
    const project = `${DATABASE}\n${WHOLE}`
    if (place === "astray") return status === 0 && astray === project && answer === "."
    if (place === "answer") return status === 0 && answer === `${project}.`
    return status === 0 && answer === "."
  }
  // Mistakes in the copy of the script: it goes on without a channel, it looks at the outputs after its own
  // redirections, and it lets the interpreter speak.
  const REFUSES = '|| status=$?\n  [ "$status" -ne 3 ]'
  const unchecked = (own: string) => own.replace(REFUSES, REFUSES.replace("$?", "0"))
  const SILENT = "3<&0 4>&1 >/dev/null 2>&1; } 5>&2 2>/dev/null"
  const late = (own: string) => own.replace(SILENT, "3<&0 >/dev/null 2>&1 4>&1; } 2>/dev/null 5>&2")
  const loud = (own: string) => own.replace(SILENT, "3<&0 4>&1; } 5>&2")
  for (const [name, place, scene] of PLACES) {
    it(`would give the project to ${name} without the check of the channel, and does not with it`, () => {
      const { status, answer, astray, calls } = run("project", {}, undefined, scene)
      assert.deepEqual([status, calls], [1, []], name)
      assert.ok(!`${answer}${astray}`.includes("services:"), `${name}: nothing of the project`)
      assert.ok(strays(place, { ...scene, shell: unchecked }), `${name}: this test sees it there`)
    })
  }

  it("looks at the outputs as they came, before any redirection of its own", () => {
    for (const [name, place, scene] of PLACES.filter(([, place]) => place === "answer")) {
      assert.ok(strays(place, { ...scene, shell: late }), `${name}: a later look does not see it`)
    }
  })

  it("does not leave the channel to the client, by the script and by the capture", () => {
    const open = (text: string) =>
      text.replace('"$helper" volume "$@" 9>&-', '"$helper" volume "$@"')
    const loose = (python: string) =>
      python.replace(
        "capture_output=True, check=False",
        "capture_output=True, check=False, close_fds=False"
      )
    const probes = (scene: Scene) => {
      const result = run("project", {}, undefined, scene)
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(result.calls, ["render", "mount", "whole"])
      assert.ok(result.answer, "the private pipe still carries the project")
      return result.probes
    }
    assert.deepEqual([probes({}), probes({ shell: open }), probes({ helper: loose })], ["", "", ""])
    assert.match(probes({ shell: open, helper: loose }), /the channel/, "this test sees it")
    const again = (own: string) => own.replace("config --images 9>&-", "config --images")
    assert.match(probes({ shell: again }), /the channel/, "the last question has only the script")
    const mount = (own: string) =>
      own.replace(
        /^([ \t]*ask feed \S+ -I -B "\$helper" mount "\$mode" \$services -- \$PROJECT -- "\$@") 9>&-$/m,
        "$1"
      )
    const looser = (python: string) =>
      python.replaceAll("check=False", "check=False, close_fds=False")
    assert.deepEqual([probes({ shell: mount }), probes({ helper: looser })], ["", ""])
    assert.equal(probes({ shell: mount, helper: looser }), "the channel\n", "only the mount leaks")
  })

  it("gives nothing of a reading that failed, warned or is not whole", () => {
    const hidden = "its message is not shown, because it may repeat a secret"
    const failed = `the Compose file did not render: ${hidden}`
    const warned = `Compose warned about the configuration, and nothing goes on with a warning: ${hidden}`
    const every = "the Compose file rendered without every service"
    const without = (name: string) => render(EVERY.filter((other) => other !== name))
    const bare = (name: string) =>
      render(EVERY, VOLUMES, (one) => (one === name ? service(one, "") : service(one)))
    for (const [name, says, answer] of [
      ["a status, with the whole project", failed, { status: 1 }],
      ["a warning", warned, { err: `level=warning msg="${SENTINEL}"\n` }],
      ["a blank warning", warned, { err: "\n" }],
      ["nothing", every, { out: "" }],
      ["a cut", every, { out: WHOLE.slice(0, WHOLE.indexOf("  worker:")) }],
      ["no service that is not asked for", every, { out: without("heartbeat") }],
      ["no image of a job", `${every} and its image`, { out: bare("backup") }],
      [
        "no volume",
        "the Compose file rendered without the volume of the database",
        { out: render(EVERY, "") },
      ],
    ] as const) {
      keeps(says, name, { answer })
    }
  })

  // Every service and the volume of the database are there, so only a reader of YAML sees the cut.
  it("gives nothing of a text that ends inside the first key after the volume of the database", () => {
    const hidden = "its message is not shown, because it may repeat a secret"
    const says = `the Compose file did not render: ${hidden}`
    const key = "  signoz-metadata-data"
    const start = WHOLE.indexOf(`${key}:\n`)
    assert.ok(start > WHOLE.indexOf(`name: ${DATABASE}\n`))
    for (const length of [3, 12, key.length]) {
      const out = WHOLE.slice(0, start + length)
      keeps(says, JSON.stringify(out.slice(start)), {
        answer: { out },
        before: ["render", "mount", "whole"],
      })
    }
  })

  it("gives nothing when Compose does not take the frozen text, or names other images", () => {
    const hidden = "its message is not shown, because it may repeat a secret"
    const failed = `the Compose file did not render: ${hidden}`
    const warned = `Compose warned about the configuration, and nothing goes on with a warning: ${hidden}`
    const other = "Compose did not name an image for each service"
    const images = EVERY.map(imageOf)
    const last = images.at(-1) ?? ""
    for (const [name, says, whole] of [
      ["a status, with every image", failed, { status: 1 }],
      ["a warning", warned, { err: `level=warning msg="${SENTINEL}"\n` }],
      ["a blank warning", warned, { err: "\n" }],
      ["nothing", other, { out: "" }],
      ["an image less", other, { out: images.slice(1).join("\n") }],
      ["an image more", other, { out: [...images, last].join("\n") }],
      ["half of the last one", other, { out: images.join("\n").slice(0, -1) }],
    ] as const) {
      keeps(says, name, { whole, before: ["render", "mount", "whole"] })
    }
  })

  // A blank line of the list could pass for the image that a service does not have.
  for (const [name, missing] of Object.entries({
    "a job that is not asked for": ["heartbeat"],
    "a service of the product": ["worker"],
    "two services": ["worker", "heartbeat"],
  })) {
    it(`gives nothing when ${name} has no image, and the list has a blank line in its place`, () => {
      const out = render(EVERY, VOLUMES, (one) =>
        missing.includes(one) ? service(one, "") : service(one)
      )
      const list = EVERY.map((one) => (missing.includes(one) ? "" : imageOf(one)))
      const whole = { out: `${list.join("\n")}\n` }
      const asked = { answer: { out }, whole, before: ["render", "mount", "whole"] }
      keeps("Compose did not name an image for each service", name, asked)
      // Without that check, this test sees the project in the channel.
      const shell = (own: string) => own.replace('    [ -n "$image" ] || return 1\n', "")
      const given = run("project", { render: { out }, whole }, undefined, { shell })
      const isGiven = given.status === 0 && given.answer === `${DATABASE}\n${out}.`
      assert.ok(isGiven, "the mistake is seen")
    })
  }

  it("takes one line for each service when some of them share an image", () => {
    const list = EVERY.map(imageOf)
    assert.ok(new Set(list).size < list.length)
    for (const own of [list, list.toReversed()]) {
      const { status, answer } = run("project", { whole: { out: `${own.join("\n")}\n` } })
      assert.ok(status === 0 && answer === `${DATABASE}\n${WHOLE}.`, "the whole project")
    }
  })

  const root = process.getuid?.() === 0
  for (const capture of ["absent", "unreadable", "no interpreter"] as const) {
    it(`tells only that the capture did not start: ${capture}`, () => {
      if (capture === "unreadable" && root) return
      const says =
        "release images: the capture did not start: confirm its script and Python 3 on this host"
      const outputs = PLACES.filter(([, place]) => place === "answer")
      for (const [name, , way] of [["its own channel", "answer", {}] as const, ...outputs]) {
        const result = run("project", {}, undefined, { ...way, capture })
        const told = name === "the standard error" ? result.answer : result.stderr.trimEnd()
        assert.ok(!`${result.answer}${result.stderr}`.includes(result.root), `${name}: no path`)
        assert.deepEqual([result.status, result.stdout, told], [1, "", says], name)
        assert.equal(
          `${result.answer}${result.stderr.trimEnd()}`,
          says,
          `${name}: and nothing else`
        )
        assert.deepEqual(result.calls, [], name)
      }
      const { stderr, root: own } = run("project", {}, undefined, { capture, shell: loud })
      assert.ok(stderr.includes(own), "this test sees what the interpreter says")
      for (const mode of MODES) {
        const result = run(mode, {}, undefined, { capture })
        const hidden = "its message is not shown, because it may repeat a secret"
        const line =
          mode === "check"
            ? `release images: the Compose file did not render: ${hidden}\n`
            : capture === "no interpreter"
              ? "release images: the guard of the start did not load: confirm its script and Python 3 on this host\n"
              : `${says}\n`
        assert.deepEqual([result.status, result.stdout, result.stderr], [1, "", line], mode)
      }
    })
  }

  it("refuses without a word of the shell when one of the usual descriptors is closed", () => {
    for (const closing of ["0<&-", "2>&-"]) {
      const channel = (guard: string) => `${guard} 9>&1 >/dev/null ${closing}`
      const result = run("project", {}, undefined, { ...UNREAD, channel })
      assert.ok(result.answer === "", closing)
      assert.notEqual(result.status, 0, closing)
      assert.deepEqual(result.calls, [], closing)
      assert.ok(!result.stderr.includes(result.root), `${closing}: no path`)
      assert.match(result.stderr, /^(?:release images: [^\n]+\n)?$/, closing)
    }
  })

  // The guard itself is traced, and not the shell that asks for the project.
  for (const flag of ["-x", "-v", "-xv"]) {
    it(`tells nothing of the project to a shell that traces it with ${flag}`, () => {
      const channel = (guard: string) =>
        `${guard.replace("/bin/sh ", `/bin/sh ${flag} `)} 9>&1 >/dev/null`
      // With -v the shell repeats the first lines of the script itself, before any of them runs.
      const told = (stderr: string, line: string, name: string) => {
        assert.ok(!stderr.includes(SENTINEL), `${name}: nothing of the project`)
        assert.ok(flag === "-x" ? stderr === line : stderr.endsWith(line), `${name}: only its line`)
      }
      const given = run("project", {}, undefined, { channel })
      told(given.stderr, "", "project")
      assert.deepEqual([given.status, given.stdout], [0, ""])
      assert.ok(given.answer === `${DATABASE}\n${WHOLE}.`, "the project is only in the channel")
      const lacks = render(EVERY.filter((name) => name !== "heartbeat"))
      for (const [name, says, answer, files] of [
        [
          "another volume",
          "the volume of the project is not the one that portfolio.env names",
          {},
          { "portfolio.env": LINE },
        ],
        ["no service", "the Compose file rendered without every service", { out: lacks }, {}],
      ] as const) {
        const result = run("project", { render: answer }, undefined, { channel, files })
        told(result.stderr, `release images: ${says}\n`, name)
        assert.ok(result.answer === "" && result.status === 1, name)
      }
      const sink = (guard: string) => `${guard.replace("/bin/sh ", `/bin/sh ${flag} `)} 9>/dev/null`
      const refused = run("project", {}, undefined, { ...UNREAD, channel: sink })
      told(refused.stderr, `release images: ${CHANNEL}\n`, "no channel")
      for (const mode of MODES) {
        const started = run(mode, {}, undefined, { flags: [flag] })
        told(started.stderr, "", mode)
        assert.deepEqual([started.status, started.stdout], [0, ""], mode)
        const stopped = run(mode, { render: { out: lacks } }, undefined, { flags: [flag] })
        const line = "release images: the Compose file rendered without every service\n"
        told(stopped.stderr, line, `${mode}, refused`)
      }
    })
  }

  it("sees the project in the trace of a script that does not turn it off", () => {
    const shell = (own: string) => own.replace("{ set +axv; } 2>/dev/null\n", "")
    const channel = (guard: string) => `${guard.replace("/bin/sh ", "/bin/sh -x ")} 9>&1 >/dev/null`
    assert.ok(run("project", {}, undefined, { channel, shell }).stderr.includes(SENTINEL))
    assert.ok(run("check", {}, undefined, { flags: ["-x"], shell }).stderr.includes(SENTINEL))
  })

  it("gives nothing when the capture stops in the middle of the project", () => {
    const write = "sys.stdout.buffer.write(real.stdout)"
    const half = (end: string) => (python: string) =>
      python.replace(write, `sys.stdout.buffer.write(real.stdout[:200])${end}`)
    const hidden = "its message is not shown, because it may repeat a secret"
    const failed = `the Compose file did not render: ${hidden}`
    keeps(failed, "with a failure", { scene: { helper: half("; sys.stdout.flush(); return 1") } })
    const every = "the Compose file rendered without every service"
    keeps(every, "as if it ended well", { scene: { helper: half("") } })
  })

  it("takes the address of the Docker only here, and its context only in the start", () => {
    const usage =
      "usage: prepare|check|up docker --context <name> compose <options> -- <service>..."
    const rest = "compose --project-name portfolio --project-directory /opt/portfolio"
    for (const mode of MODES) {
      const { status, stderr, calls } = run(mode, {}, undefined, { command: HOSTED })
      assert.deepEqual([status, stderr, calls], [1, `release images: ${usage}\n`, []], mode)
    }
    for (const command of [PROJECT, `--host=unix:///run/test.sock ${rest}`, `--tls ${rest}`]) {
      keeps(usage, command, { scene: { command }, before: [] })
    }
    gives(WHOLE, DATABASE, "the address")
  })
})

// The project declares the right volume in every one of these, and portfolio.env names it too. What the
// database would mount is another thing, and only the JSON of the same text tells it.
describe("the volume that the database would mount (Spec 004, 8.5)", () => {
  const WRONG = "the database of the project does not mount its own volume, whole and alone"
  const OTHER = { ...OWN, source: "other-data" }
  // First that nothing was done or given, and then what was told.
  const refusesMount = (mount: Answer, says: string, name: string): void => {
    for (const mode of [...MODES, "project"] as const) {
      const result = run(mode, { mount })
      const label = `${mode}: ${name}`
      assert.deepEqual(result.calls, ["render", "mount"], `${label}: nothing after it`)
      assert.ok(result.answer === "" && result.astray === "", `${label}: an empty channel`)
      assert.ok(!`${result.stdout}${result.stderr}`.includes(SENTINEL), `${label}: no echo`)
      assert.deepEqual(
        [result.status, result.stdout, result.stderr],
        [1, "", `release images: ${says}\n`],
        label
      )
    }
  }

  it("requires literal external true on the database volume in all four modes", () => {
    const valid = mounting({ volumes: [GATE, OWN] })
    const modes = ["prepare", "check", "up", "project"] as const
    for (const mode of modes) {
      const control = run(mode, { mount: { out: valid } })
      assert.equal(control.status, 0, `${mode}: ${control.stderr}`)
      assert.equal(control.calls.includes("up"), mode === "up", mode)
      if (mode === "project") assert.equal(control.answer, `${DATABASE}\n${GOOD.render}.`)
    }
    for (const external of [undefined, false, "true", 1, null, { name: SENTINEL }]) {
      const encoded = JSON.stringify(external)
      const out = valid.replace(/(,\n {6}"external": )true/, (_, prefix: string) =>
        encoded === undefined ? "" : `${prefix}${encoded}`
      )
      assert.notEqual(out, valid, "only external is changed")
      for (const mode of modes) {
        const label = `${mode}: ${encoded ?? "external omitted"}`
        const result = run(mode, { mount: { out } })
        assert.deepEqual(
          [result.status, result.stdout, result.stderr],
          [1, "", "release images: the database volume is not declared external\n"],
          label
        )
        assert.deepEqual(result.calls, ["render", "mount"], label)
        assert.deepEqual([result.answer, result.astray], ["", ""], label)
      }
    }
  })

  for (const [name, postgres] of Object.entries<object>({
    "another volume in its place": { volumes: [GATE, OTHER] },
    "another volume, and its own at another place": {
      volumes: [GATE, OTHER, { ...OWN, target: "/checked" }],
    },
    "the volume of the telemetry": { volumes: [GATE, TELEMETRY] },
    "no volume": { volumes: [GATE] },
    "no list of mounts": {},
    "an empty list of mounts": { volumes: null },
    "its own volume twice": { volumes: [OWN, OWN] },
    "two volumes at the same place": { volumes: [OWN, OTHER] },
    "a folder of the host": { volumes: [{ ...OWN, type: "bind", source: `/${SENTINEL}` }] },
    "a volume without a name": { volumes: [{ type: "volume", target: OWN.target }] },
    "its own volume only to read": { volumes: [{ ...OWN, read_only: true }] },
    "its own volume without a copy": { volumes: [{ ...OWN, volume: { nocopy: true } }] },
    "a part of its own volume": { volumes: [{ ...OWN, volume: { subpath: SENTINEL } }] },
    "an option that nobody knows": { volumes: [{ ...OWN, other: SENTINEL }] },
    "its own volume at another place": { volumes: [{ ...OWN, target: "/data" }] },
    "the same place written in another way": {
      volumes: [{ ...OWN, target: "/var/lib/postgresql/" }],
    },
    "another volume at the same place written in another way": {
      volumes: [OWN, { ...OTHER, target: "//var/lib/x/../postgresql/." }],
    },
    "another volume above it": { volumes: [OWN, { ...OTHER, target: "/var/lib" }] },
    "another volume at the root": { volumes: [OWN, { ...OTHER, target: "/" }] },
    "another volume below it": {
      volumes: [OWN, { ...OTHER, target: "/var/lib/postgresql/18/docker" }],
    },
    "a folder in memory below it": { volumes: [OWN], tmpfs: ["/var/lib/postgresql/18:size=1m"] },
    "a folder in memory in its place": { volumes: [OWN], tmpfs: ["/var/lib/postgresql"] },
    "the mounts of another service": { volumes: [OWN], volumes_from: ["worker"] },
    "a file of the project": { volumes: [OWN], configs: [{ source: "x", target: "/x" }] },
    "a secret of the project": { volumes: [OWN], secrets: [{ source: "x", target: "/x" }] },
    "a place that is not a text": { volumes: [OWN, { ...OTHER, target: 1 }] },
    "a mount that is only a text": { volumes: [OWN, SENTINEL] },
  })) {
    it(`refuses ${name}, before any image, volume, start or job`, () => {
      refusesMount({ out: mounting(postgres) }, WRONG, name)
    })
  }

  // Python takes each of these values for nothing, or for the right one. Only what Compose writes counts.
  for (const [name, values, wrong] of [
    [
      "the options of its volume",
      [[], false, null, 0, ""],
      (volume) => ({ volumes: [{ ...OWN, volume }] }),
    ],
    [
      "an option that nobody knows",
      [[], false, null, 0, ""],
      (other) => ({ volumes: [{ ...OWN, other }] }),
    ],
    [
      "an option inside its volume",
      [false],
      (nocopy) => ({ volumes: [{ ...OWN, volume: { nocopy } }] }),
    ],
    [
      "the option to only read",
      [[], null, 0, ""],
      (value) => ({ volumes: [{ ...OWN, read_only: value }] }),
    ],
    [
      "the mounts of another service",
      [[], false],
      (value) => ({ volumes: [OWN], volumes_from: value }),
    ],
    ["the files of the project", [[], false], (configs) => ({ volumes: [OWN], configs })],
    ["the secrets of the project", [[], false], (secrets) => ({ volumes: [OWN], secrets })],
    ["the folders in memory", [false, null, 0, ""], (tmpfs) => ({ volumes: [OWN], tmpfs })],
  ] as readonly (readonly [string, readonly unknown[], (value: unknown) => object])[]) {
    for (const value of values) {
      it(`refuses ${name} as ${JSON.stringify(value)}, in the start and in the restoration`, () => {
        refusesMount({ out: mounting(wrong(value)) }, WRONG, name)
      })
    }
  }

  it("refuses an answer that does not tell the mounts", () => {
    const whole = mounting({ volumes: [GATE, OWN] })
    for (const out of [
      ...["", "\n", "null\n", "[]\n", "{}\n", `${SENTINEL}\n`, `"${SENTINEL}"\n`],
      ...[whole.slice(0, -3), `${whole}${whole}`, `${whole}${SENTINEL}\n`],
      whole.replace('"postgres-data": ', '"x": '),
      ...[null, "", 1, [SENTINEL]].map((name) => mounting({ volumes: [OWN] }, name)),
    ]) {
      refusesMount({ out }, WRONG, JSON.stringify(out.slice(0, 40)))
    }
  })

  // The mounts are right in all of these, and the answer still is not about the same project.
  const SERVICES = "the project does not have exactly the services of the versioned file"
  type Services = Record<string, unknown>
  const withServices = (change: (services: Services) => Services) => ({
    out: mounting({ volumes: [GATE, OWN] }, DATABASE, change),
  })
  const lacking = (name: string) =>
    withServices((services) =>
      Object.fromEntries(Object.entries(services).filter(([one]) => one !== name))
    )

  it("refuses an answer without any one of the services", () => {
    for (const name of EVERY) {
      const { status, stdout, stderr, calls } = run("check", { mount: lacking(name) })
      assert.deepEqual([status, stdout, stderr], [1, "", `release images: ${SERVICES}\n`], name)
      assert.deepEqual(calls, ["render", "mount"], name)
    }
  })

  for (const [name, mount] of Object.entries<Answer>({
    "only the database": withServices(({ postgres }) => ({ postgres })),
    "no database": lacking("postgres"),
    "no service of the product": lacking("worker"),
    "no job": lacking("heartbeat"),
    "no service of the telemetry": lacking("signoz-ui"),
    "one service more": withServices((services) => ({ ...services, [SENTINEL]: {} })),
    "another service in the place of one": withServices(({ worker, ...services }) => ({
      ...services,
      [SENTINEL]: worker,
    })),
    "a service that is null": withServices((services) => ({ ...services, worker: null })),
    "a service that is a list": withServices((services) => ({ ...services, worker: [] })),
    "a service that is a text": withServices((services) => ({ ...services, worker: SENTINEL })),
  })) {
    it(`refuses an answer with ${name}, in the start and in the restoration`, () => {
      refusesMount(mount, SERVICES, name)
    })
  }

  it("refuses an effective name that is not the one of the other checks", () => {
    const says = "the volume that the database mounts is not the one that the project declares"
    for (const name of [`portfolio-${SENTINEL}`, `${DATABASE}-2`, `${DATABASE}\n`]) {
      refusesMount({ out: mounting({ volumes: [OWN] }, name) }, says, JSON.stringify(name))
    }
  })

  it("refuses a failure or a warning beside the right answer", () => {
    const hidden = "its message is not shown, because it may repeat a secret"
    const failed = `the Compose file did not render: ${hidden}`
    const warned = `Compose warned about the configuration, and nothing goes on with a warning: ${hidden}`
    for (const status of [1, 15, 125]) refusesMount({ status }, failed, `${status}`)
    refusesMount({ err: `${SENTINEL}\n`, status: 1 }, failed, "a failure with words")
    for (const err of ["\n", " ", `level=warning msg="${SENTINEL}"\n`, mounting({})]) {
      refusesMount({ err }, warned, JSON.stringify(err.slice(0, 20)))
    }
  })

  // Compose leaves out an option that is off, or writes these exact values.
  const bare = { type: OWN.type, source: OWN.source, target: OWN.target }
  for (const [name, postgres] of Object.entries<object>({
    "an empty option": { volumes: [GATE, OWN] },
    "no option": { volumes: [GATE, bare] },
    "options that are off": { volumes: [GATE, { ...bare, read_only: false, volume: {} }] },
    "its mount first": { volumes: [OWN, GATE] },
    "a similar place beside it": {
      volumes: [OWN, { ...OTHER, target: "/var/lib/postgresql-other" }],
      tmpfs: ["/tmp:size=1m"],
    },
  })) {
    it(`takes ${name}, with the telemetry at the same place of its own service`, () => {
      const mount = { out: mounting(postgres) }
      assert.ok(mount.out.includes('"source": "signoz-metadata-data"'))
      for (const mode of MODES) {
        const { status, stdout, stderr, calls } = run(mode, { mount })
        assert.deepEqual([status, stdout, stderr], [0, "", ""], mode)
        assert.equal(calls.includes("up"), mode === "up", mode)
      }
      const { status, stderr, answer } = run("project", { mount })
      assert.deepEqual([status, stderr], [0, ""])
      assert.ok(answer === `${DATABASE}\n${GOOD.render}.`, "the whole project")
    })
  }

  it("would start and give a project on another volume without this check", () => {
    const helper = (text: string) =>
      text.replace(
        "name = volume_mounted(project, services)",
        'name = project["volumes"]["postgres-data"]["name"] if mode != "prepare" else volume_mounted(project, services)'
      )
    const mount = { out: mounting({ volumes: [GATE, OTHER] }) }
    for (const mode of ["up", "project"] as const) {
      const control = run(mode, { mount })
      assert.equal(control.status, 1, mode)
      assert.deepEqual(control.calls, ["render", "mount"], mode)
      assert.match(control.stderr, /does not mount its own volume/, mode)
      assert.equal(control.answer, "", mode)
      const withoutMount = run(mode, { mount }, undefined, { helper })
      assert.equal(withoutMount.status, 0, withoutMount.stderr)
      assert.deepEqual(withoutMount.calls.slice(0, 2), ["render", "mount"], mode)
      if (mode === "up") assert.ok(withoutMount.calls.includes("up"), mode)
      else assert.equal(withoutMount.answer, `${DATABASE}\n${GOOD.render}.`, mode)
    }
  })
})

describe("the project and the environment (Spec 004, 8.5)", () => {
  // A variable that comes exported stays exported when a script gives it another value.
  const names = ["said", "answer", "render", "line", "literal"]
  const inherited = Object.fromEntries(names.map((name) => [name, "from outside"]))
  for (const [name, scene] of Object.entries<Scene>({
    "variables that come exported": { inherited },
    "a shell that exports all": { flags: ["-a"] },
  })) {
    it(`gives nothing of the project to the client with ${name}`, () => {
      for (const mode of MODES) {
        const { status, exported } = run(mode, {}, undefined, scene)
        assert.ok(!exported.includes(SENTINEL), `${mode}: no value of the project`)
        assert.equal(status, 0, mode)
      }
      const channel = (guard: string) =>
        `${guard.replace("/bin/sh", `/bin/sh ${scene.flags?.join(" ") ?? ""}`)} 9>&1 >/dev/null`
      const { status, exported } = run("project", {}, undefined, { inherited, channel })
      assert.ok(!exported.includes(SENTINEL), "project: no value of the project")
      assert.equal(status, 0, "project")
    })
  }
})

// Compose repeats the line that it does not accept. Of what it says, only the file, by a name of the
// product, and the number of the line are told.
describe("where a file of the configuration is wrong (Spec 004, 8.5)", () => {
  const CATEGORY = "the Compose file did not render: a line of an environment file is not valid"
  // The stand-in fails at the first file of each kind: portfolio.env, or the api.env of api-a.
  const wrong = (kind: string, said: string): Scene => ({
    after: () => `for file in $files; do case $file in ${kind}:*) say "${said}" ;; esac; done`,
  })
  const tells = (scene: Scene, says: string, name: string): void => {
    stops(scene, says, [], name)
    const { status, stdout, stderr, answer } = run("project", {}, undefined, scene)
    assert.ok(answer === "", name)
    assert.deepEqual([status, stdout, stderr], [1, "", `release images: ${says}\n`], name)
  }
  const line = `line 3: unexpected character in ${SENTINEL}`

  it("tells the file and the line, and nothing of what is in it", () => {
    for (const [kind, file] of [
      ["--env-file", "portfolio.env"],
      ["env_file", "api.env"],
    ] as const) {
      const said = `failed to read \${file#*:}: ${line}`
      tells(wrong(kind, said), `${CATEGORY}: ${file}, line 3`, file)
    }
  })

  it("tells only the kind of failure when the place is not one of its copies", () => {
    for (const [name, said] of Object.entries({
      "a file of another process": `failed to read /proc/1/fd/3: ${line}`,
      "a path that only starts as a copy": `failed to read \${file#*:}0: ${line}`,
      "a line that is not a number": `failed to read \${file#*:}: line 3${SENTINEL}: x`,
      "no line": `failed to read \${file#*:}: ${SENTINEL}`,
    })) {
      tells(wrong("env_file", said), CATEGORY, name)
    }
  })

  // The form of a template that does not end: Compose gives the file, and no line to tell.
  it("tells only the kind of failure for a $ that Compose cannot read, in both ways of giving a file", () => {
    const said = `failed to read \${file#*:}: Invalid template: pa\\\${${SENTINEL}`
    for (const kind of ["--env-file", "env_file"]) tells(wrong(kind, said), CATEGORY, kind)
  })
})

// The other tests render the versioned file with this helper, and the real client.
describe("the render of the fixture", () => {
  const helper = pathToFileURL(join(COMPOSE, "test/helpers/compose.mts")).href
  const program = (call: string) =>
    `import * as compose from ${JSON.stringify(helper)}; compose.${call}`
  const CALLS = ["productionCompose", "productionReferences", "developmentCompose"] as const
  // Another client in the place of Docker, the only program in the path. It keeps what it is given, takes
  // a .env of its folder when no file is named, as Compose does, and needs the plugin, which here only
  // the synthetic user has.
  const renders = (call: string, inherited: (root: string) => Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), "portfolio-fixture-"))
    try {
      for (const name of ["bin", "home", "tmp"]) mkdirSync(join(root, name))
      for (const name of ["home/.docker", "chosen"]) {
        mkdirSync(join(root, name, "cli-plugins"), { recursive: true })
        writeFileSync(join(root, name, "config.json"), `{"auths":{"${SENTINEL}":{}}}`)
      }
      writeFileSync(join(root, ".env"), `PORTFOLIO_POSTGRES_IMAGE=${SENTINEL}\n`)
      const env: Record<string, string> = { ...inherited(root), ...closed(root) }
      const plugins = resolve(root, env.DOCKER_CONFIG || "home/.docker", "cli-plugins")
      writeFileSync(join(plugins, "docker-compose"), "")
      writeFileSync(
        join(root, "bin/docker"),
        `#!/bin/sh
show() { while IFS= read -r line; do printf '%s\\n' "$line"; done < "$1"; }
{
  export -p
  previous=; named=
  for word; do
    printf '%s\\n' "$word"
    case $previous in --env-file) named=1; show "$word" ;; esac
    case $word in *.yml) show "$word" ;; esac
    previous=$word
  done
  [ -n "$named" ] || [ ! -e .env ] || show .env
} > ${root}/given
pwd > ${root}/folder
# Nothing out of the folder of the test is looked at.
config=
case $DOCKER_CONFIG in
  ${root}/*) [ ! -e "$DOCKER_CONFIG/config.json" ] || IFS= read -r config < "$DOCKER_CONFIG/config.json" ;;
esac
printf '%s' "$config" > ${root}/config
plugins=\${config#*'"cliPluginsExtraDirs":["'}; plugins=\${plugins%%'"'*}
case $plugins in ${root}/*) [ -e "$plugins/docker-compose" ] ;; *) false ;; esac ||
  { echo "no plugin" >&2; exit 1; }
echo '{"services":{}}'
`,
        { mode: 0o700 }
      )
      const { status, stderr } = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", program(call)],
        { cwd: root, encoding: "utf8", env }
      )
      const read = (name: string): string =>
        existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : ""
      const kept = { given: read("given"), folder: read("folder").trim(), config: read("config") }
      return { status, stderr, root, plugins, ...kept }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // What the shell or a caller could choose besides the values of the project.
  const CLIENT = ["DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_HOST", "DOCKER_CERT_PATH"]
  const PROJECT_OF = [
    "COMPOSE_FILE",
    "COMPOSE_ENV_FILES",
    "COMPOSE_PROFILES",
    "COMPOSE_PROJECT_NAME",
  ]
  const marked = (names: readonly string[]) =>
    Object.fromEntries(names.map((name) => [name, `/${SENTINEL}`]))

  it("gives the client the values of the fixture, and no file of the host", () => {
    const { given } = renders('productionCompose({}, { GIVEN: "own" })', () => ({}))
    assert.doesNotMatch(given, /- path: \/etc\/portfolio/)
    assert.match(given, /GIVEN=.?own/)
    assert.match(given, /SERVICE_VERSION=.?0\.5\.0/)
    assert.match(given, /DOCKER_HOST=.?unix:\/\/\/nonexistent\/docker\.sock/)
    assert.equal(given.match(/- path: \S+\/env\/\S+\.env$/gm)?.length, EVERY_ENV_FILE)
  })

  for (const call of CALLS) {
    it(`gives nothing of the shell to the client of ${call}`, () => {
      const names = [...CLIENT, ...PROJECT_OF, "PORTFOLIO_POSTGRES_IMAGE", "SERVICE_VERSION"]
      const { given } = renders(`${call}()`, (root) => ({
        ...marked(names),
        DOCKER_CONFIG: join(root, "chosen"),
      }))
      assert.notEqual(given, "")
      assert.doesNotMatch(given, /SENTINEL|\/chosen/)
    })

    it(`does not take a .env of the folder of the caller in ${call}`, () => {
      const { given, folder, root } = renders(`${call}()`, () => ({}))
      assert.doesNotMatch(given, /SENTINEL/)
      assert.match(given, /^--env-file$/m)
      assert.ok(folder.startsWith(`${root}/tmp/`), folder)
    })

    it(`finds the plugin that only the user has, and nothing else of the user, in ${call}`, () => {
      for (const inherited of [
        () => ({}),
        (root: string) => ({ DOCKER_CONFIG: join(root, "chosen") }),
      ]) {
        const { status, stderr, config, plugins } = renders(`${call}()`, inherited)
        assert.equal(status, 0, stderr)
        assert.deepEqual(JSON.parse(config), { cliPluginsExtraDirs: [plugins] })
      }
    })
  }

  for (const [name, value, folder] of [
    ["a relative DOCKER_CONFIG, from the folder of the caller", "chosen", "chosen"],
    ["an empty DOCKER_CONFIG, as the usual one", "", "home/.docker"],
  ] as const) {
    it(`finds the plugin of ${name}`, () => {
      for (const call of CALLS) {
        const own = renders(`${call}()`, () => ({ DOCKER_CONFIG: value }))
        assert.equal(own.status, 0, `${call}: ${own.stderr}`)
        const expected = { cliPluginsExtraDirs: [join(own.root, folder, "cli-plugins")] }
        assert.deepEqual(JSON.parse(own.config), expected, call)
      }
    })
  }

  it("does not let a caller of productionCompose choose the client, its folders or its project", () => {
    for (const name of ["PATH", "HOME", ...CLIENT, ...PROJECT_OF]) {
      const own = JSON.stringify({ GIVEN: "own", ...marked([name]) })
      const { given } = renders(`productionCompose({}, ${own})`, () => ({}))
      assert.match(given, /GIVEN=.?own/, name)
      assert.doesNotMatch(given, /SENTINEL/, name)
    }
  })
})

// The same script, with start-guard.py around the start: until when a record stays, and what it stops.
describe("a start and its record (Spec 004, 8.5, B2)", () => {
  const ATTEMPT = "a1".repeat(16)
  const text = (stage: string, boot = BOOTS[1]) =>
    JSON.stringify({
      ...{ version: 1, attempt: ATTEMPT, boot, invocation: null },
      ...{ createdAt: "2027-01-01T03:04:05Z", stage },
    })
  const holding = (content: string) => (directory: string) =>
    writeFileSync(join(directory, "attempt.json"), content, { mode: 0o600 })
  const again = () => undefined
  const attemptOf = (record: string) => (JSON.parse(record) as { attempt: string }).attempt
  const stageOf = (record: string) => (JSON.parse(record) as { stage: string }).stage
  // The command of the operator, with the same script, in the next boot or in this one.
  const reconciling = (boot: 0 | 1) => (root: string) => {
    writeFileSync(join(root, "boot_id"), `${BOOTS[boot]}\n`)
    const attempt = attemptOf(readFileSync(join(root, "state/attempt.json"), "utf8"))
    const args = ["-I", "-B", join(root, "start-guard.py"), "reconcile", attempt]
    const result = spawnSync("/usr/bin/python3", args, { encoding: "utf8", timeout: 30_000 })
    assert.equal(result.status, 0, result.stderr)
  }
  const pendingIn = (stage: string, attempt: string) =>
    `start guard: attempt ${attempt} stays pending in stage ${stage}: do not repeat before a reconciliation\n`
  const refusal = (attempt: string, stage: string) =>
    `start guard: a previous start was not confirmed (attempt ${attempt}, stage ${stage}): nothing was started\n`
  const product: Container = {
    ...{ id: "a1".repeat(32), project: "portfolio", service: "postgres", oneOff: "False" },
  }
  const good: Volume = { after: [product] }
  // The wait for the health ends at its first look, and the start one second after it was asked, however
  // slow the machine is.
  const impatient = (python: string) =>
    python.replace("            time.sleep(HEALTH_TICK)\n", "            self.guard.began -= 186\n")
  const hurried = (python: string) =>
    python.replace(
      '*PHASES["start"], given=project',
      "self.guard.now() + 1, self.guard.now() + 2, given=project"
    )
  // Only once: the client that the guard has now is not always its own child.
  const signals = (name: string) => (root: string) =>
    `[ -e ${root}/signalled ] || { : > ${root}/signalled; read -r pid < ${root}/guarding; kill -${name} "$pid"; }`

  it("asks nothing of Docker while there is a record, also one that cannot be read", () => {
    for (const stage of ["probe", "start", "protection", "ended", "unknown"]) {
      const result = run("up", {}, undefined, { state: holding(text(stage)) })
      assert.deepEqual([result.status, result.stdout], [76, ""], stage)
      assert.equal(result.stderr, refusal(ATTEMPT, stage))
      assert.deepEqual([result.calls, result.arguments], [[], ""], "not even the configuration")
      assert.equal(result.left.record, text(stage), "it is the same")
    }
    const cut = text("ended").slice(0, -1)
    const result = run("up", {}, undefined, { state: holding(cut) })
    const says = "start guard: the record of the last start cannot be read: nothing was started\n"
    assert.deepEqual([result.status, result.stderr, result.calls], [76, says, []])
    assert.equal(result.left.record, cut)
  })

  it("does not stop the modes that start nothing", () => {
    for (const mode of ["check", "prepare", "project"] as const) {
      const { status, left } = run(mode, {}, undefined, { state: holding(text("start")) })
      assert.deepEqual([status, left.record], [0, text("start")], mode)
    }
  })

  it("starts again after a start that was confirmed", () => {
    const result = run("up", {}, undefined, { volume: good, later: [again] })
    const [second] = result.later
    assert.deepEqual([result.status, result.stderr, result.left.files], [0, "", []])
    assert.deepEqual([second?.status, second?.stderr, second?.files], [0, "", []])
    assert.ok(second?.calls.includes("up"))
  })

  it("keeps the record after the end of the process, until another boot", () => {
    for (const [stage, scene, calls] of [
      ["probe", { probing: () => "kill -9 $PPID" }, 0],
      ["start", { starting: () => "kill -9 $PPID" }, 1],
    ] as const) {
      const result = run("up", {}, undefined, {
        ...{ volume: good, ...scene },
        later: [again],
      })
      const { record, files } = result.left
      assert.equal(result.status, null, stage)
      assert.equal(result.calls.filter((call) => call === "up").length, calls, stage)
      assert.equal(stageOf(record), stage)
      // The identifier of the check is there only when it was cut before its end.
      const names = stage === "probe" ? [`probe-${attemptOf(record)}.cid`] : []
      assert.deepEqual(files, ["attempt.json", ...names], stage)
      const [second] = result.later
      assert.deepEqual([second?.status, second?.calls], [76, []], stage)
      assert.equal(second?.stderr, refusal(attemptOf(record), stage))
    }
  })

  it("goes on after the reconciliation of a start that was cut, with what its check left", () => {
    // Only the first execution is cut: the file tells the client that it already was.
    const probing = (root: string) => `[ -e ${root}/cut ] || { : > ${root}/cut; kill -9 $PPID; }`
    const { later } = run("up", {}, undefined, {
      ...{ volume: good, probing },
      later: [reconciling(1), again],
    })
    for (const { status, stderr, calls, files } of later) {
      assert.deepEqual([status, stderr], [0, ""])
      assert.ok(calls.includes("probe") && calls.includes("up"))
      assert.equal(files.length, 1, "only the audit")
      assert.match(files[0] ?? "", /^reconciled-[0-9a-f]{32}\.json$/)
    }
    // And a file that stayed without its record.
    const name = `probe-${ATTEMPT}.cid`
    const state = (directory: string) => writeFileSync(join(directory, name), CID)
    assert.deepEqual(run("up", {}, undefined, { volume: good, state }).left.files, [])
  })

  it("needs a reconciliation after each refused check of the volume, in the same boot", () => {
    const empty: Volume = { ...good, probe: { status: 1 } }
    const { status, calls, left, stderr, later } = run("up", {}, undefined, {
      volume: empty,
      later: [again, reconciling(0), reconciling(0)],
    })
    assert.equal(status, 1)
    assert.ok(calls.includes("gone") && !calls.includes("up"))
    assert.ok(!calls.slice(calls.indexOf("probe")).some((call) => call.startsWith("stop ")))
    assert.equal(stageOf(left.record), "ended")
    assert.ok(stderr.endsWith(pendingIn("ended", attemptOf(left.record))), stderr)
    assert.deepEqual(
      later.map((own) => own.status),
      [76, 1, 1]
    )
  })

  it("does not take the status of the check for its end", () => {
    const refused = { probe: { status: 1 } }
    for (const [name, scene] of Object.entries<Scene>({
      "no identifier": { volume: refused, cid: "" },
      "another text": { volume: refused, cid: SENTINEL },
      "a container that is still there": { volume: refused, lingers: true },
      // The second answer comes after the wait for it ended, and the stage has time left.
      "an answer that is slower than the wait": {
        ...{ volume: refused, lingers: true, asking: "/bin/sleep 2" },
      },
      "a client that failed without one": { volume: { probe: { status: 125 } }, cid: "" },
    })) {
      const { status, stderr, calls, left } = run("up", {}, undefined, scene)
      assert.equal(status, 1, name)
      assert.ok(!calls.includes("up"), name)
      assert.equal(stageOf(left.record), "probe", name)
      const says =
        "start guard: the check of the volume has no certain end: the product was not started\n"
      assert.equal(stderr, `${says}${pendingIn("probe", attemptOf(left.record))}`, name)
      assert.deepEqual(left.files, ["attempt.json"], name)
    }
  })

  it("waits for the health by itself, and a product without it leaves no request", () => {
    const twice = [...PRODUCT, "worker"]
    const silence = "Docker did not answer about its containers"
    const without = (...gone: string[]) => ({
      out: `${PRODUCT.filter((name) => !gone.includes(name)).join("\n")}\n${SENTINEL}\n`,
    })
    const scenes: [string, Scene, string][] = [
      ["one that is not healthy", { healthy: without("worker") }, "worker is not healthy"],
      [
        "one of each",
        { healthy: without("worker", "rum-b"), listed: without("rum-b") },
        "worker is not healthy, rum-b has no container",
      ],
      [
        "two containers of one service",
        { listed: { out: `${twice.join("\n")}\n` } },
        "worker has more than one container",
      ],
      ["no answer", { healthy: { status: 1, err: NOISE } }, silence],
      ["an answer with a failure", { healthy: { ...without(), status: 1 } }, silence],
      ["no list of all", { listed: { status: 1 } }, silence],
    ]
    for (const [name, scene, why] of scenes) {
      const result = run("up", {}, undefined, {
        ...{ volume: good, ...scene },
        guard: impatient,
      })
      const { record } = result.left
      assert.equal(result.status, 1, name)
      assert.equal(
        result.stderr,
        `start guard: the product did not become healthy in time: ${why}\n${pendingIn("ended", attemptOf(record))}`,
        name
      )
      assert.equal(result.calls.at(-1), "list all", `${name}: the volume is still looked at`)
    }
  })

  it("keeps what a start without an answer may have asked", () => {
    for (const [name, scene, status, says] of [
      ["a failure", { up: { status: 7 } }, 7, /^release images: the start failed, [^\n]+\n/],
      [
        "the cut",
        { starting: () => "exec /bin/sleep 20", guard: hurried },
        124,
        /^start guard: the time of stage start ended and its effects are unknown: [^\n]+\n/,
      ],
      [
        "a signal",
        { starting: () => "kill -TERM $PPID; exec /bin/sleep 20" },
        143,
        /^start guard: a signal interrupted stage start: [^\n]+\n/,
      ],
    ] as const) {
      const result = run("up", {}, undefined, { ...scene, volume: good })
      const { record } = result.left
      assert.equal(result.status, status, `${name}: ${result.stderr}`)
      assert.match(result.stderr, says, name)
      assert.ok(result.stderr.endsWith(pendingIn("start", attemptOf(record))), name)
      assert.equal(result.calls.at(-1), "list all", `${name}: the volume is still looked at`)
    }
  })

  it("ends by a signal during the wait for the health, and still looks at the volume", () => {
    for (const [name, status] of [
      ["TERM", 143],
      ["INT", 130],
      ["HUP", 129],
    ] as const) {
      const result = run("up", {}, undefined, {
        ...{ volume: good, healthy: { out: "" }, looking: signals(name) },
      })
      const { record } = result.left
      assert.equal(result.status, status, result.stderr)
      const says = `start guard: a signal interrupted stage protection: do not repeat before a reconciliation\n`
      // Nothing was asked that has no answer.
      assert.equal(result.stderr, `${says}${pendingIn("ended", attemptOf(record))}`, name)
      assert.equal(result.calls.filter((call) => call === "healthy").length, 1, name)
      assert.equal(result.calls.at(-1), "list all", name)
    }
  })

  it("ends the protection of the volume before it ends by a signal", () => {
    const intruder: Container = { id: "0f".repeat(32) }
    const stopped = `postgres volume: unexpected container(s) mount ${DATABASE} and were stopped: ${intruder.id}\n`
    for (const [name, status] of [
      ["TERM", 143],
      ["INT", 130],
      ["HUP", 129],
    ] as const) {
      for (const [volume, lines, last] of [
        [good, "", "list all"],
        [{ after: [product, intruder] }, stopped, "list running"],
      ] as const) {
        const result = run("up", {}, undefined, { volume, protecting: signals(name) })
        assert.equal(result.status, status, result.stderr)
        const says = `${lines}start guard: a signal interrupted stage protection: do not repeat before a reconciliation\n`
        const pending = pendingIn("ended", attemptOf(result.left.record))
        assert.equal(result.stderr, `${says}${pending}`, name)
        assert.equal(result.calls.at(-1), last, name)
        const stops = result.calls.filter((call) => call.startsWith("stop "))
        assert.deepEqual(stops, lines ? [`stop ${intruder.id}`] : [], name)
      }
    }
  })

  it("protects the volume also after a failure of its own, and never says that nothing started", () => {
    const intruder: Container = { id: "0f".repeat(32) }
    const volume = { after: [product, intruder] }
    const failing = (at: string) => (python: string) =>
      python.replace(at, `${/ */.exec(at)?.[0] ?? ""}raise MemoryError("${SENTINEL}")\n`)
    for (const [name, at, stage] of [
      ["after the start", '            self.advance("protection")\n', "start"],
      ["in the health", "            time.sleep(HEALTH_TICK)\n", "protection"],
    ] as const) {
      const guard = failing(at)
      const result = run("up", {}, undefined, { volume, guard, healthy: { out: "" } })
      const { record } = result.left
      assert.equal(result.status, 1, name)
      assert.equal(
        result.stderr,
        `start guard: the guard failed after the start was asked, and containers may have changed\n` +
          `postgres volume: unexpected container(s) mount ${DATABASE} and were stopped: ${intruder.id}\n` +
          pendingIn(stage, attemptOf(record)),
        name
      )
      assert.ok(result.calls.includes(`stop ${intruder.id}`), name)
    }
    // Without the protection too, and with the status of the start, when it came first.
    for (const up of [0, 7]) {
      const guard = failing('        listed = self.containers("all", "list")\n')
      const { status, stderr, left } = run("up", {}, undefined, {
        volume,
        guard,
        up: { status: up },
      })
      assert.equal(status, up || 1)
      const says =
        "start guard: the guard failed before the volume was protected: look at its containers now\n"
      const stage = up ? "start" : "protection"
      assert.ok(stderr.endsWith(`${says}${pendingIn(stage, attemptOf(left.record))}`), stderr)
    }
    // In the check of the volume, and out of everything that knows a stage.
    const probe = run("up", {}, undefined, {
      volume,
      guard: failing("        passed = outcome.answered() and outcome.status == 0\n"),
    })
    const unknown = "start guard: the guard failed in stage probe, and its effects are unknown\n"
    assert.equal(probe.stderr, `${unknown}${pendingIn("probe", attemptOf(probe.left.record))}`)
    assert.ok(probe.status === 1 && !probe.calls.includes("up"))
    const lost = run("up", {}, undefined, {
      volume,
      guard: failing("            found = known_record(directory)\n"),
    })
    assert.equal(lost.status, 1)
    assert.match(lost.stderr, /^start guard: the guard failed, and containers may have changed/)
    assert.doesNotMatch(lost.stderr, /nothing was started|SENTINEL/)
  })

  it("has no record before its checks end, and needs a Docker of this machine", () => {
    for (const [name, out] of Object.entries({
      "another machine": "ssh://host\n",
      "a port": "tcp://127.0.0.1:2375\n",
      nothing: "",
    })) {
      const result = run("up", {}, undefined, { address: { out }, volume: good })
      const says = "start guard: the Docker address is not a local socket: nothing was started\n"
      assert.deepEqual([result.status, result.stderr], [1, says], name)
      assert.equal(result.calls.at(-1), "address", name)
      assert.deepEqual([result.records, result.left.files], [[], []], name)
    }
  })

  it("repeats only the words that the scripts have, and never another text", () => {
    const line = "mode=${1:-}\n"
    const shell = (own: string) =>
      own.replace(
        line,
        `${line}[ "$mode" != admit ] || { echo "${SENTINEL} of a program" >&2; exit 5; }\n`
      )
    const { status, stdout, stderr, calls, left } = run("up", {}, undefined, { shell })
    const says = "start guard: the checks ended without a known answer: nothing was started\n"
    assert.deepEqual([status, stdout, stderr, calls, left.files], [1, "", says, [], []])
  })

  it("tells why it cannot keep its clients under control, and that nothing was started", () => {
    const says =
      "start guard: this machine cannot keep the clients of a start under control: nothing was started\n"
    const loaded = "\n# On a disk, because the record"
    for (const [name, change] of Object.entries({
      "no signals by descriptor": "del os.pidfd_open",
      "no adoption of descendants": "ctypes.CDLL = lambda *_, **__: None",
      // It ends with the guard, which has its input.
      "a child of another program": 'own = subprocess.Popen(["/bin/cat"], stdin=subprocess.PIPE)',
    })) {
      const guard = (python: string) => python.replace(loaded, `\n${change}${loaded}`)
      const result = run("up", {}, undefined, { guard, volume: good })
      assert.deepEqual([result.status, result.stderr], [1, says], name)
      assert.deepEqual([result.calls, result.left.files], [[], []], name)
    }
  })

  it("protects the volume when its words cannot get out as usual", () => {
    const intruder: Container = { id: "0f".repeat(32) }
    const guard = (python: string) =>
      python.replace(/^( +)writer\.start\(\)$/m, '$1raise RuntimeError("no thread")')
    for (const [stderr, told] of [
      [undefined, true],
      ["read-only", false],
      ["broken pipe", false],
    ] as const) {
      const result = run("up", {}, undefined, {
        ...{ guard, up: { status: 7 }, volume: { after: [product, intruder] } },
        ...(stderr ? { stderr } : {}),
      })
      assert.equal(result.status, 7, result.stderr)
      assert.ok(result.calls.includes(`stop ${intruder.id}`), stderr)
      assert.equal(stageOf(result.left.record), "start")
      assert.equal(/were stopped: [0-9a-f]{64}\n/.test(result.stderr), told, stderr)
    }
  })

  it("starts nothing when the record cannot be written", () => {
    if (process.getuid?.() === 0) return
    // The folder takes no new file when the record would come.
    const state = (directory: string) => mkdirSync(join(directory, "attempt.json.new"))
    const result = run("up", {}, undefined, { state, volume: good })
    const says = "start guard: the record was not confirmed on disk: nothing was started\n"
    assert.deepEqual([result.status, result.stderr], [1, says])
    assert.ok(!result.calls.includes("probe"))
  })

  it("tells a start whose confirmation is not on disk, and stays suspended", () => {
    if (process.getuid?.() === 0) return
    const scene = {
      volume: good,
      guard: (python: string) =>
        python.replace("        os.unlink(RECORD, dir_fd=directory)\n", "        raise OSError\n"),
    }
    const result = run("up", {}, undefined, { ...scene, later: [again] })
    assert.equal(result.status, 1)
    const attempt = attemptOf(result.left.record)
    const says = "start guard: the product started, but the next start may stay suspended\n"
    assert.equal(result.stderr, `${says}${pendingIn("ended", attempt)}`)
    assert.equal(result.later[0]?.status, 76)
  })
})
