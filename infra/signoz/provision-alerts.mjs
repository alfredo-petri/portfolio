// Keeps the versioned alert rules and the e-mail channel in SigNoz (Spec 004, 10.2, T18). It runs
// as a small service instead of a one-shot: it waits for SigNoz, repairs what was changed or
// removed in the UI, runs each query and watches the ingestion and the e-mail failures. When
// something is wrong the healthcheck fails and the host evaluator, which has its own delivery,
// reports the degraded stack. Credentials never enter logs or errors.
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"

import { ALERT_QUERIES, INGESTION_QUERIES } from "./alert-rules.mjs"

const HEALTH_FILE = "/tmp/provisioned"
const INTERVAL_MS = 5 * 60_000
const RETRY_MS = 10_000
const DELIVERY_ALERT_MS = 60 * 60_000
// SigNoz starts apart from the product, which may still be on its way.
const INGESTION_GRACE_MS = Number(process.env.INGESTION_GRACE_MS ?? 10 * 60_000)
const CHANNEL = "portfolio-email"
const OWNER = { managed_by: "portfolio" }
const FAILED_EMAILS =
  /^signoz_alertmanager_notifications_failed_total\{[^}]*integration="email"[^}]*\} (\S+)$/gm

const catalog = JSON.parse(readFileSync(process.env.CATALOG_FILE, "utf8"))
const url = process.env.SIGNOZ_URL

const settings = () => {
  for (const name of ["SIGNOZ_ADMIN_EMAIL", "SIGNOZ_ADMIN_PASSWORD", "ALERTS_RECIPIENT"]) {
    if (!process.env[name]) throw new Error(`${name} is required`)
  }
  return {
    email: process.env.SIGNOZ_ADMIN_EMAIL,
    password: process.env.SIGNOZ_ADMIN_PASSWORD,
    recipient: process.env.ALERTS_RECIPIENT,
    prefix: process.env.ALERTS_SUBJECT_PREFIX || "[portfolio]",
  }
}

const desiredChannel = ({ recipient, prefix }) => ({
  name: CHANNEL,
  displayName: CHANNEL,
  config: {
    kind: "email",
    spec: {
      to: recipient,
      sendResolved: true,
      headers: {
        Subject: `${prefix} [{{ if eq .Status "firing" }}{{ .CommonLabels.severity }}{{ else }}resolved{{ end }}] {{ .CommonLabels.alertname }}`,
      },
    },
  },
})

const desiredRule = ({ code, severity, summary, condition }) => {
  const { query, above, window } = ALERT_QUERIES[code]
  return {
    alert: code,
    alertType: "METRIC_BASED_ALERT",
    ruleType: "threshold_rule",
    schemaVersion: "v2alpha1",
    description: condition,
    labels: OWNER,
    annotations: { summary, description: condition },
    disabled: false,
    evaluation: { kind: "rolling", spec: { evalWindow: window, frequency: "1m0s" } },
    condition: {
      selectedQueryName: "A",
      compositeQuery: {
        queryType: "clickhouse_sql",
        panelType: "graph",
        queries: [{ type: "clickhouse_sql", spec: { name: "A", query, disabled: false } }],
      },
      thresholds: {
        kind: "basic",
        spec: [
          {
            name: severity,
            target: above,
            op: "above",
            matchType: "at_least_once",
            channels: [CHANNEL],
          },
        ],
      },
    },
    notificationSettings: {
      renotify: { enabled: true, interval: "24h0m0s", alertStates: ["firing"] },
    },
  }
}

// True when the stored object still has every desired value; SigNoz adds fields of its own.
const matches = (stored, desired) => {
  if (Array.isArray(desired)) {
    return (
      Array.isArray(stored) &&
      stored.length === desired.length &&
      desired.every((item, index) => matches(stored[index], item))
    )
  }
  if (desired !== null && typeof desired === "object") {
    return Object.entries(desired).every(([key, value]) => matches(stored?.[key], value))
  }
  return stored === desired
}

const createClient = (token) => async (method, path, body) => {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  }).catch(() => {
    throw new Error("SigNoz is not reachable")
  })
  const text = await response.text()
  try {
    if (response.ok) return text ? JSON.parse(text).data : undefined
  } catch {
    // An unknown route answers 200 with the page of the UI.
  }
  throw new Error(`${method} ${path.split("?")[0]} failed (status ${response.status})`)
}

