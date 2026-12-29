// The telemetry services of the production Compose file with pinned images, their normal data and what
// the tests ask from them. The first test covers the data and the alerts; the second one, the rules,
// the restart and the silence of each service.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { TestContext } from "node:test"

import { TELEMETRY_SERVICES } from "../../../systemd/validate.mts"
import { scenarioSender, SEND } from "./alert-scenarios.mts"
import { ROOT } from "./compose.mts"
import { waitFor } from "./fixture.mts"
import { ProductionStack } from "./production-stack.mts"

// TimeoutStartSec of the unit that starts these services.
const UNIT_LIMIT_MS =
  Number(
    /^TimeoutStartSec=(\d+)$/m.exec(
      readFileSync(join(ROOT, "infra/systemd/portfolio-telemetry.service"), "utf8")
    )?.[1]
  ) * 1000

export const API = "a".repeat(32)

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

export const TABLES = [
  "signoz_traces.signoz_index_v3",
  "signoz_metrics.samples_v4",
  "signoz_logs.logs_v2",
]

export const telemetryStack = (t: TestContext) => {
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
  const restarted = () => (verifications = 0)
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
  const ttls = () =>
    stack.sql(
      `select database, name, extract(engine_full, 'TTL (.*?) SETTINGS') from system.tables
         where startsWith(database, 'signoz_') and engine like '%MergeTree' order by 1, 2`
    )
  // The first start, until the normal data is stored.
  const firstStart = async (): Promise<void> => {
    t.diagnostic(`first start: ${start()} ms`)
    await verified(5)
    stack.runScript("net-gateway-collector", SEND_NORMAL)
    for (const table of TABLES) await ingested(table, 1)
    assert.equal(rows("signoz_logs.logs_v2"), 1)
  }
  // Every branch of the alert queries, in windows of the past.
  const sendScenarios = async (): Promise<number> => {
    const now = Date.now()
    stack.runScript("net-gateway-collector", scenarioSender(now))
    // The spans of the normal data and of the scenarios.
    await ingested("signoz_traces.signoz_index_v3", 9 + 72)
    await waitFor(
      () =>
        Number(
          stack.sql(
            "select count() from signoz_metrics.samples_v4 where metric_name = 'portfolio.test.sentinel'"
          )
        ) || undefined,
      60_000,
      "the last scenario"
    )
    return now
  }
  return { stack, start, restarted, verified, rows, ttls, firstStart, sendScenarios }
}
