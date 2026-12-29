// The telemetry never stops the product (Spec 004, 10.1, T18; Spec 003, RNF5). The whole production
// Compose file starts from zero with a single `up`, with the release images and one telemetry fault
// at a time, and the host evaluator e-mails the degraded stack from the real container states.
import assert from "node:assert/strict"
import { describe } from "node:test"

import type { ComposeService } from "../helpers/compose.mts"
import { startsProduct, type StartCase } from "../helpers/product-start.mts"

// Every state in which Docker shows a container that never became healthy. One in a crash loop goes
// through several of them, and the evaluator reports the one of that instant.
const NEVER_HEALTHY =
  /detail: container signoz-clickhouse is (?:created|starting|unhealthy|restarting|exited)\b/

const service = (services: Record<string, ComposeService>, name: string): ComposeService => {
  const found = services[name]
  assert.ok(found, `missing service ${name}`)
  return found
}

const CASES: StartCase[] = [
  {
    name: "ClickHouse stopped",
    fault: {
      change: (services) => {
        // Alive for a while in each round, so that the loop shows itself as starting too.
        service(services, "signoz-clickhouse").entrypoint = ["sh", "-c", "sleep 2; exit 1"]
      },
      happened: (stack) => Number(stack.inspect("signoz-clickhouse", "{{.RestartCount}}")) > 0,
      detail: NEVER_HEALTHY,
    },
  },
  {
    name: "ClickHouse not answering",
    fault: {
      change: (services) => {
        service(services, "signoz-clickhouse").entrypoint = ["sleep", "infinity"]
      },
      // A probe that ran and failed.
      happened: (stack) =>
        Number(stack.inspect("signoz-clickhouse", "{{len .State.Health.Log}}")) > 0,
      detail: NEVER_HEALTHY,
    },
  },
  {
    name: "migrator failing",
    fault: {
      change: (services) => {
        service(services, "signoz-schema-migrator").command = ["-c", "exit 1"]
      },
      happened: (stack) => /^exited [^0]/.test(stack.state("signoz-schema-migrator")),
      detail: /detail: one-shot signoz-schema-migrator did not succeed/,
    },
  },
  {
    name: "invalid retention",
    fault: {
      change: (services) => {
        const retention = service(services, "signoz-retention")
        retention.environment = { ...retention.environment, SIGNOZ_RETENTION_LOGS_DAYS: "100" }
      },
      happened: (stack) => /^exited [^0]/.test(stack.state("signoz-retention")),
      detail: /detail: one-shot signoz-retention did not succeed/,
    },
  },
]

describe("product start with a broken telemetry (T18)", { timeout: 3_600_000 }, () => {
  startsProduct("starts the product and reports each telemetry fault", CASES)
})
