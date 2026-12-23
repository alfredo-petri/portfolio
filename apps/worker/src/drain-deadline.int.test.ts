import { afterEach, describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"

import { setupTestWorker, type TestWorker } from "../test/test-worker.ts"
import { createWorkerContext } from "./context.ts"
import { startWorkers } from "./worker.ts"

const waitFor = async (probe: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + 20_000
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error("Condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const erasureState = async (harness: TestWorker, operationId: string) => {
  const { rows } = await harness.database.pool.query(
    `select o.status, r.state as registered, m.erased_at is not null as erased,
        (select count(*)::int from app.domain_event e
          where e.operation_id = o.id and e.type = 'contact.message-erased') as events,
        (select array_agg(j.state::text) from pgboss.job j
          where j.name = 'contact.erase' and j.data->>'operationId' = o.id::text) as jobs
      from app.operation o
      join app.erasure_registry r on r.operation_id = o.id
      join app.contact_message m on m.id = o.resource_id
      where o.id = $1`,
    [operationId]
  )
  return rows[0]
}

const erasedOnce = { status: "succeeded", registered: "done", erased: true, events: 1 }
const untouched = { status: "pending", registered: "pending", erased: false, events: 0 }

// The drain alone takes 10 s.
const TIMEOUT_MS = 60_000

// Another process, started after the first one has left.
const withNextWorker = async (harness: TestWorker, work: () => Promise<void>) => {
  const next = await createWorkerContext(
    { ...harness.context.config, background: true },
    { telemetry: { logLevel: "silent" } }
  )
  try {
    await startWorkers(next)
    await work()
  } finally {
    await next.close()
  }
}

describe("drain that ends with an erasure waiting for a slot (T27, T38)", () => {
  let finishNotification = () => {}
  afterEach(() => finishNotification())

  // The only slot belongs to a notification that does not end before the drain deadline.
  const leaveErasureWaiting = async (harness: TestWorker): Promise<string> => {
    const { promise: finished, resolve } = Promise.withResolvers<void>()
    finishNotification = resolve
    let notifying = false
    harness.context.notifier = {
      notify: () => {
        notifying = true
        return finished
      },
    }
    const messageId = await harness.submitMessage()
    await startWorkers(harness.context)
    await waitFor(async () => notifying)
    const { operationId } = await harness.requestErasure(messageId)
    await waitFor(async () => (await erasureState(harness, operationId)).jobs[0] === "active")
    return operationId
  }

  describe("when the queue takes the job back", () => {
    const harness = setupTestWorker({}, { concurrency: 1 })

    it("changes nothing and runs once in the next worker", { timeout: TIMEOUT_MS }, async () => {
      const operationId = await leaveErasureWaiting(harness)

      expect(await harness.context.close()).toBe(true)
      expect(await erasureState(harness, operationId)).toEqual({ ...untouched, jobs: ["retry"] })

      await withNextWorker(harness, () =>
        waitFor(async () => (await erasureState(harness, operationId)).status !== "pending")
      )
      expect(await erasureState(harness, operationId)).toEqual({
        ...erasedOnce,
        jobs: ["completed"],
      })
    })
  })

  describe("when the queue fails to take the job back", () => {
    const harness = setupTestWorker({}, { concurrency: 1 })

    it(
      "does not lose the erasure that pg-boss completes without running",
      { timeout: TIMEOUT_MS },
      async () => {
        const operationId = await leaveErasureWaiting(harness)
        // Only the first attempt to give the job back fails: a sequence is not rolled back.
        await harness.database.pool.query(`
        create sequence public.returned_jobs;
        create function public.fail_first_return() returns trigger language plpgsql as $$
        begin
          if nextval('public.returned_jobs') = 1 then raise exception 'transient failure'; end if;
          return new;
        end $$;
        create trigger fail_first_return before insert on pgboss.job
          for each row when (new.name = '${QUEUES.contactErase}' and new.state = 'retry')
          execute function public.fail_first_return();
      `)

        expect(await harness.context.close()).toBe(true)
        expect(await erasureState(harness, operationId)).toEqual({
          ...untouched,
          jobs: ["completed"],
        })

        await withNextWorker(harness, () =>
          waitFor(async () => (await erasureState(harness, operationId)).status !== "pending")
        )
        expect(await erasureState(harness, operationId)).toEqual({
          ...erasedOnce,
          jobs: ["completed", "completed"],
        })
      }
    )
  })
})
