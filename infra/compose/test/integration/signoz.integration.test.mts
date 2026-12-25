// Real SigNoz stack (Spec 004, 6.1, 10.1, 10.2, DP-01/D-044, T18/T21): the telemetry services of the
// production Compose file with pinned images. It covers ingestion, retention, limits, the alert
// e-mails of the four telemetry codes and a restart over the same volumes.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { TELEMETRY_SERVICES } from "../../../systemd/validate.mts"
import { ROOT } from "../helpers/compose.mts"
import { waitFor } from "../helpers/fixture.mts"
import { CREDENTIALS, ProductionStack } from "../helpers/production-stack.mts"

// Longer runs repeat the restart; the CI does it once.
const RESTARTS = Number(process.env.PORTFOLIO_SIGNOZ_RESTARTS ?? "1")
// TimeoutStartSec of the unit that starts these services.
const UNIT_LIMIT_MS =
  Number(
    /^TimeoutStartSec=(\d+)$/m.exec(
      readFileSync(join(ROOT, "infra/systemd/portfolio-telemetry.service"), "utf8")
    )?.[1]
  ) * 1000

const CODES = ["http-5xx", "latency", "queue-error-delay", "rum-limits"]

const SEND = `
const base = "http://signoz-otel-collector:4318"
const attribute = (key, value) => ({ key, value: typeof value === "number" ? { doubleValue: value } : { stringValue: value } })
const attributes = (values) => Object.entries(values).map(([key, value]) => attribute(key, value))
const random = (size) => Array.from({ length: size }, () => Math.floor(Math.random() * 16).toString(16)).join("")
const nano = (offset = 0) => String(BigInt(Date.now() + offset) * 1000000n)
const send = async (path, body) => {
  const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  if (response.status !== 200) throw new Error(path + " returned " + response.status)
}
const resource = (service, instance) => ({ attributes: attributes({ "service.name": service, "service.version": "0.4.2", "deployment.environment": "isolated", "service.instance.id": instance }) })
const sendMetrics = (service, instance, metrics) => send("/v1/metrics", { resourceMetrics: [{ resource: resource(service, instance), scopeMetrics: [{ scope: { name: "portfolio" }, metrics }] }] })
const BOUNDS = [0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000]
// Cumulative histogram, as the OTLP exporter of the services sends it.
const requests = (series) => ({ name: "http.server.request.duration", unit: "ms", histogram: { aggregationTemporality: 2, dataPoints: series.map(({ route, status, ms, count }) => {
  const bucket = BOUNDS.findIndex((bound) => ms <= bound)
  return { attributes: attributes({ "http.request.method": "POST", "http.route": route, "http.response.status_code": String(status) }), startTimeUnixNano: nano(-60000), timeUnixNano: nano(), count: String(count), sum: ms * count, min: ms, max: ms, explicitBounds: BOUNDS, bucketCounts: [...BOUNDS, 0].map((_, index) => String(index === bucket ? count : 0)) }
}) } })
const gauge = (name, value, values = {}) => ({ name, gauge: { dataPoints: [{ attributes: attributes(values), timeUnixNano: nano(), asDouble: value }] } })
const counter = (name, value) => ({ name, sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [{ attributes: attributes({ "messaging.destination.name": "contact.notify" }), startTimeUnixNano: nano(-60000), timeUnixNano: nano(), asInt: String(value) }] } })
const page = (values) => {
  const span = ([value, rating], index) => ({ traceId: random(32), spanId: random(16), name: "web_vitals", kind: 1, startTimeUnixNano: nano(index - 10), endTimeUnixNano: nano(index - 10), attributes: attributes({ "page.route": "home_en", "web_vital.name": "CLS", "web_vital.value": value, "web_vital.rating": rating }) })
  return { resource: resource("portfolio-web", random(32)), scopeSpans: [{ scope: { name: "portfolio.web.rum", version: "1" }, spans: values.map(span) }] }
}
const pages = (count, values) => send("/v1/traces", { resourceSpans: Array.from({ length: count }, () => page(values)) })
`

const API = "a".repeat(32)

