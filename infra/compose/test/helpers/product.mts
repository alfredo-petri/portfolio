// The commands of portfolio.service in a copy of the host, with the environment files read again before
// each one, as systemd does, and the real Compose renders. Only the engine is a stand-in.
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
import { delimiter, join, resolve } from "node:path"
import type { TestContext } from "node:test"

import { runProcess } from "./alerting.mts"
import { PRODUCT_SERVICES } from "../../../systemd/validate.mts"
import { FIXTURE_ENV, PRODUCTION_COMPOSE, type RenderedCompose } from "./compose.mts"

const COMPOSE = resolve(import.meta.dirname, "../..")
const UNIT = readFileSync(resolve(COMPOSE, "../systemd/portfolio.service"), "utf8")
export const MARKED = `ghcr.io/alfredo-petri/portfolio-web@sha256:${"b".repeat(64)}`
// The identifier of a container that is not of the product.
export const FOREIGN = "0f".repeat(32)
export const SECRET = 'SENTINEL_$x${y}$$z "quoted"'

const realDocker = (process.env.PATH ?? "")
  .split(delimiter)
  .map((path) => join(path, "docker"))
  .find((path) => existsSync(path))

export type Host = {
  root: string
  etc: string
  // The folder of the record of start-guard.py.
  state: string
  compose: string
  environment: Record<string, string>
}

export const install = (t: TestContext): Host => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-up-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const etc = join(root, "etc")
  const project = join(root, "opt")
  const compose = join(project, "infra/compose/compose.production.yml")
  const state = join(root, "state")
  mkdirSync(etc)
  mkdirSync(state, { mode: 0o700 })
  mkdirSync(join(root, "bin"))
  mkdirSync(join(project, "infra/compose"), { recursive: true })
  for (const name of [
    ...["release-images.sh", "start-guard.py", "frozen-config.py", "postgres-volume.sh"],
  ]) {
    const text = readFileSync(join(COMPOSE, name), "utf8")
      .replaceAll("/etc/portfolio", etc)
      .replaceAll("/opt/portfolio", project)
      .replaceAll("/var/lib/portfolio/start-guard", state)
    writeFileSync(join(project, "infra/compose", name), text)
  }
  writeFileSync(
    compose,
    readFileSync(PRODUCTION_COMPOSE, "utf8").replaceAll("/etc/portfolio/", `${etc}/`)
  )
  writeFileSync(join(etc, "api.env"), `TOKEN='${SECRET}'\n`)
  return { root, etc, state, compose, environment: { ...FIXTURE_ENV } }
}

const envText = (values: Record<string, string>) =>
  Object.entries(values)
    .map(([name, value]) => `${name}=${value}\n`)
    .join("")

type Engine = {
  // `change` runs in the engine, at the first call that has `at`, after its answer was decided.
  at?: string
  change?: string
  volumes?: readonly string[]
  // When a container that is not of the product is on the volume.
  foreign?: "before" | "after"
}

// Every call is a host without a start that waits for a reconciliation.
export const start = async (
  host: Host,
  key: "start" | "reload",
  {
    at = "",
    change = "",
    volumes = ["portfolio_postgres-data", "portfolio-other"],
    foreign,
  }: Engine = {}
) => {
  const { root, etc, state } = host
  for (const name of readdirSync(state)) rmSync(join(state, name))
  const listed = `[ ! -e ${root}/stopped ] && echo '${FOREIGN} other'`
  const intruder = {
    none: ":",
    before: listed,
    after: `[ -e ${root}/running ] && ${listed}`,
  }[foreign ?? "none"]
  const log = join(root, "calls.log")
  const used = join(root, "used.json")
  for (const path of [log, used, join(root, "changed"), join(root, "stopped")])
    rmSync(path, { force: true })
  writeFileSync(join(etc, "portfolio.env"), envText(host.environment))
  writeFileSync(
    join(root, "bin/docker"),
    `#!/bin/bash
echo "$*" >> ${log}
change() {
  if [ -n "${at}" ] && [ ! -e ${root}/changed ] && [[ " $all " == *"${at}"* ]]; then
    : > ${root}/changed
    ${change || ":"}
  fi
}
all="$*"
case " $* " in
  *" compose "*" up "*)
    # What the start would create: the same command, only rendered.
    options=()
    for word in "$@"; do [ "$word" = up ] && break; options+=("$word"); done
    input=$(cat)
    ${realDocker} "\${options[@]}" --profile '*' config --format json <<< "$input" > ${used} || exit 1
    ${realDocker} "\${options[@]}" config --services <<< "$input" > ${root}/enabled || exit 1
    : > ${root}/running
    ;;
  *" compose "*) ${realDocker} "$@"; status=$?; change; exit $status ;;
  *" image inspect "*)
    printf 'digest:"%s"\\n' "\${!#}"
    [ "\${!#}" = "${MARKED}" ] && printf 'label:"io.portfolio.content":"test"\\n'
    echo end
    ;;
  *" context inspect "*) echo unix:///run/docker.sock ;;
  *" --filter label=com.docker.compose.project=portfolio "*) printf '%s\\n' ${PRODUCT_SERVICES.join(" ")} ;;
  *" volume ls "*) printf '%s\\n' ${volumes.join(" ")} ;;
  *" stop ${FOREIGN} "*) : > ${root}/stopped ;;
  *" ps "*)
    [ -e ${root}/running ] && echo '${"a1".repeat(32)} product'
    ${intruder}
    ;;
esac
change
exit 0
`
  )
  chmodSync(join(root, "bin/docker"), 0o755)
  rmSync(join(root, "running"), { force: true })

  const keys = key === "start" ? ["ExecStartPre", "ExecStart", "ExecStartPost"] : ["ExecReload"]
  const commands = keys.flatMap((name) =>
    [...UNIT.matchAll(new RegExp(`^${name}=(.*)$`, "gm"))].map(([, line = ""]) =>
      line
        .replaceAll("/opt/portfolio", join(root, "opt"))
        .replaceAll("/etc/portfolio", etc)
        .replaceAll("/usr/bin/docker", join(root, "bin/docker"))
    )
  )
  let result = { status: 0 as number | null, stdout: "", stderr: "" }
  for (const command of commands) {
    const file = Object.fromEntries(
      readFileSync(join(etc, "portfolio.env"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
    )
    result = await runProcess("sh", ["-c", command], {
      PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`,
      HOME: root,
      PORTFOLIO_DOCKER_CONTEXT: "default",
      ...file,
    })
    if (result.status !== 0) break
  }
  const calls = readFileSync(log, "utf8")
  return {
    ...result,
    calls,
    changed: existsSync(join(root, "changed")),
    used: existsSync(used)
      ? (JSON.parse(readFileSync(used, "utf8")) as RenderedCompose & {
          volumes: Record<string, { name: string }>
        })
      : undefined,
  }
}
