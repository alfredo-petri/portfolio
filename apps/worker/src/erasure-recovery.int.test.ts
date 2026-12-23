import { afterEach, describe, expect, it, vi } from "vitest"

import { requeueLostErasures } from "@portfolio/contact"
import { QUEUES, createContactErasureRecoveryUnitOfWork } from "@portfolio/db"

import { setupTestWorker, type TestWorker } from "../test/test-worker.ts"
import { ERASURE_RECOVERY_INTERVAL_MS, startErasureRecovery } from "./erasure-recovery.ts"
import { createEraseHandler, type EraseJobData } from "./handlers/erase-contact-message.ts"

const requestErasure = async (harness: TestWorker): Promise<string> => {
  const { operationId } = await harness.requestErasure(await harness.submitMessage())
  return operationId
}

// What pg-boss leaves behind when it completes a job that never ran.
const completeWithoutRunning = (harness: TestWorker, operationId: string) =>
  harness.database.pool.query(
    "update pgboss.job set state = 'completed', completed_on = now() where id = $1",
    [operationId]
  )

const jobStates = async (harness: TestWorker, operationId: string): Promise<string[]> => {
  const { rows } = await harness.database.pool.query<{ state: string }>(
    `select state::text from pgboss.job
      where name = $1 and data->>'operationId' = $2 order by created_on`,
    [QUEUES.contactErase, operationId]
  )
  return rows.map((row) => row.state)
}

describe("requeueLostErasures (Spec 004, 8.1)", () => {
  const harness = setupTestWorker()
  const requeue = () =>
    requeueLostErasures({
      unitOfWork: createContactErasureRecoveryUnitOfWork(harness.context.db, harness.context.boss),
    })()

  it("queues a single job when two workers find the same erasure, and it erases once", async () => {
    const operationId = await requestErasure(harness)
    await completeWithoutRunning(harness, operationId)

    // Reads go on and inserts wait, so the first worker stops with the operation locked.
    const holder = await harness.database.pool.connect()
    let first!: Promise<number>
    try {
      await holder.query("begin")
      await holder.query("lock table pgboss.job in exclusive mode")
      first = requeue()
      await harness.database.waitForBlocked(1)
      expect(await requeue()).toBe(0)
      await holder.query("commit")
    } finally {
      await holder.query("rollback")
      holder.release()
    }
    expect(await first).toBe(1)
    expect(await requeue()).toBe(0)
    expect(await jobStates(harness, operationId)).toEqual(["completed", "created"])

    const handler = createEraseHandler(harness.context)
    expect(await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)).toEqual({
      outcome: { outcome: "erased", operationId },
    })
    expect(await requeue()).toBe(0)
  })

  it("queues an erasure whose job was deleted", async () => {
    const operationId = await requestErasure(harness)
    await harness.database.pool.query("delete from pgboss.job where id = $1", [operationId])

    expect(await requeue()).toBe(1)
    expect(await jobStates(harness, operationId)).toEqual(["created"])
  })

  it.each(["created", "retry", "active"])(
    "leaves an erasure with a job %s alone",
    async (state) => {
      const operationId = await requestErasure(harness)
      await harness.database.pool.query(
        "update pgboss.job set state = $2::pgboss.job_state where id = $1",
        [operationId, state]
      )

      expect(await requeue()).toBe(0)
      expect(await jobStates(harness, operationId)).toEqual([state])
    }
  )

  it("does not give new attempts to an exhausted erasure while its dead letter exists", async () => {
    const operationId = await requestErasure(harness)
    await harness.database.pool.query(
      "update pgboss.job set state = 'active', retry_count = retry_limit where id = $1",
      [operationId]
    )
    await harness.context.boss.fail(QUEUES.contactErase, operationId, new Error("forced failure"))
    expect(await jobStates(harness, operationId)).toEqual(["failed"])
    expect(await requeue()).toBe(0)

    // pg-boss deletes the failed job before the dead letter.
    await harness.database.pool.query("delete from pgboss.job where id = $1", [operationId])
    expect(await requeue()).toBe(0)
    expect(await jobStates(harness, operationId)).toEqual([])
  })
})

describe("erasure recovery in the worker (Spec 004, 8.1)", () => {
  const logs: string[] = []
  const harness = setupTestWorker(
    { telemetry: { logLevel: "info", logDestination: { write: (line) => void logs.push(line) } } },
    { background: true }
  )
  const events = () => logs.map((line) => JSON.parse(line) as Record<string, unknown>)

  afterEach(() => vi.useRealTimers())

  it("reports a failed run and queues the erasure on the next one", async () => {
    const operationId = await requestErasure(harness)
    await completeWithoutRunning(harness, operationId)
    await harness.database.pool.query("alter table app.operation rename to unavailable")
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })

    const stop = startErasureRecovery(harness.context)!
    await expect
      .poll(events)
      .toContainEqual(
        expect.objectContaining({ event: "contact.erase-recovery-failed", error_code: "42P01" })
      )
    await harness.database.pool.query("alter table app.unavailable rename to operation")
    expect(await jobStates(harness, operationId)).toEqual(["completed"])

    vi.advanceTimersByTime(ERASURE_RECOVERY_INTERVAL_MS)
    await expect
      .poll(events)
      .toContainEqual(expect.objectContaining({ event: "contact.erase-requeued", requeued: 1 }))
    expect(await jobStates(harness, operationId)).toEqual(["completed", "created"])
    expect(logs.join("")).not.toContain(operationId)

    stop()
    await completeWithoutRunning(harness, operationId)
    vi.advanceTimersByTime(ERASURE_RECOVERY_INTERVAL_MS)
    expect(vi.getTimerCount()).toBe(0)
  })
})
