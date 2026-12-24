import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics"
import pg from "pg"
import { afterEach, describe, expect, it, vi } from "vitest"

import { recoverStalledErasures } from "@portfolio/contact"
import {
  DATABASE_ROLE_NAMES,
  QUEUES,
  closePool,
  createContactErasureRecoveryUnitOfWork,
  createDatabase,
} from "@portfolio/db"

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

describe("recoverStalledErasures (Spec 004, 8.1)", () => {
  const harness = setupTestWorker()
  const recover = () =>
    recoverStalledErasures({
      unitOfWork: createContactErasureRecoveryUnitOfWork(harness.context.db, harness.context.boss),
    })()

  it("queues a single job when two workers find the same erasure, and it erases once", async () => {
    const operationId = await requestErasure(harness)
    await completeWithoutRunning(harness, operationId)

    // Reads go on and inserts wait, so the first worker stops with the operation locked.
    const holder = await harness.database.pool.connect()
    let first!: ReturnType<typeof recover>
    try {
      await holder.query("begin")
      await holder.query("lock table pgboss.job in exclusive mode")
      first = recover()
      await harness.database.waitForBlocked(1)
      expect(await recover()).toMatchObject({ requeued: 0, exhausted: 0 })
      await holder.query("commit")
    } finally {
      await holder.query("rollback")
      holder.release()
    }
    expect(await first).toMatchObject({ requeued: 1, exhausted: 0 })
    expect(await recover()).toMatchObject({ requeued: 0, exhausted: 0 })
    expect(await jobStates(harness, operationId)).toEqual(["completed", "created"])

    const handler = createEraseHandler(harness.context)
    expect(await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)).toEqual({
      outcome: { outcome: "erased", operationId },
    })
    expect(await recover()).toMatchObject({ requeued: 0, exhausted: 0 })
  })

  it("queues an erasure whose job was deleted", async () => {
    const operationId = await requestErasure(harness)
    await harness.database.pool.query("delete from pgboss.job where id = $1", [operationId])

    expect(await recover()).toMatchObject({ requeued: 1, exhausted: 0 })
    expect(await jobStates(harness, operationId)).toEqual(["created"])
  })

  it("does not requeue a pending operation whose registry is already closed (P3r)", async () => {
    const operationId = await requestErasure(harness)
    await harness.database.pool.query("delete from pgboss.job where id = $1", [operationId])
    await harness.database.pool.query(
      `update app.erasure_registry
          set state = 'denied', state_version = 2, reason = 'denied',
              sequence = nextval('app.erasure_registry_sequence')
        where operation_id = $1`,
      [operationId]
    )

    expect(await recover()).toMatchObject({ requeued: 0, exhausted: 0 })
    expect(await jobStates(harness, operationId)).toEqual([])
  })

  it.each(["created", "retry", "active"])(
    "leaves an erasure with a job %s alone",
    async (state) => {
      const operationId = await requestErasure(harness)
      await harness.database.pool.query(
        "update pgboss.job set state = $2::pgboss.job_state where id = $1",
        [operationId, state]
      )

      expect(await recover()).toMatchObject({ requeued: 0, exhausted: 0 })
      expect(await jobStates(harness, operationId)).toEqual([state])
    }
  )

  describe("exhausted attempts", () => {
    const exhaust = async (operationId: string) => {
      await harness.database.pool.query(
        "update pgboss.job set state = 'active', retry_count = retry_limit where id = $1",
        [operationId]
      )
      await harness.context.boss.fail(QUEUES.contactErase, operationId, new Error("forced failure"))
      expect(await jobStates(harness, operationId)).toEqual(["failed"])
    }

    const deleteFailedJob = (operationId: string) =>
      harness.database.pool.query("delete from pgboss.job where id = $1", [operationId])

    const deleteDeadLetter = (operationId: string) =>
      harness.database.pool.query(
        "delete from pgboss.job where name = $1 and data->>'operationId' = $2",
        [QUEUES.contactEraseDead, operationId]
      )

    const operation = async (operationId: string) => {
      const { rows } = await harness.database.pool.query(
        `select o.status, o.exhausted_at is not null as exhausted, r.state as registered,
            r.sequence::int
          from app.operation o join app.erasure_registry r on r.operation_id = o.id
          where o.id = $1`,
        [operationId]
      )
      return rows[0]
    }

    it.each([
      ["the failed job", deleteDeadLetter],
      ["the dead letter", deleteFailedJob],
    ])("marks the request when only %s is left, without ending it", async (_label, leaveOnly) => {
      const operationId = await requestErasure(harness)
      const before = await operation(operationId)
      await exhaust(operationId)
      await leaveOnly(operationId)

      expect(await recover()).toMatchObject({ requeued: 0, exhausted: 1 })

      expect(before).toMatchObject({ status: "pending", exhausted: false, registered: "pending" })
      expect(await operation(operationId)).toEqual({ ...before, exhausted: true })
      expect(await recover()).toMatchObject({ requeued: 0, exhausted: 0 })
    })

    it("never queues a marked request again, with its dead letter completed or gone", async () => {
      const operationId = await requestErasure(harness)
      await exhaust(operationId)
      expect(await recover()).toMatchObject({ requeued: 0, exhausted: 1 })

      await deleteFailedJob(operationId)
      await harness.database.pool.query(
        "update pgboss.job set state = 'completed' where name = $1 and data->>'operationId' = $2",
        [QUEUES.contactEraseDead, operationId]
      )
      expect(await recover()).toMatchObject({ requeued: 0, exhausted: 0 })

      await deleteDeadLetter(operationId)
      expect(await recover()).toMatchObject({ requeued: 0, exhausted: 0 })
      expect(await jobStates(harness, operationId)).toEqual([])
    })

    it("erases with a new confirmed request, the way to try again", async () => {
      const messageId = await harness.submitMessage()
      const first = await harness.requestErasure(messageId)
      await exhaust(first.operationId)
      await recover()

      await harness.database.pool.query("delete from pgboss.job")
      const second = await harness.requestErasure(messageId)

      const handler = createEraseHandler(harness.context)
      expect(await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)).toEqual({
        outcome: { outcome: "erased", operationId: second.operationId },
      })
      expect(await operation(first.operationId)).toMatchObject({
        status: "pending",
        exhausted: true,
      })
    })
  })
})

