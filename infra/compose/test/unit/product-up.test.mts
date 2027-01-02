// The start and the reload of portfolio.service use what was checked (CA-40, T41), even when the host
// changes in the middle.
import assert from "node:assert/strict"
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { PRODUCT_SERVICES } from "../../../systemd/validate.mts"
import { FIXTURE_ENV } from "../helpers/compose.mts"
import { type Host, install, MARKED, SECRET, start } from "../helpers/product.mts"

const WEB = `ghcr.io/alfredo-petri/portfolio-web@sha256:${"3".repeat(64)}`
// Compose doubles the sign in what it prints, and reads it back as one.
const RENDERED = SECRET.replaceAll("$", "$$$$")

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
          up[0]?.endsWith(` up -d --pull never --remove-orphans ${PRODUCT_SERVICES.join(" ")}`)
        )
        assert.deepEqual(readdirSync(host.state), [], "a start that was confirmed leaves no record")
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
