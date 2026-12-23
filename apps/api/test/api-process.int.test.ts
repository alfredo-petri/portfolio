import { beforeAll, describe, expect, it } from "vitest"

import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import {
  ORGANIZATION_ID,
  SERVICE_VERSION,
  call,
  holdContactWrites,
  setupApiProcesses,
  submitMessage,
} from "./api-process.ts"

describe("API process entrypoint (P2)", () => {
  const database = setupTestDatabase()
  const processes = setupApiProcesses(database)

  beforeAll(async () => {
    await database.createOrganization(ORGANIZATION_ID)
  })

  const storedMessages = async (name: string): Promise<number> => {
    const { rows } = await database.pool.query<{ total: number }>(
      `select count(*)::int as total from app.contact_message
        where name = $1 and organization_id = $2`,
      [name, ORGANIZATION_ID]
    )
    return rows[0]!.total
  }

  it("serves liveness and readiness, stores a contact message and exits cleanly on SIGTERM", async () => {
    const api = await processes.startOnTcp()
    const healthy = { status: 200, body: { status: "ok", version: SERVICE_VERSION } }
    expect(await call(api.address, "/health/live")).toEqual(healthy)
    expect(await call(api.address, "/health/ready")).toEqual(healthy)

    expect((await submitMessage(api.address, "Process Test Person")).status).toBe(202)
    expect(await storedMessages("Process Test Person")).toBe(1)

    api.signal("SIGTERM")
    expect(await api.exited).toEqual({ code: 0, signal: null })
    expect(api.stderr()).toBe("")
  })

  it("finishes the request in flight once when signals repeat during the drain (T27)", async () => {
    const api = await processes.startOnTcp()
    const writes = await holdContactWrites(database)
    const pending = submitMessage(api.address, "Draining Person")
    try {
      await writes.waitForBlockedRequest()
      for (const signal of ["SIGTERM", "SIGTERM", "SIGINT", "SIGINT"] as const) {
        api.signal(signal)
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      expect(api.running()).toBe(true)
      await expect(call(api.address, "/health/live")).rejects.toThrow("ECONNREFUSED")
    } finally {
      await writes.release()
    }

    expect((await pending).status).toBe(202)
    expect(await api.exited).toEqual({ code: 0, signal: null })
    expect(await storedMessages("Draining Person")).toBe(1)
    expect(api.stderr()).toBe("")
  })

  it("leaves at SHUTDOWN_TIMEOUT_MS when a request holds a database client", async () => {
    const api = await processes.startOnTcp({ SHUTDOWN_TIMEOUT_MS: "3000" })
    const writes = await holdContactWrites(database)
    const pending = submitMessage(api.address, "Stuck Process Person").catch(() => undefined)
    try {
      await writes.waitForBlockedRequest()
      const signaledAt = performance.now()
      api.signal("SIGTERM")
      expect(await api.exited).toEqual({ code: 0, signal: null })
      const elapsed = performance.now() - signaledAt
      expect(elapsed).toBeGreaterThan(2_900)
      expect(elapsed).toBeLessThan(4_000)
      await pending
    } finally {
      await writes.release()
    }
  })
})