describe("recoverStalledErasures with a snapshot older than the lock", () => {
  const harness = setupTestWorker()
  const PAUSE_LOCK = 1

  it("queues a single job when another worker commits in between", async () => {
    const { context, database } = harness
    const operationId = await requestErasure(harness)
    await completeWithoutRunning(harness, operationId)
    // Sessions with test.pause stop while they scan the operations: after the snapshot of the
    // statement and before the row lock.
    await database.pool.query(`
      create function public.pause() returns boolean language plpgsql volatile as $$
      begin
        if current_setting('test.pause', true) = 'on' then
          perform pg_advisory_xact_lock(${PAUSE_LOCK});
        end if;
        return true;
      end $$;
      alter table app.operation rename to operation_rows;
      create view app.operation as select * from app.operation_rows where public.pause();
      grant select, update on app.operation to ${DATABASE_ROLE_NAMES.worker};
      grant execute on function public.pause() to ${DATABASE_ROLE_NAMES.worker};
    `)
    const pool = new pg.Pool({ connectionString: database.workerUrl, options: "-c test.pause=on" })
    const slowRecover = recoverStalledErasures({
      unitOfWork: createContactErasureRecoveryUnitOfWork(
        createDatabase({ client: pool }),
        context.boss
      ),
    })
    const recover = recoverStalledErasures({
      unitOfWork: createContactErasureRecoveryUnitOfWork(context.db, context.boss),
    })

    const holder = await database.pool.connect()
    let slow!: ReturnType<typeof slowRecover>
    try {
      await holder.query("begin")
      await holder.query("select pg_advisory_xact_lock($1)", [PAUSE_LOCK])
      slow = slowRecover()
      await database.waitForBlocked(1)
      expect(await recover()).toMatchObject({ requeued: 1, exhausted: 0 })
      await holder.query("commit")
      expect(await slow).toMatchObject({ requeued: 0, exhausted: 0 })
    } finally {
      await holder.query("rollback")
      holder.release()
      await slow.catch(() => undefined)
      await closePool(pool)
    }

    expect(await jobStates(harness, operationId)).toEqual(["completed", "created"])
  })
})

