// Real SigNoz stack (Spec 004, 10.1, 10.2, T18): the repair of the alert rules, a restart over the same
// volumes and the absence of the metrics of each service. The alerts are in
// signoz.integration.test.mts.
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { SEND } from "../helpers/alert-scenarios.mts"
import type { ComposeService } from "../helpers/compose.mts"
import { waitFor } from "../helpers/fixture.mts"
import { CREDENTIALS } from "../helpers/production-stack.mts"
import { API, TABLES, telemetryStack } from "../helpers/signoz-stack.mts"

// Longer runs repeat the restart; the CI does it once.
const RESTARTS = Number(process.env.PORTFOLIO_SIGNOZ_RESTARTS ?? "1")
const CODES = ["http-5xx", "latency", "queue-error-delay", "rum-limits"]

// What each service sends without a single visit.
const SEND_IDLE: Record<string, string> = {
  "portfolio-worker": `gauge("portfolio.queue.ready_oldest", 0, { "messaging.destination.name": "contact.notify" })`,
  "portfolio-api": `requests([{ route: "/health/ready", status: 200, ms: 3, count: 6 }])`,
  "portfolio-rum-gateway": `requests([{ route: "/health/ready", status: 200, ms: 3, count: 6 }])`,
}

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

describe("SigNoz alert rules and restart (T18)", { timeout: 3_600_000 }, () => {
  it("repairs the rules, restarts over the same volumes and reports a silent service", async (t) => {
    const { stack, start, restarted, verified, rows, ttls, firstStart, sendScenarios } =
      telemetryStack(t)
    await firstStart()
    await sendScenarios()
    const initialTtls = ttls()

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
      restarted()
      t.diagnostic(`restart ${restart}: ${start()} ms`)
      await verified(0)
      for (const [index, table] of TABLES.entries()) {
        assert.ok(rows(table) >= (counted[index] ?? 0), `restart ${restart} lost rows of ${table}`)
      }
      assert.equal(ttls(), initialTtls, `restart ${restart} changed a TTL`)
    }

    // Without the metrics of a service its rules stay silent, so the container turns unhealthy and the
    // host evaluator reports the degraded stack.
    stack.sql("truncate table signoz_metrics.samples_v4")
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
    for (const [service, metric] of Object.entries(SEND_IDLE)) {
      await health("unhealthy")
      await waitFor(
        () =>
          stack.logs("signoz-alert-rules").includes(`no recent metric of ${service}:`) || undefined,
        60_000,
        `the missing metric of ${service}`
      )
      stack.runScript(
        "net-gateway-collector",
        `${SEND}\nawait sendMetrics("${service}", "${API}", [${metric}])`
      )
    }
    await health("healthy")
  })
})
