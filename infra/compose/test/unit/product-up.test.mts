// The start and the reload of portfolio.service use what was checked (CA-40, T41): the commands of the
// unit run in order, with the environment files read again before each one, as systemd does, and the
// real Compose renders. Only the engine is a stand-in, and it changes the host in the middle.
import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { describe, it, type TestContext } from "node:test"

import { PRODUCT_SERVICES } from "../../../systemd/validate.mts"
import { runProcess } from "../helpers/alerting.mts"
import { FIXTURE_ENV, PRODUCTION_COMPOSE, type RenderedCompose } from "../helpers/compose.mts"

const COMPOSE = resolve(import.meta.dirname, "../..")
const UNIT = readFileSync(resolve(COMPOSE, "../systemd/portfolio.service"), "utf8")
const digest = (fill: string) => `sha256:${fill.repeat(64)}`
const WEB = `ghcr.io/alfredo-petri/portfolio-web@${digest("3")}`
const MARKED = `ghcr.io/alfredo-petri/portfolio-web@${digest("b")}`
const SECRET = 'SENTINEL_$x${y}$$z "quoted"'
// Compose doubles the sign in what it prints, and reads it back as one.
const RENDERED = SECRET.replaceAll("$", "$$$$")

const realDocker = (process.env.PATH ?? "")
  .split(delimiter)
  .map((path) => join(path, "docker"))
  .find((path) => existsSync(path))

type Host = {
  root: string
  etc: string
  compose: string
  environment: Record<string, string>
}

const install = (t: TestContext): Host => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-up-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const etc = join(root, "etc")
  const project = join(root, "opt")
  const compose = join(project, "infra/compose/compose.production.yml")
  mkdirSync(etc)
  mkdirSync(join(root, "bin"))
  mkdirSync(join(project, "infra/compose"), { recursive: true })
  for (const name of ["release-images.sh", "postgres-volume.sh"]) {
    const text = readFileSync(join(COMPOSE, name), "utf8")
      .replaceAll("/etc/portfolio", etc)
      .replaceAll("/opt/portfolio", project)
    writeFileSync(join(project, "infra/compose", name), text)
  }
  writeFileSync(
    compose,
    readFileSync(PRODUCTION_COMPOSE, "utf8").replaceAll("/etc/portfolio/", `${etc}/`)
  )
  writeFileSync(join(etc, "api.env"), `TOKEN='${SECRET}'\n`)
  return { root, etc, compose, environment: { ...FIXTURE_ENV } }
}

const envText = (values: Record<string, string>) =>
  Object.entries(values)
    .map(([name, value]) => `${name}=${value}\n`)
    .join("")

// `change` runs in the engine, at the first call that has `at`, after its answer was decided.
const start = async (
  host: Host,
  key: "start" | "reload",
  { at = "", change = "" }: { at?: string; change?: string } = {}
) => {
  const { root, etc } = host
  const log = join(root, "calls.log")
  const used = join(root, "used.json")
  for (const path of [log, used, join(root, "changed")]) rmSync(path, { force: true })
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
  *" volume ls "*) printf 'portfolio_postgres-data\\nportfolio-other\\n' ;;
  *" ps "*) [ -e ${root}/running ] && echo 'id|portfolio-postgres-1|portfolio/postgres/False' ;;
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

const setLine = (host: Host, name: string, value: string) =>
  `sed -i '/^${name}=/d' ${host.etc}/portfolio.env; echo '${name}=${value}' >> ${host.etc}/portfolio.env`

