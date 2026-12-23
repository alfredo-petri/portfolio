import { describe, expect, it } from "vitest"

import { closePool, QUEUES } from "@portfolio/db"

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
      await harness.database.pool.query("select pgboss.delete_queue($1)", [QUEUES.operationsPurge])

      const ready = await harness.app.inject({ method: "GET", url: "/health/ready" })

      expect(ready.statusCode).toBe(503)
      expect(ready.json()).toEqual({ status: "unavailable", version: VERSION })
    })
  })

  describe("with the database unavailable", () => {
    const harness = setupTestApp()

    it("stays live without touching the database but is not ready", async () => {
      await closePool(harness.context.pool)

      const live = await harness.app.inject({ method: "GET", url: "/health/live" })
      const ready = await harness.app.inject({ method: "GET", url: "/health/ready" })

      expect(live.statusCode).toBe(200)
      expect(ready.statusCode).toBe(503)
      expect(ready.json()).toEqual({ status: "unavailable", version: VERSION })
    })
  })

  describe("when a readiness query stops answering and later recovers", () => {
    const harness = setupTestApp()

    it("returns 503 while blocked and 200 again after the database responds", async () => {
      const locker = await harness.database.pool.connect()
      await locker.query("begin")
      await locker.query("lock table drizzle.__drizzle_migrations in access exclusive mode")
      try {
        const unavailable = await harness.app.inject({ method: "GET", url: "/health/ready" })
        expect(unavailable.statusCode).toBe(503)
        expect(unavailable.json()).toEqual({ status: "unavailable", version: VERSION })
      } finally {
        await locker.query("rollback")
        locker.release()
      }

      const recovered = await harness.app.inject({ method: "GET", url: "/health/ready" })
      expect(recovered.statusCode).toBe(200)
      expect(recovered.json()).toEqual({ status: "ok", version: VERSION })
    })
  })
})