const runQuery = async (request, query) => {
  const end = Date.now()
  const spec = { name: "A", query, disabled: false }
  const result = await request("POST", "/api/v5/query_range", {
    schemaVersion: "v1",
    start: end - 5 * 60_000,
    end,
    requestType: "scalar",
    compositeQuery: { queries: [{ type: "clickhouse_sql", spec }] },
  })
  return result.data.results[0]?.data?.[0]?.[1]
}

// A query that SigNoz cannot run never fires, and nothing else would tell.
const verifyQuery = async (request, code) => {
  if (!Number.isFinite(await runQuery(request, ALERT_QUERIES[code].query))) {
    throw new Error(`rule ${code} returned no value`)
  }
}

const startedAt = Date.now()
const verifyIngestion = async (request) => {
  if (Date.now() - startedAt < INGESTION_GRACE_MS) return
  for (const [service, query] of Object.entries(INGESTION_QUERIES)) {
    if (!((await runQuery(request, query)) > 0)) {
      throw new Error(`no recent metric of ${service}: its telemetry does not arrive`)
    }
  }
}

let delivery = { failures: 0, failedAt: -Infinity }
const verifyDelivery = async () => {
  const response = await fetch(process.env.SIGNOZ_METRICS_URL, {
    signal: AbortSignal.timeout(20_000),
  }).catch(() => undefined)
  if (!response?.ok) throw new Error("SigNoz metrics are not reachable")
  const failures = [...(await response.text()).matchAll(FAILED_EMAILS)].reduce(
    (total, [, value]) => total + Number(value),
    0
  )
  const failedAt = failures > delivery.failures ? Date.now() : delivery.failedAt
  delivery = { failures, failedAt }
  if (Date.now() - failedAt < DELIVERY_ALERT_MS) throw new Error("SigNoz failed to send an e-mail")
}

const reconcile = async () => {
  const config = settings()
  const anonymous = createClient()
  const email = encodeURIComponent(config.email)
  const context = await anonymous("GET", `/api/v2/sessions/context?email=${email}&ref=${url}`)
  const session = await anonymous("POST", "/api/v2/sessions/email_password", {
    email: config.email,
    password: config.password,
    orgId: context.orgs[0].id,
  })
  const request = createClient(session.accessToken)
  let changes = 0
  try {
    const channel = desiredChannel(config)
    const { channels } = await request("GET", "/api/v2/notification_channels?limit=200")
    const existing = channels.find(({ name }) => name === CHANNEL)
    if (!existing) {
      await request("POST", "/api/v2/notification_channels", channel)
      changes += 1
    } else {
      const path = `/api/v2/notification_channels/${existing.id}`
      if (!matches(await request("GET", path), channel)) {
        await request("PUT", path, channel)
        changes += 1
      }
    }

    const rules = catalog.filter(({ evaluator }) => evaluator === "signoz").map(desiredRule)
    const names = new Set(rules.map(({ alert }) => alert))
    const listed = await request("GET", "/api/v3/rules?limit=200")
    const stored = await Promise.all(
      listed.rules.map(({ id }) => request("GET", `/api/v2/rules/${id}`))
    )
    for (const rule of rules) {
      const [current, ...duplicates] = stored.filter(({ alert }) => alert === rule.alert)
      if (!current || !matches(current, rule)) {
        await (current
          ? request("PUT", `/api/v2/rules/${current.id}`, rule)
          : request("POST", "/api/v2/rules", rule))
        changes += 1
      }
      for (const { id } of duplicates) await request("DELETE", `/api/v2/rules/${id}`)
      changes += duplicates.length
    }
    for (const { id, alert, labels } of stored) {
      if (labels?.managed_by === OWNER.managed_by && !names.has(alert)) {
        await request("DELETE", `/api/v2/rules/${id}`)
        changes += 1
      }
    }
    for (const { alert } of rules) await verifyQuery(request, alert)
    await verifyIngestion(request)
    await verifyDelivery()
    return { rules: rules.length, changes }
  } finally {
    await request("DELETE", "/api/v2/sessions").catch(() => undefined)
  }
}

for (;;) {
  try {
    const { rules, changes } = await reconcile()
    writeFileSync(HEALTH_FILE, "")
    process.stdout.write(`alert rules verified: rules=${rules} changes=${changes}\n`)
    await sleep(INTERVAL_MS)
  } catch (error) {
    rmSync(HEALTH_FILE, { force: true })
    process.stderr.write(`alert rules: ${error.message}\n`)
    await sleep(RETRY_MS)
  }
}
