// Real SigNoz stack (Spec 004, 6.1, 10.1, 10.2, DP-01/D-044, T18/T21): the telemetry services of the
// production Compose file with pinned images. It covers ingestion, retention, limits, every branch of
// the alert queries and the alert e-mails of the four telemetry codes. The repair of the rules and the
// restart are in signoz-rules.integration.test.mts, so that the two run side by side in the CI.
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { SCENARIOS, scenarioFires, scenarioQuery, SEND } from "../helpers/alert-scenarios.mts"
import { waitFor } from "../helpers/fixture.mts"
import { API, telemetryStack } from "../helpers/signoz-stack.mts"

const CODES = ["http-5xx", "latency", "queue-error-delay", "rum-limits"]

// The first 5xx and the first failed job of a process create their series.
const SEND_PROBLEMS = `${SEND}
await sendMetrics("portfolio-api", "${API}", [
  requests([
    { route: "/v1/contact-messages", status: 202, ms: 30, count: 41 },
    { route: "/v1/contact-messages", status: 500, ms: 1800, count: 5 },
    { route: "/health/ready", status: 503, ms: 3000, count: 95 },
  ]),
  counter("portfolio.job.definitive_failures", 1),
])
await pages(12, [[0.01, "good"], [0.3, "poor"]])
`

// From the network of the RUM gateway only OTLP may answer.
const PROBE_PORTS = `
import net from "node:net"
const open = (port) => new Promise((resolve) => {
  const socket = net.connect({ host: "signoz-otel-collector", port, timeout: 2000 })
  const finish = (result) => { socket.destroy(); resolve(result) }
  socket.on("connect", () => finish(true)).on("error", () => finish(false)).on("timeout", () => finish(false))
})
console.log(JSON.stringify(await Promise.all([1777, 13133, 8888, 4318].map(open))))
`

const PROBE_AUTHENTICATION = `
const response = await fetch("http://signoz-clickhouse:8123/?query=select%201")
console.log(response.status)
`

describe("SigNoz telemetry stack (T18/T21)", { timeout: 3_600_000 }, () => {
  it("ingests, limits and alerts by e-mail", async (t) => {
    const { stack, ttls, firstStart, sendScenarios } = telemetryStack(t)
    await firstStart()
    const initialTtls = ttls()
    assert.match(initialTtls, /signoz_index_v3\t.*toIntervalSecond\(604800\)/)
    assert.match(initialTtls, /logs_v2\t.*toIntervalSecond\(1209600\)/)
    assert.match(initialTtls, /samples_v4\t.*toIntervalSecond\(2592000\)/)

    assert.equal(
      stack.sql(
        "select groupArray(value) from system.settings where name in ('max_memory_usage', 'max_memory_usage_for_user')"
      ),
      "['536870912','536870912']"
    )
    assert.equal(
      stack.sql(
        "select name from system.tables where database = 'system' and engine like '%MergeTree' and not match(engine_full, 'TTL')"
      ),
      "",
      "a system table without TTL grows until the disk is full"
    )
    assert.deepEqual(JSON.parse(stack.runScript("net-gateway-collector", PROBE_PORTS)), [
      false,
      false,
      false,
      true,
    ])
    assert.notEqual(stack.runScript("net-signoz", PROBE_AUTHENTICATION).trim(), "200")

    const now = await sendScenarios()
    const wrong = SCENARIOS.filter(
      (scenario) =>
        scenarioFires(scenario.code, stack.sql(scenarioQuery(scenario, now))) !== scenario.fires
    )
    assert.deepEqual(
      wrong.map(({ code, name, fires }) => `${code}: ${name} must ${fires ? "" : "not "}fire`),
      []
    )

    // The rules run every minute, so this covers a full evaluation of the normal data.
    const remaining = now + 150_000 - Date.now()
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, remaining)))
    assert.deepEqual(stack.mails(), [], "normal telemetry must not alert")
    stack.runScript("net-gateway-collector", SEND_PROBLEMS)
    const subjects = await waitFor(
      () => {
        const found = stack.mails().map(({ subject }) => subject)
        return CODES.every((code) => found.some((subject) => subject.endsWith(` ${code}`)))
          ? found
          : undefined
      },
      8 * 60_000,
      "the alert e-mail of the four telemetry codes"
    )
    assert.ok(subjects.includes("[portfolio] [critical] http-5xx"), subjects.join())
    assert.ok(subjects.includes("[portfolio] [warning] latency"), subjects.join())
    assert.equal(new Set(subjects).size, subjects.length, "one e-mail per alert")
    assert.ok(stack.mails().every(({ authenticated }) => authenticated))
  })
})