describe("two instances marking the same exhausted erasure (Spec 004, 8.1)", () => {
  const harness = setupTestWorker()

  it("marks it once when both saw it before the lock", async () => {
    const { context, database } = harness
    const messageId = await harness.submitMessage()
    const { operationId } = await harness.requestErasure(messageId)
    await database.pool.query(
      "update pgboss.job set state = 'active', retry_count = retry_limit where id = $1",
      [operationId]
    )
    await context.boss.fail(QUEUES.contactErase, operationId, new Error("forced failure"))

    await database.pool.query(`
      create function public.pause() returns boolean language plpgsql volatile as $$
      begin
        if current_setting('test.pause', true) = 'on' then
          perform pg_advisory_xact_lock(1);
        end if;
        return true;
      end $$;
      alter table app.operation rename to operation_rows;
      create view app.operation as select * from app.operation_rows where public.pause();
      grant select, update on app.operation to ${DATABASE_ROLE_NAMES.worker};
      grant execute on function public.pause() to ${DATABASE_ROLE_NAMES.worker};
    `)
    const pool = new pg.Pool({ connectionString: database.workerUrl, options: "-c test.pause=on" })
    const slowRecover = recoverStalledErasures({
      unitOfWork: createContactErasureRecoveryUnitOfWork(
        createDatabase({ client: pool }),
        context.boss
      ),
    })
    const recover = recoverStalledErasures({
      unitOfWork: createContactErasureRecoveryUnitOfWork(context.db, context.boss),
    })

    const holder = await database.pool.connect()
    let slow!: ReturnType<typeof slowRecover>
    try {
      await holder.query("begin")
      await holder.query("select pg_advisory_xact_lock(1)")
      slow = slowRecover()
      await database.waitForBlocked(1)
      expect(await recover()).toMatchObject({ exhausted: 1, exhaustedPending: 1 })
      await holder.query("commit")
      expect(await slow).toMatchObject({ exhausted: 0, exhaustedPending: 1 })
    } finally {
      await holder.query("rollback")
      holder.release()
      await slow.catch(() => undefined)
      await closePool(pool)
    }

    const { rows } = await database.pool.query(
      `select o.exhausted_at is not null as exhausted, count(*) over ()::int as total
        from app.operation_rows o where o.id = $1`,
      [operationId]
    )
    expect(rows).toEqual([{ exhausted: true, total: 1 }])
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
      .poll(events, { timeout: 5_000 })
      .toContainEqual(
        expect.objectContaining({ event: "contact.erase-recovery-failed", error_code: "42P01" })
      )
    await harness.database.pool.query("alter table app.unavailable rename to operation")
    expect(await jobStates(harness, operationId)).toEqual(["completed"])

    vi.advanceTimersByTime(ERASURE_RECOVERY_INTERVAL_MS)
    await expect
      .poll(events, { timeout: 5_000 })
      .toContainEqual(expect.objectContaining({ event: "contact.erase-requeued", requeued: 1 }))
    expect(await jobStates(harness, operationId)).toEqual(["completed", "created"])
    expect(logs.join("")).not.toContain(operationId)

    stop()
    await completeWithoutRunning(harness, operationId)
    vi.advanceTimersByTime(ERASURE_RECOVERY_INTERVAL_MS)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("erasure recovery metrics (Spec 004, 6.4)", () => {
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
  const harness = setupTestWorker(
    { telemetry: { logLevel: "silent", metricExporter } },
    { background: true }
  )

  const metricPoints = () => {
    const metrics = metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics)
      .filter((metric) => metric.descriptor.name === "portfolio.erasure.exhausted_pending")
    return metrics.flatMap((metric) =>
      (Array.isArray(metric.dataPoints) ? metric.dataPoints : [metric.dataPoints]).map((point) => ({
        value: point.value,
        attributes: point.attributes,
      }))
    )
  }

  it("reports how many exhausted requests are still pending, without IDs", async () => {
    const alreadyMarkedMessage = await harness.submitMessage()
    const alreadyMarked = (await harness.requestErasure(alreadyMarkedMessage)).operationId
    await harness.database.pool.query(
      "update app.operation set exhausted_at = now() where id = $1",
      [alreadyMarked]
    )
    const messageId = await harness.submitMessage()
    const exhausted = (await harness.requestErasure(messageId)).operationId
    await harness.database.pool.query(
      "update pgboss.job set state = 'active', retry_count = retry_limit where id = $1",
      [exhausted]
    )
    await harness.context.boss.fail(QUEUES.contactErase, exhausted, new Error("forced failure"))
    const toRequeue = (await harness.requestErasure(await harness.submitMessage())).operationId
    await harness.database.pool.query("delete from pgboss.job where id = $1", [toRequeue])

    const stop = startErasureRecovery(harness.context)!
    try {
      await expect
        .poll(
          async () => {
            await harness.context.telemetry.forceFlush()
            return metricPoints()
          },
          { timeout: 5_000 }
        )
        .toEqual([{ value: 2, attributes: {} }])
      const serialized = JSON.stringify(metricExporter.getMetrics())
      for (const id of [alreadyMarked, exhausted, toRequeue]) expect(serialized).not.toContain(id)
    } finally {
      stop()
    }
  })
})
