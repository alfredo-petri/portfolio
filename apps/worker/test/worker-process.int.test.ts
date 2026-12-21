import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { useTestWorker } from "./use-test-worker.ts"

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url))

const freePort = async (): Promise<number> => {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  server.close()
  await once(server, "close")
  return port
}

const waitFor = async <T>(probe: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe().catch(() => undefined)
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error("Condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

describe("worker process (CA18)", () => {
  const harness = useTestWorker()
  let child: ChildProcess
  let baseUrl: string

  beforeAll(async () => {
    const port = await freePort()
    baseUrl = `http://127.0.0.1:${port}`
    child = spawn(process.execPath, [MAIN], {
      env: {
        PATH: process.env.PATH ?? "",
        NODE_DISABLE_COMPILE_CACHE: "1",
        DATABASE_URL: harness.database.url,
        WORKER_HEALTH_PORT: String(port),
        SERVICE_VERSION: "0.0.0-process",
      },
      stdio: ["ignore", "ignore", "pipe"],
    })
  })

  afterAll(async () => {
    if (child.exitCode === null) {
      child.kill("SIGKILL")
      await once(child, "exit")
    }
  })

  it("reports liveness and readiness, processes notify jobs and stops on SIGTERM", async () => {
    const live = await waitFor(async () => {
      const response = await fetch(`${baseUrl}/health/live`)
      return response.ok ? response : undefined
    })
    expect(await live.json()).toEqual({ status: "ok", version: "0.0.0-process" })

    const ready = await waitFor(async () => {
      const response = await fetch(`${baseUrl}/health/ready`)
      return response.status === 200 ? response : undefined
    })
    expect(ready.headers.get("cache-control")).toBe("no-store")
    expect(await ready.json()).toEqual({ status: "ok", version: "0.0.0-process" })

    const messageId = await harness.submitMessage()
    await waitFor(async () => {
      const rows = await harness.database.pool.query(
        "select 1 from app.contact_notification where message_id = $1",
        [messageId]
      )
      return rows.rows.length === 1 ? true : undefined
    })

    child.kill("SIGTERM")
    const [code] = await once(child, "exit")
    expect(code).toBe(0)
  })
})
