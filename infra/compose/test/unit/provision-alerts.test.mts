// The service that keeps the alert rules, as a process against a stand-in for SigNoz (Spec 004, 10.2).
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import { INGESTION_QUERIES } from "../../../signoz/alert-rules.mjs"
import { ROOT } from "../helpers/compose.mts"

const ANSWERS: Record<string, unknown> = {
  "/api/v2/sessions/context": { orgs: [{ id: "1" }] },
  "/api/v2/sessions/email_password": { accessToken: "synthetic" },
  "/api/v2/notification_channels": { channels: [] },
  "/api/v3/rules": { rules: [] },
}

// Every query has a value, except the ones about the services in `silent`.
const startSigNoz = async (t: TestContext, silent: string[]): Promise<string> => {
  const missing = Object.entries(INGESTION_QUERIES)
    .filter(([service]) => silent.includes(service))
    .map(([, query]) => query)
  const server = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += String(chunk)
    const path = (request.url ?? "").split("?")[0] ?? ""
    if (path === "/metrics") return response.end("")
    let data = ANSWERS[path]
    if (path === "/api/v5/query_range") {
      const { compositeQuery } = JSON.parse(body) as {
        compositeQuery: { queries: { spec: { query: string } }[] }
      }
      const value = missing.includes(compositeQuery.queries[0]?.spec.query ?? "") ? 0 : 1
      data = { data: { results: [{ data: [["", value]] }] } }
    }
    response.end(JSON.stringify({ data }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

// Output of the service, line by line, until it has `lines` of them. Each starts with its minute.
const run = async (t: TestContext, silent: string[], lines: number): Promise<string[]> => {
  const url = await startSigNoz(t, silent)
  const child = spawn(
    process.execPath,
    [
      ...["--import", join(ROOT, "infra/compose/test/helpers/virtual-clock.mjs")],
      join(ROOT, "infra/signoz/provision-alerts.mjs"),
    ],
    {
      env: {
        CATALOG_FILE: join(ROOT, "infra/alerting/catalog.json"),
        SIGNOZ_URL: url,
        SIGNOZ_METRICS_URL: `${url}/metrics`,
        SIGNOZ_ADMIN_EMAIL: "admin@example.test",
        SIGNOZ_ADMIN_PASSWORD: "synthetic",
        ALERTS_RECIPIENT: "owner@example.test",
      },
    }
  )
  const closed = once(child, "close")
  let output = ""
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => {
      output += chunk.toString()
      if (output.split("\n").length > lines) child.kill("SIGKILL")
    })
  }
  await closed
  return output.split("\n").slice(0, lines)
}

describe("alert rules service (T18)", { timeout: 60_000 }, () => {
  it("tolerates missing metrics only for the first 10 minutes", async (t) => {
    for (const service of Object.keys(INGESTION_QUERIES)) {
      assert.deepEqual(
        await run(t, [service], 3),
        [
          "0 alert rules verified: rules=4 changes=5",
          "5 alert rules verified: rules=4 changes=5",
          `10 alert rules: no recent metric of ${service}: its telemetry does not arrive`,
        ],
        service
      )
    }
  })

  it("stays healthy while every service sends its metrics", async (t) => {
    const minutes = (await run(t, [], 5)).map((line) => line.replace(/ .*verified.*/, ""))
    assert.deepEqual(minutes, ["0", "5", "10", "15", "20"])
  })
})
