import { describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"

import { setupTestApp } from "../../test/test-app.ts"

const VERSION = "0.0.0-test"

describe("health checks (CA17)", () => {
  describe("with database, migrations and queues up to date", () => {
    const harness = setupTestApp()

    it("reports liveness and readiness with the version only", async () => {
      const live = await harness.app.inject({ method: "GET", url: "/health/live" })
      const ready = await harness.app.inject({ method: "GET", url: "/health/ready" })

      expect(live.statusCode).toBe(200)
      expect(live.json()).toEqual({ status: "ok", version: VERSION })
      expect(ready.statusCode).toBe(200)
      expect(ready.json()).toEqual({ status: "ok", version: VERSION })
    })
  })

  describe("with a pending migration", () => {
    const harness = setupTestApp()

    it("is not ready", async () => {
      await harness.database.pool.query(
        "delete from drizzle.__drizzle_migrations where id = (select max(id) from drizzle.__drizzle_migrations)"
      )

      const ready = await harness.app.inject({ method: "GET", url: "/health/ready" })

      expect(ready.statusCode).toBe(503)
      expect(ready.json()).toEqual({ status: "unavailable", version: VERSION })
    })
  })

  describe("with a missing queue", () => {
    const harness = setupTestApp()

    it("is not ready", async () => {
      await harness.context.boss.deleteQueue(QUEUES.operationsPurge)

      const ready = await harness.app.inject({ method: "GET", url: "/health/ready" })

      expect(ready.statusCode).toBe(503)
      expect(ready.json()).toEqual({ status: "unavailable", version: VERSION })
    })
  })

  describe("with the database unavailable", () => {
    const harness = setupTestApp()

    it("stays live without touching the database but is not ready", async () => {
      await harness.context.pool.end()

      const live = await harness.app.inject({ method: "GET", url: "/health/live" })
      const ready = await harness.app.inject({ method: "GET", url: "/health/ready" })

      expect(live.statusCode).toBe(200)
      expect(ready.statusCode).toBe(503)
      expect(ready.json()).toEqual({ status: "unavailable", version: VERSION })
    })
  })
})
