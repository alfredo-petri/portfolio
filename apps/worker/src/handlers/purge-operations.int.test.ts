import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"

import { setupTestWorker } from "../../test/test-worker.ts"
import { startWorkers } from "../worker.ts"
import { createPurgeOperationsHandler } from "./purge-operations.ts"

describe("operations.purge (RF12, CA29)", () => {
  const harness = setupTestWorker()

  it("deletes submission records older than 24 hours and lets their key start over", async () => {
    const expiredKey = randomUUID()
    const recentKey = randomUUID()
    const expiredMessage = await harness.submitMessage("en", expiredKey)
    await harness.submitMessage("en", recentKey)
    await harness.database.pool.query(
      "update app.operation set created_at = now() - interval '25 hours' where idempotency_key = $1",
      [expiredKey]
    )
    await harness.context.boss.send(QUEUES.operationsPurge, {})

    const result = await harness.runNext(
      QUEUES.operationsPurge,
      createPurgeOperationsHandler(harness.context)
    )

    expect(result).toEqual({ outcome: 1 })
    const remaining = await harness.database.pool.query<{ idempotency_key: string }>(
      "select idempotency_key from app.operation where action = 'contact-message.submit' order by created_at"
    )
    expect(remaining.rows.map((row) => row.idempotency_key)).toEqual([recentKey])

    const resubmitted = await harness.submitMessage("en", expiredKey)
    expect(resubmitted).not.toBe(expiredMessage)
    const messages = await harness.database.pool.query("select id from app.contact_message")
    expect(messages.rows).toHaveLength(3)
  })

  describe("with a controlled clock", () => {
    const now = new Date("2026-12-21T12:00:00.000Z")
    const boundary = setupTestWorker({ clock: { now: () => now } })

    it("keeps a record created exactly 24 hours ago and deletes an older one", async () => {
      const atBoundary = randomUUID()
      const older = randomUUID()
      await boundary.submitMessage("en", atBoundary)
      await boundary.submitMessage("en", older)
      await boundary.database.pool.query(
        "update app.operation set created_at = $2 where idempotency_key = $1",
        [atBoundary, new Date("2026-12-20T12:00:00.000Z")]
      )
      await boundary.database.pool.query(
        "update app.operation set created_at = $2 where idempotency_key = $1",
        [older, new Date("2026-12-20T11:59:59.999Z")]
      )

      expect(await createPurgeOperationsHandler(boundary.context)()).toBe(1)

      const remaining = await boundary.database.pool.query<{ idempotency_key: string }>(
        "select idempotency_key from app.operation where action = 'contact-message.submit'"
      )
      expect(remaining.rows.map((row) => row.idempotency_key)).toEqual([atBoundary])
    })
  })

  describe("registration", () => {
    const registered = setupTestWorker()

    it("is consumed by the workers started for the process", async () => {
      await startWorkers(registered.context)
      const id = await registered.context.boss.send(QUEUES.operationsPurge, {})

      const deadline = Date.now() + 15_000
      let state: string | undefined
      while (Date.now() < deadline) {
        const [job] = await registered.context.boss.findJobs(QUEUES.operationsPurge, {
          where: { id: id! },
        })
        state = job?.state
        if (state === "completed") break
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      expect(state).toBe("completed")
    })
  })
})