describe(
  "what portfolio.service starts is what it checked (CA-40, T41)",
  { timeout: 300_000 },
  () => {
    for (const key of ["start", "reload"] as const) {
      it(`starts the eight services with the checked render on ${key}`, async (t) => {
        const host = install(t)
        const { status, stderr, used, calls } = await start(host, key)
        assert.equal(status, 0, stderr)
        assert.ok(used)
        assert.equal(used.services["web-a"]?.image, WEB)
        assert.equal(
          used.services["api-a"]?.environment?.TOKEN,
          RENDERED,
          "a value keeps every sign"
        )
        assert.equal(used.volumes["postgres-data"]?.name, "portfolio_postgres-data")
        // With the other services in the project, none of their containers becomes an orphan.
        for (const name of ["signoz-ui", "signoz-clickhouse", "backup"])
          assert.ok(used.services[name])
        const up = calls.split("\n").filter((line) => line.includes(" up "))
        assert.equal(up.length, 1)
        assert.ok(
          up[0]?.endsWith(
            ` up -d --pull never --remove-orphans --wait ${PRODUCT_SERVICES.join(" ")}`
          )
        )
        // Neither in an argument, which any user of the machine can read, nor in the journal.
        assert.doesNotMatch(calls + stderr, /SENTINEL|fixture-/)
      })

      it(`does not take on ${key} a choice that changed after the check`, async (t) => {
        const host = install(t)
        const image = "s#\\${PORTFOLIO_WEB_IMAGE:[^}]*}#"
        const changes: Record<string, string> = {
          "the image in portfolio.env": setLine(host, "PORTFOLIO_WEB_IMAGE", MARKED),
          "the volume in portfolio.env": setLine(
            host,
            "PORTFOLIO_POSTGRES_VOLUME",
            "portfolio-other"
          ),
          "the Compose file": `sed -i '${image}${MARKED}#' ${host.compose}`,
          "one more variable in the Compose file": `sed -i 's/^    environment:$/&\\n      ADDED_LATER: "1"/' ${host.compose}`,
          "the file of a service": `echo TOKEN=changed > ${host.etc}/api.env`,
          "a .env of the project": `echo COMPOSE_PROFILES=jobs > ${host.root}/opt/.env`,
        }
        for (const [name, change] of Object.entries(changes)) {
          const original = readFileSync(host.compose)
          for (const at of [" config ", " image inspect ", " volume ls ", " run "]) {
            const { status, stderr, used, changed, calls } = await start(host, key, { at, change })
            const label = `${name} at${at}`
            assert.ok(changed, `${label}: the change happened`)
            assert.equal(status, 0, `${label}: ${stderr}`)
            assert.doesNotMatch(calls, /volume=portfolio-other|src=portfolio-other/, label)
            assert.equal(used?.services["web-a"]?.image, WEB, label)
            assert.equal(used?.services["web-b"]?.image, WEB, label)
            assert.doesNotMatch(JSON.stringify(used), /ADDED_LATER/, label)
            const enabled = readFileSync(join(host.root, "enabled"), "utf8").split("\n")
            assert.ok(enabled.includes("web-a") && !enabled.includes("backup"), label)
            assert.equal(used?.volumes["postgres-data"]?.name, "portfolio_postgres-data", label)
            assert.equal(used?.services["api-a"]?.environment?.TOKEN, RENDERED, label)
            writeFileSync(host.compose, original)
            writeFileSync(join(host.etc, "api.env"), `TOKEN='${SECRET}'\n`)
            rmSync(join(host.root, "opt/.env"), { force: true })
          }
        }
      })

      it(`starts nothing on ${key} when the first reading is already refused`, async (t) => {
        const host = install(t)
        for (const [name, value, problem] of [
          ["PORTFOLIO_WEB_IMAGE", MARKED, /has test content/],
          ["PORTFOLIO_POSTGRES_VOLUME", "portfolio-missing", /portfolio-missing does not exist/],
          ["PORTFOLIO_POSTGRES_VOLUME", "other_data", /PORTFOLIO_POSTGRES_VOLUME must be/],
          ["PORTFOLIO_WORKER_IMAGE", "", /did not render/],
        ] as const) {
          host.environment = { ...FIXTURE_ENV, [name]: value }
          const { status, stderr, calls, used } = await start(host, key)
          assert.equal(status, 1, `${name}=${value}`)
          assert.match(stderr, problem)
          assert.equal(used, undefined)
          assert.doesNotMatch(calls, / up | stop | rm | pull /)
        }
      })
    }
  }
)
