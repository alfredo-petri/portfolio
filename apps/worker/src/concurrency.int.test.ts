import { afterEach, describe, expect, it, vi } from "vitest"

import type { ContactNotifier } from "@portfolio/contact"
import { QUEUES } from "@portfolio/db"

import { setupTestWorker, type TestWorker } from "../test/test-worker.ts"
import { startWorkers } from "./worker.ts"

const waitFor = async (probe: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + 20_000
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error("Condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

// Every notification waits here until the test opens the gate.
const createGate = () => {
  const { promise: opened, resolve: open } = Promise.withResolvers<void>()
  const gate = { running: 0, peak: 0, open }
  const notify: ContactNotifier["notify"] = async () => {
    gate.running++
    gate.peak = Math.max(gate.peak, gate.running)
    await opened
    gate.running--
  }
  return { gate, notifier: { notify } }
}

const jobStates = async (harness: TestWorker, queue: string): Promise<string[]> => {
  const { rows } = await harness.database.pool.query<{ state: string }>(
    "select state::text from pgboss.job where name = $1",
    [queue]
  )
  return rows.map((row) => row.state)
}

const operationStatus = async (harness: TestWorker, id: string): Promise<string> => {
  const { rows } = await harness.database.pool.query<{ status: string }>(
    "select status from app.operation where id = $1",
    [id]
  )
  return rows[0]!.status
}

describe.each([1, 2])("WORKER_CONCURRENCY=%i shared by every queue (T38)", (concurrency) => {
  const harness = setupTestWorker({}, { concurrency })
  const { gate, notifier } = createGate()

  afterEach(() => gate.open())

  const submissionRecords = async (messageId: string): Promise<number> => {
    const { rows } = await harness.database.pool.query<{ total: number }>(
      `select count(*)::int as total from app.operation
        where action = 'contact-message.submit' and resource_id = $1`,
      [messageId]
    )
    return rows[0]!.total
  }

  it("runs that many jobs at once across queues, then each effect once", async () => {
    harness.context.notifier = notifier
    const messages = [await harness.submitMessage(), await harness.submitMessage()]
    messages.push(await harness.submitMessage())
    await startWorkers(harness.context)
    await waitFor(async () => gate.running === concurrency)

    const { operationId } = await harness.requestErasure(messages[0]!)
    await harness.database.pool.query(
      `update app.operation set created_at = now() - interval '2 days'
        where action = 'contact-message.submit' and resource_id = $1`,
      [messages[1]]
    )
    await harness.context.boss.send(QUEUES.operationsPurge, {})
    for (const queue of [QUEUES.contactErase, QUEUES.operationsPurge]) {
      await waitFor(async () => (await jobStates(harness, queue))[0] === "active")
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(gate.running).toBe(concurrency)
    expect(await operationStatus(harness, operationId)).toBe("pending")
    expect(await submissionRecords(messages[1]!)).toBe(1)

    gate.open()
    await waitFor(async () => {
      const states = [
        ...(await jobStates(harness, QUEUES.contactNotify)),
        ...(await jobStates(harness, QUEUES.contactErase)),
        ...(await jobStates(harness, QUEUES.operationsPurge)),
      ]
      return states.every((state) => state === "completed")
    })
    expect(gate.peak).toBe(concurrency)
    expect(await operationStatus(harness, operationId)).toBe("succeeded")
    expect(await submissionRecords(messages[1]!)).toBe(0)
    const { rows } = await harness.database.pool.query(
      `select message_id, count(*)::int as total from app.contact_notification
        where message_id = any($1) group by message_id`,
      [messages.slice(1)]
    )
    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.total === 1)).toBe(true)
  })
})

describe("drain with a claimed job waiting for a slot (T27)", () => {
  const harness = setupTestWorker({}, { concurrency: 1 })
  const { gate, notifier } = createGate()

  afterEach(() => gate.open())

  it("finishes it before the worker closes", async () => {
    harness.context.notifier = notifier
    const messageId = await harness.submitMessage()
    await startWorkers(harness.context)
    await waitFor(async () => gate.running === 1)
    const { operationId } = await harness.requestErasure(messageId)
    await waitFor(async () => (await jobStates(harness, QUEUES.contactErase))[0] === "active")

    const closed = harness.context.close()
    gate.open()
    expect(await closed).toBe(true)
    expect(await operationStatus(harness, operationId)).toBe("succeeded")
    expect(await jobStates(harness, QUEUES.contactErase)).toEqual(["completed"])
  })
})

describe("job that expires while it waits for a slot (T38)", () => {
  const harness = setupTestWorker({}, { concurrency: 1 })
  const { gate, notifier } = createGate()

  afterEach(() => gate.open())

  it("goes back to the queue without running and is executed once on the next attempt", async () => {
    harness.context.notifier = notifier
    await harness.database.pool.query(
      "update pgboss.queue set expire_seconds = 1 where name = $1",
      [QUEUES.contactErase]
    )
    const recordJob = vi.spyOn(harness.context.telemetry, "recordJob")
    const erasures = () => recordJob.mock.calls.filter(([job]) => job.queue === QUEUES.contactErase)

    const messageId = await harness.submitMessage()
    await startWorkers(harness.context)
    await waitFor(async () => gate.running === 1)
    const { operationId } = await harness.requestErasure(messageId)
    await waitFor(async () => (await jobStates(harness, QUEUES.contactErase))[0] === "active")
    await waitFor(async () => (await jobStates(harness, QUEUES.contactErase))[0] === "retry")
    expect(erasures()).toEqual([])
    expect(await operationStatus(harness, operationId)).toBe("pending")

    // The second attempt must not expire on a slow machine.
    await harness.database.pool.query("update pgboss.job set expire_seconds = 60 where name = $1", [
      QUEUES.contactErase,
    ])
    gate.open()
    await waitFor(async () => (await jobStates(harness, QUEUES.contactErase))[0] === "completed")
    expect(await operationStatus(harness, operationId)).toBe("succeeded")
    expect(erasures()).toEqual([[expect.objectContaining({ outcome: "erased" })]])
  })
})
