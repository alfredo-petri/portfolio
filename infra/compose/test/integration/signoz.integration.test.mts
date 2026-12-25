// Real SigNoz stack (Spec 004, 6.1, 10.1, 10.2, DP-01/D-044, T18/T21): the telemetry services of the
// production Compose file with pinned images. It covers ingestion, retention, limits, every branch of
// the alert queries, the alert e-mails of the four telemetry codes, the repair of the rules and a
// restart over the same volumes.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { TELEMETRY_SERVICES } from "../../../systemd/validate.mts"
import {
  SCENARIOS,
  scenarioFires,
  scenarioQuery,
  scenarioSender,
  SEND,
} from "../helpers/alert-scenarios.mts"
import { type ComposeService, ROOT } from "../helpers/compose.mts"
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

const SEND_QUEUE = `${SEND}
await sendMetrics("portfolio-worker", "${API}", [
  gauge("portfolio.queue.ready_oldest", 0, { "messaging.destination.name": "contact.notify" }),
])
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

const RULES = `
const url = "http://signoz-ui:8080"
const call = async (method, path, body, token) => {
  const response = await fetch(url + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const text = await response.text()
  if (!response.ok) throw new Error(method + " " + path + " returned " + response.status + " " + text)
  return text ? JSON.parse(text).data : undefined
}
const email = "${CREDENTIALS.SIGNOZ_ADMIN_EMAIL}"
const { orgs } = await call("GET", "/api/v2/sessions/context?email=" + email + "&ref=" + url)
const { accessToken } = await call("POST", "/api/v2/sessions/email_password", { email, password: "${CREDENTIALS.SIGNOZ_ADMIN_PASSWORD}", orgId: orgs[0].id })
const list = async () => {
  const { rules } = await call("GET", "/api/v3/rules?limit=200", undefined, accessToken)
  return Promise.all(rules.map(({ id }) => call("GET", "/api/v2/rules/" + id, undefined, accessToken)))
}
const FIELDS = ["alert", "alertType", "description", "ruleType", "condition", "labels", "annotations", "disabled", "evaluation", "schemaVersion", "notificationSettings"]
const put = (rule) => call("PUT", "/api/v2/rules/" + rule.id, Object.fromEntries(FIELDS.map((field) => [field, rule[field]])), accessToken)
`

// What decides whether a rule fires and where it sends.
const LIST_RULES = `${RULES}
const rules = await list()
console.log(JSON.stringify(rules.map(({ alert, disabled, evaluation, condition, notificationSettings }) => ({ alert, disabled, evaluation: evaluation.spec, query: condition.compositeQuery.queries[0].spec.query, thresholds: condition.thresholds, renotify: notificationSettings.renotify })).sort((a, b) => a.alert.localeCompare(b.alert))))
`

// The three ways in which someone may silence the rules in the UI, each applied to the four codes.
const SILENCES = {
  deleted: `for (const { id } of await list()) await call("DELETE", "/api/v2/rules/" + id, undefined, accessToken)`,
  disabled: `for (const rule of await list()) await put({ ...rule, disabled: true })`,
  changed: `
for (const rule of await list()) {
  const [threshold] = rule.condition.thresholds.spec
  if (rule.alert === "http-5xx") threshold.target = 100
  else if (rule.alert === "latency") rule.evaluation.spec.evalWindow = "1m0s"
  else if (rule.alert === "queue-error-delay") rule.condition.compositeQuery.queries[0].spec.query = "SELECT now() AS ts, toFloat64(0) AS value"
  else threshold.name = "info"
  await put(rule)
}`,
}

describe("SigNoz telemetry stack (T18/T21)", { timeout: 3_600_000 }, () => {
  it("ingests, limits, alerts by e-mail and restarts over the same volumes", async (t) => {
    const stack = new ProductionStack({
      services: (name) => TELEMETRY_SERVICES.includes(name),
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
    // Waits for the next verification of the rules and compares what it had to repair.
    let verifications = 0
    const verified = async (changes: number) => {
      const found = await waitFor(
        () => {
          const logs = stack.logs("signoz-alert-rules")
          const lines = [...logs.matchAll(/rules=4 changes=(\d+)\n/g)]
          return lines.length > verifications ? lines : undefined
        },
        90_000,
        `alert rules with ${changes} changes`
      )
      assert.equal(Number(found[verifications]?.[1]), changes)
      verifications = found.length
    }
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

    const normalSentAt = Date.now()
    const now = Date.now()
    const samples = rows("signoz_metrics.samples_v4")
    stack.runScript("net-gateway-collector", scenarioSender(now))
    await ingested("signoz_metrics.samples_v4", samples + 15)
    await ingested("signoz_traces.signoz_index_v3", 80)
    const sentinel = (): number =>
      Number(
        stack.sql(
          "select count() from signoz_metrics.samples_v4 where metric_name = 'portfolio.test.sentinel'"
        )
      )
    await waitFor(() => sentinel() > 0 || undefined, 60_000, "the last scenario")
    // The last scenarios may still be in a batch of the collector.
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    const wrong = SCENARIOS.filter(
      (scenario) =>
        scenarioFires(scenario.code, stack.sql(scenarioQuery(scenario, now))) !== scenario.fires
    )
    assert.deepEqual(
      wrong.map(({ code, name, fires }) => `${code}: ${name} must ${fires ? "" : "not "}fire`),
      []
    )

    // The rules run every minute, so this covers a full evaluation of the normal data.
    const remaining = normalSentAt + 150_000 - Date.now()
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

    const original = JSON.parse(stack.runScript("net-signoz", LIST_RULES)) as { alert: string }[]
    assert.deepEqual(
      original.map(({ alert }) => alert),
      CODES
    )
    for (const [name, script] of Object.entries(SILENCES)) {
      stack.runScript("net-signoz", `${RULES}${script}`)
      assert.notDeepEqual(JSON.parse(stack.runScript("net-signoz", LIST_RULES)), original, name)
      stack.compose(["restart", "signoz-alert-rules"])
      await verified(4)
      assert.deepEqual(JSON.parse(stack.runScript("net-signoz", LIST_RULES)), original, name)
    }

    const counted = TABLES.map(rows)
    for (let restart = 1; restart <= RESTARTS; restart += 1) {
      stack.compose(["down", "--timeout", "15"])
      verifications = 0
      t.diagnostic(`restart ${restart}: ${start()} ms`)
      await verified(0)
      for (const [index, table] of TABLES.entries()) {
        assert.ok(rows(table) >= (counted[index] ?? 0), `restart ${restart} lost rows of ${table}`)
      }
      assert.equal(ttls(), initialTtls, `restart ${restart} changed a TTL`)
    }

    // Without the queue metric of the worker every rule stays silent, so the service turns unhealthy
    // and the host evaluator reports the degraded stack.
    const latestQueueSample = Number(
      stack.sql(
        "select max(unix_milli) from signoz_metrics.samples_v4 where metric_name = 'portfolio.queue.ready_oldest'"
      )
    )
    const staleAfter = latestQueueSample + 5 * 60_000 + 5_000
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, staleAfter - Date.now())))
    stack.configure((services) => {
      const rules = services["signoz-alert-rules"]
      if (!rules) return
      rules.environment = { ...rules.environment, INGESTION_GRACE_MS: "0" }
      // The production healthcheck gives the container 3 minutes to start and as many retries.
      rules.healthcheck = {
        ...rules.healthcheck,
        start_period: "0s",
        interval: "5s",
        retries: 1,
      } as ComposeService["healthcheck"]
    })
    stack.compose(["up", "--detach", "--no-deps", "signoz-alert-rules"])
    const health = (expected: string) =>
      waitFor(
        () => stack.state("signoz-alert-rules") === `running 0 ${expected}` || undefined,
        120_000,
        `${expected} alert rules`
      )
    await health("unhealthy")
    assert.match(stack.logs("signoz-alert-rules"), /no recent queue metric/)
    stack.runScript("net-gateway-collector", SEND_QUEUE)
    await health("healthy")
  })
})
