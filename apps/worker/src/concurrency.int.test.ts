import { afterEach, describe, expect, it } from "vitest"

import type { ContactNotifier } from "@portfolio/contact"
import { QUEUES } from "@portfolio/db"

import { setupTestWorker, type TestWorker } from "../test/test-worker.ts"
import { startWorkers } from "./worker.ts"

const waitFor = async (probe: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + 15_000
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

  it("runs that many jobs at once across queues, then each effect once", async () => {
    harness.context.notifier = notifier
    const messages = [await harness.submitMessage(), await harness.submitMessage()]
    messages.push(await harness.submitMessage())
    await startWorkers(harness.context)
    await waitFor(async () => gate.running === concurrency)

    const { operationId } = await harness.requestErasure(messages[0]!)
    await waitFor(async () => (await jobStates(harness, QUEUES.contactErase))[0] === "active")
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(gate.running).toBe(concurrency)
    expect(await operationStatus(harness, operationId)).toBe("pending")

    gate.open()
    await waitFor(async () => {
      const states = [
        ...(await jobStates(harness, QUEUES.contactNotify)),
        ...(await jobStates(harness, QUEUES.contactErase)),
      ]
      return states.every((state) => state === "completed")
    })
    expect(gate.peak).toBe(concurrency)
    expect(await operationStatus(harness, operationId)).toBe("succeeded")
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
