import { InMemorySpanExporter } from "@opentelemetry/sdk-trace"
import { describe, expect, it } from "vitest"

import { setupTestWorker } from "../test/test-worker.ts"

const capture = () => {
  const lines: string[] = []
  return { lines, destination: { write: (line: string) => void lines.push(line) } }
}

const parsedLogs = (lines: string[]): Record<string, unknown>[] =>
  lines.filter((line) => line.trim()).map((line) => JSON.parse(line) as Record<string, unknown>)

const waitForPoolError = async (lines: string[]): Promise<Record<string, unknown>> => {
  const deadline = Date.now() + 5_000
  for (;;) {
    const matching = parsedLogs(lines).filter((entry) => entry.event === "pgpool.error")
    if (matching.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      return parsedLogs(lines).filter((entry) => entry.event === "pgpool.error")[0]!
    }
    if (Date.now() > deadline) throw new Error("pgpool.error was not logged in time")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const sensitiveValues = (databaseUrl: string) => {
  const url = new URL(databaseUrl)
  return [
    databaseUrl,
    `postgres://`,
    decodeURIComponent(url.password),
    `${url.hostname}:${url.port}`,
    "terminating connection due to administrator command",
    "sensitive-sql-marker",
  ]
}

describe("worker pool errors on idle connections", () => {
  const logs = capture()
  const spanExporter = new InMemorySpanExporter()
  const harness = setupTestWorker({
    telemetry: {
      logLevel: "info",
      logDestination: logs.destination,
      spanExporter,
    },
  })

  it("logs one background error without secrets and serves the next query", async () => {
    const connection = await harness.context.pool.connect()
    const pid = await connection.query<{ pid: number }>("select pg_backend_pid() as pid")
    await connection.query("select 'sensitive-sql-marker'")
    connection.release()

    const terminated = await harness.database.adminPool.query<{ terminated: boolean }>(
      "select pg_terminate_backend($1) as terminated",
      [pid.rows[0]!.pid]
    )
    expect(terminated.rows).toEqual([{ terminated: true }])

    const entry = await waitForPoolError(logs.lines)
    expect(entry.msg).toBe("database pool error")
    expect(entry.trace_id).toMatch(/^[0-9a-f]{32}$/)
    expect(entry.span_id).toMatch(/^[0-9a-f]{16}$/)
    expect(entry.error_name).toBe("error")
    expect(entry.error_code).toBe("57P01")

    const allLines = logs.lines.join("\n")
    for (const sensitive of sensitiveValues(harness.database.workerUrl)) {
      expect(allLines).not.toContain(sensitive)
    }
    expect(parsedLogs(logs.lines).filter((item) => item.event === "pgpool.error")).toHaveLength(1)

    await harness.context.telemetry.forceFlush()
    const span = spanExporter.getFinishedSpans().find((item) => item.name === "pgpool.error")
    expect(span).toBeDefined()

    const next = await harness.context.pool.query<{ ok: number }>("select 1 as ok")
    expect(next.rows).toEqual([{ ok: 1 }])
  })
})

describe("worker pool errors on checked-out connections", () => {
  const logs = capture()
  const harness = setupTestWorker({
    telemetry: {
      logLevel: "info",
      logDestination: logs.destination,
    },
  })

  it("logs one background error and survives terminating an idle transaction", async () => {
    const connection = await harness.context.pool.connect()
    try {
      const pid = await connection.query<{ pid: number }>("select pg_backend_pid() as pid")
      await connection.query("begin")

      await harness.database.adminPool.query("select pg_terminate_backend($1)", [pid.rows[0]!.pid])

      const entry = await waitForPoolError(logs.lines)
      expect(entry.msg).toBe("database pool error")
      expect(entry.error_code).toBe("57P01")
      expect(parsedLogs(logs.lines).filter((item) => item.event === "pgpool.error")).toHaveLength(1)
    } finally {
      connection.release(true)
    }

    const next = await harness.context.pool.query<{ ok: number }>("select 1 as ok")
    expect(next.rows).toEqual([{ ok: 1 }])
  })
})

describe("worker telemetry environment", () => {
  const logs = capture()
  const harness = setupTestWorker(
    { telemetry: { logLevel: "info", logDestination: logs.destination } },
    { runtimeEnv: "isolated", deploymentEnvironment: "production" }
  )

  it("labels an isolated run of the production digest as isolated", () => {
    harness.context.telemetry.logger.info("ready")
    expect(parsedLogs(logs.lines).at(-1)?.["deployment.environment"]).toBe("isolated")
  })
})
