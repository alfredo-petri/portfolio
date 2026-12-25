import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { resolve } from "node:path"
import { describe, it } from "node:test"

import { productionCompose, productionSource } from "../helpers/compose.mts"
import { productionComposeErrors } from "../../validate.mts"

const must = <T,>(value: T | undefined | null, message = "missing item"): T => {
  if (value === undefined || value === null) throw new Error(message)
  return value
}

const SCRIPT = resolve(import.meta.dirname, "../../../signoz/apply-retention.mjs")

const runScript = (
  env: Record<string, string | undefined>
): Promise<{
  status: number | null
  stdout: string
  stderr: string
}> =>
  new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: { PATH: process.env.PATH, ...env },
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
    child.on("error", reject)
    child.on("close", (status) => resolveRun({ status, stdout, stderr }))
  })

describe("SigNoz retention applier (Spec 004, 10.1, DP-01/D-044, T21)", () => {
  it("refuses retention values outside 1-90 and missing credentials before any network call", async () => {
    for (const [name, value] of [
      ["SIGNOZ_RETENTION_TRACES_DAYS", "0"],
      ["SIGNOZ_RETENTION_TRACES_DAYS", "91"],
      ["SIGNOZ_RETENTION_METRICS_DAYS", "abc"],
      ["SIGNOZ_RETENTION_LOGS_DAYS", "-1"],
    ] as const) {
      const result = await runScript({
        SIGNOZ_CLICKHOUSE_URL: "http://127.0.0.1:9",
        SIGNOZ_CLICKHOUSE_USER: "user",
        SIGNOZ_CLICKHOUSE_PASSWORD: "password-secret-sentinel",
        [name]: value,
      })
      assert.equal(result.status, 1, `${name}=${value} must fail`)
      assert.match(result.stderr, new RegExp(`${name} must be an integer from 1 to 90`))
      assert.doesNotMatch(result.stderr, /password-secret-sentinel/)
    }
    const missing = await runScript({
      SIGNOZ_CLICKHOUSE_URL: "http://127.0.0.1:9",
      SIGNOZ_CLICKHOUSE_USER: "user",
    })
    assert.equal(missing.status, 1)
    assert.match(
      missing.stderr,
      /SIGNOZ_CLICKHOUSE_USER and SIGNOZ_CLICKHOUSE_PASSWORD are required/
    )
    const urlUnsafe = await runScript({
      SIGNOZ_CLICKHOUSE_URL: "http://127.0.0.1:9",
      SIGNOZ_CLICKHOUSE_USER: "user@invalid",
      SIGNOZ_CLICKHOUSE_PASSWORD: "synthetic-password-sentinel",
    })
    assert.equal(urlUnsafe.status, 1)
    assert.match(urlUnsafe.stderr, /must be URL-safe/)
    assert.doesNotMatch(urlUnsafe.stderr, /synthetic-password-sentinel/)
  })

  it("sends the configured retention TTLs to ClickHouse without leaking credentials", async () => {
    const statements: string[] = []
    let authorization = ""
    const server = createServer((request, response) => {
      authorization = String(request.headers.authorization ?? "")
      let body = ""
      request.on("data", (chunk: Buffer) => (body += chunk.toString()))
      request.on("end", () => {
        statements.push(body)
        response.writeHead(200)
        response.end("{}")
      })
    })
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
    const address = server.address()
    assert.ok(address && typeof address === "object")
    try {
      const result = await runScript({
        SIGNOZ_CLICKHOUSE_URL: `http://127.0.0.1:${address.port}`,
        SIGNOZ_CLICKHOUSE_USER: "fixture-user",
        SIGNOZ_CLICKHOUSE_PASSWORD: "fixture-password-sentinel",
        SIGNOZ_RETENTION_TRACES_DAYS: "3",
        SIGNOZ_RETENTION_METRICS_DAYS: "45",
        SIGNOZ_RETENTION_LOGS_DAYS: "9",
      })
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /retention applied: traces=3d metrics=45d logs=9d tables=30/)
      assert.equal(statements.length, 30)
      assert.equal(
        authorization,
        `Basic ${Buffer.from("fixture-user:fixture-password-sentinel").toString("base64")}`
      )
      assert.ok(
        statements.some(
          (sql) =>
            sql.includes("signoz_traces.signoz_index_v3") &&
            sql.includes("toIntervalSecond(259200)")
        )
      )
      assert.ok(
        statements.some(
          (sql) =>
            sql.includes("signoz_metrics.samples_v4") && sql.includes("toIntervalSecond(3888000)")
        )
      )
      assert.ok(
        statements.some(
          (sql) => sql.includes("signoz_logs.logs_v2") && sql.includes("toIntervalSecond(777600)")
        )
      )
      assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /fixture-password-sentinel/)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })
})

describe("production Compose SigNoz inventory validation (PR #29 item 6)", () => {
  const clone = <T,>(value: T): T => structuredClone(value)

  it("rejects missing collector/ClickHouse config, migration, retention consumer and auth", () => {
    const removeMount = (name: string, sourceSuffix: string): string[] => {
      const config = clone(productionCompose())
      const service = must(config.services[name])
      service.volumes = (service.volumes as Array<{ source?: string; target?: string }>).filter(
        (mount) => !String(mount.source ?? "").endsWith(sourceSuffix)
      )
      return productionComposeErrors(config)
    }
    assert.ok(
      removeMount("signoz-otel-collector", "collector.yaml").some((error) =>
        /collector\.yaml/.test(error)
      ),
      "removing collector config must fail"
    )
    assert.ok(
      removeMount("signoz-clickhouse", "config.xml").some((error) => /config\.xml/.test(error)),
      "removing ClickHouse config must fail"
    )

    const migrator = clone(productionCompose())
    must(migrator.services["signoz-schema-migrator"]).command = ["/bin/sh", "-c", "true"]
    assert.ok(
      productionComposeErrors(migrator).some((error) =>
        /signoz-schema-migrator.*migrate/.test(error)
      ),
      "removing schema migration commands must fail"
    )

    const retention = clone(productionCompose())
    must(retention.services["signoz-retention"]).command = ["node", "/tmp/other.js"]
    assert.ok(
      productionComposeErrors(retention).some((error) => /apply-retention/.test(error)),
      "removing the retention consumer must fail"
    )
    const retentionEnv = clone(productionCompose())
    assert.equal(
      (must(retentionEnv.services["signoz-retention"]).environment as Record<string, string>)[
        "SIGNOZ_RETENTION_TRACES_DAYS"
      ],
      undefined,
      "retention must come from /etc/portfolio/signoz.env instead of a hardcoded Compose override"
    )
    assert.match(
      productionSource(),
      /signoz-retention:[\s\S]*?command:\n {6}- \/app\/apply-retention\.mjs[\s\S]*?path: \/etc\/portfolio\/signoz\.env/
    )

    const noAuth = clone(productionCompose())
    delete (must(noAuth.services["signoz-ui"]).environment as Record<string, string>)[
      "SIGNOZ_SQLSTORE_POSTGRES_DSN"
    ]
    assert.ok(
      productionComposeErrors(noAuth).some((error) => /metadata PostgreSQL DSN/.test(error)),
      "signoz-ui without authenticated metadata DSN must fail"
    )

    const noHealth = clone(productionCompose())
    must(noHealth.services["signoz-clickhouse"]).healthcheck = { test: ["CMD", "true"] }
    assert.ok(
      productionComposeErrors(noHealth).some((error) => /signoz-clickhouse.*\/ping/.test(error)),
      "ClickHouse without ping healthcheck must fail"
    )
  })
})
