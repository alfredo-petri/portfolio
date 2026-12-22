import { once } from "node:events"
import { createServer, type Server } from "node:http"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createHealthServer } from "./health.ts"
import { setupTestWorker } from "../test/test-worker.ts"

describe("worker health checks (CA18)", () => {
  const harness = setupTestWorker()
  let server: Server
  let baseUrl = ""
  let running = true

  beforeAll(async () => {
    server = createHealthServer(harness.context, () => running)
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    const port = typeof address === "object" && address ? address.port : 0
    baseUrl = `http://127.0.0.1:${port}`
  })

  afterAll(async () => {
    server.close()
    await once(server, "close")
  })

  it("reports liveness, readiness, unavailable while not running and recovers after a blocked probe", async () => {
    const live = await fetch(`${baseUrl}/health/live`)
    expect(live.status).toBe(200)
    expect(live.headers.get("cache-control")).toBe("no-store")
    expect(await live.json()).toEqual({ status: "ok", version: "0.0.0-test" })

    const ready = await fetch(`${baseUrl}/health/ready`)
    expect(ready.status).toBe(200)
    expect(ready.headers.get("cache-control")).toBe("no-store")
    expect(await ready.json()).toEqual({ status: "ok", version: "0.0.0-test" })

    running = false
    const stopped = await fetch(`${baseUrl}/health/ready`)
    expect(stopped.status).toBe(503)
    expect(await stopped.json()).toEqual({ status: "unavailable", version: "0.0.0-test" })
    running = true

    const locker = await harness.database.pool.connect()
    await locker.query("begin")
    await locker.query("lock table drizzle.__drizzle_migrations in access exclusive mode")
    try {
      const unavailable = await fetch(`${baseUrl}/health/ready`)
      expect(unavailable.status).toBe(503)
      expect(await unavailable.json()).toEqual({ status: "unavailable", version: "0.0.0-test" })
    } finally {
      await locker.query("rollback")
      locker.release()
    }

    const recovered = await fetch(`${baseUrl}/health/ready`)
    expect(recovered.status).toBe(200)
    expect(await recovered.json()).toEqual({ status: "ok", version: "0.0.0-test" })
  })
})