// A healthy product: slow and failing health checks and a layout shift later corrected are normal.
const SEND_NORMAL = `${SEND}
await sendMetrics("portfolio-api", "${API}", [
  requests([
    { route: "/v1/contact-messages", status: 202, ms: 30, count: 40 },
    { route: "/health/ready", status: 503, ms: 3000, count: 90 },
  ]),
  gauge("portfolio.queue.ready_oldest", 299, { "messaging.destination.name": "contact.notify" }),
  gauge("portfolio.erasure.exhausted_pending", 0),
])
await pages(4, [[0.5, "poor"], [0.01, "good"]])
const now = nano()
await send("/v1/traces", { resourceSpans: [{ resource: resource("portfolio-api", "${API}"), scopeSpans: [{ scope: { name: "synthetic" }, spans: [{ traceId: "${"1".repeat(32)}", spanId: "${"2".repeat(16)}", name: "synthetic.request", kind: 2, startTimeUnixNano: now, endTimeUnixNano: now }] }] }] })
await send("/v1/logs", { resourceLogs: [{ resource: resource("portfolio-api", "${API}"), scopeLogs: [{ scope: { name: "synthetic" }, logRecords: [{ timeUnixNano: now, observedTimeUnixNano: now, severityNumber: 9, severityText: "INFO", body: { stringValue: "synthetic.event" }, traceId: "${"1".repeat(32)}", spanId: "${"2".repeat(16)}" }] }] }] })
`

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

const DELETE_RULE = `
const url = "http://signoz-ui:8080"
const call = async (method, path, body, token) => {
  const response = await fetch(url + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const text = await response.text()
  return text ? JSON.parse(text).data : undefined
}
const email = "${CREDENTIALS.SIGNOZ_ADMIN_EMAIL}"
const { orgs } = await call("GET", "/api/v2/sessions/context?email=" + email + "&ref=" + url)
const { accessToken } = await call("POST", "/api/v2/sessions/email_password", { email, password: "${CREDENTIALS.SIGNOZ_ADMIN_PASSWORD}", orgId: orgs[0].id })
const { rules } = await call("GET", "/api/v3/rules?limit=200", undefined, accessToken)
await call("DELETE", "/api/v2/rules/" + rules.find(({ alert }) => alert === "http-5xx").id, undefined, accessToken)
console.log(rules.length)
`

describe("SigNoz telemetry stack (T18/T21)", { timeout: 3_600_000 }, () => {
  it("ingests, limits, alerts by e-mail and restarts over the same volumes", async (t) => {
    const stack = new ProductionStack({
      services: (name) => TELEMETRY_SERVICES.includes(name),
      environment: {
        "signoz-retention": {
          SIGNOZ_RETENTION_TRACES_DAYS: "7",
          SIGNOZ_RETENTION_METRICS_DAYS: "30",
          SIGNOZ_RETENTION_LOGS_DAYS: "14",
        },
      },
    })
    t.after(() => stack.remove())
    const start = () => {
      const startedAt = Date.now()
      const up = stack.compose(["up", "--detach", "--wait"], { allowFailure: true })
      assert.equal(up.status, 0, up.stderr)
      const elapsed = Date.now() - startedAt
      assert.ok(elapsed < UNIT_LIMIT_MS, `the start took ${elapsed} ms`)
      return elapsed
    }
    const verified = (changes: number) =>
      waitFor(
        () =>
          stack.logs("signoz-alert-rules").includes(`rules=4 changes=${changes}\n`) || undefined,
        90_000,
        `alert rules with ${changes} changes`
      )
    const rows = (table: string) => Number(stack.sql(`select count() from ${table}`))
    const ingested = (table: string, minimum: number) =>
      waitFor(() => rows(table) >= minimum || undefined, 60_000, `rows in ${table}`)
    const TABLES = [
      "signoz_traces.signoz_index_v3",
      "signoz_metrics.samples_v4",
      "signoz_logs.logs_v2",
    ]
    const ttls = () =>
      stack.sql(
        `select database, name, extract(engine_full, 'TTL (.*?) SETTINGS') from system.tables
         where startsWith(database, 'signoz_') and engine like '%MergeTree' order by 1, 2`
      )

    t.diagnostic(`first start: ${start()} ms`)
    await verified(5)
    stack.runScript("net-gateway-collector", SEND_NORMAL)
    for (const table of TABLES) await ingested(table, 1)
    assert.equal(rows("signoz_logs.logs_v2"), 1)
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

    // The rules look 2 minutes back and the notification waits 1 minute, so 5 minutes cover a full
    // evaluation of the normal data.
    await new Promise((resolve) => setTimeout(resolve, 5 * 60_000))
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

    // A rule removed in the UI comes back.
    assert.equal(stack.runScript("net-signoz", DELETE_RULE).trim(), "4")
    stack.compose(["restart", "signoz-alert-rules"])
    await verified(1)

    const counted = TABLES.map(rows)
    for (let restart = 1; restart <= RESTARTS; restart += 1) {
      stack.compose(["down", "--timeout", "15"])
      t.diagnostic(`restart ${restart}: ${start()} ms`)
      await verified(0)
      for (const [index, table] of TABLES.entries()) {
        assert.ok(rows(table) >= (counted[index] ?? 0), `restart ${restart} lost rows of ${table}`)
      }
      assert.equal(ttls(), initialTtls, `restart ${restart} changed a TTL`)
    }
  })
})
