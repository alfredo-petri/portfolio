import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics"
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace"
import { afterEach, describe, expect, it } from "vitest"

import { QUEUES, type QueueName } from "@portfolio/db"

import { setupTestWorker } from "../test/test-worker.ts"
import { startWorkers } from "./worker.ts"

const TRACE_ID = "e".repeat(32)
const TRACEPARENT = `00-${TRACE_ID}-${"f".repeat(16)}-01`

const waitFor = async (probe: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + 20_000
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error("Condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const setup = () => {
  const spanExporter = new InMemorySpanExporter()
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
  const lines: string[] = []
  const harness = setupTestWorker(
    {
      telemetry: {
        logLevel: "info",
        logDestination: { write: (line) => void lines.push(line) },
        spanExporter,
        metricExporter,
      },
    },
    { concurrency: 1 }
  )
  let finishNotification = () => {}
  afterEach(() => finishNotification())

  const query = (sql: string, values: unknown[] = []) =>
    harness.database.pool.query<Record<string, unknown>>(sql, values)

  return {
    harness,
    jobStates: async (queue: string) =>
      (await query("select state::text from pgboss.job where name = $1", [queue])).rows.map(
        (row) => row.state
      ),
    // A notification takes the only slot, and the next job of the queue expires after 1 s, on the
    // given attempt.
    occupySlot: async (queue: QueueName, retryCount: number): Promise<string> => {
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
      await query("update pgboss.queue set expire_seconds = 1 where name = $1", [queue])
      await query(`
        create function public.prepare_job() returns trigger language plpgsql as $$
        begin
          new.retry_count := ${retryCount};
          new.data := coalesce(new.data, '{}') || '{"traceparent": "${TRACEPARENT}"}';
          return new;
        end $$;
        create trigger prepare_job before insert on pgboss.job
          for each row when (new.name = '${queue}' and new.state = 'created')
          execute function public.prepare_job();
      `)
      return messageId
    },
    discardedLogs: () =>
      lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.event === "job.discarded"),
    exported: async () => {
      await harness.context.telemetry.forceFlush()
      const totals = metricExporter
        .getMetrics()
        .at(-1)!
        .scopeMetrics.flatMap((scope) => scope.metrics)
        .flatMap(({ descriptor, dataPoints }) =>
          dataPoints.map((point) => [descriptor.name, point.attributes, point.value] as const)
        )
        .filter(([name]) => name.startsWith("portfolio.job."))
      return { totals, spans: spanExporter.getFinishedSpans() }
    },
  }
}

describe("job discarded while it waits for a slot", () => {
  describe.each([
    { attempt: "with attempts left", retryCount: 0, definitive: false, state: "retry", dead: 0 },
    { attempt: "on the last attempt", retryCount: 2, definitive: true, state: "failed", dead: 1 },
  ])("$attempt", ({ retryCount, definitive, state, dead }) => {
    const { harness, jobStates, occupySlot, discardedLogs, exported } = setup()

    it("logs and counts it in the trace of the job, without IDs", async () => {
      const messageId = await occupySlot(QUEUES.contactErase, retryCount)
      const { operationId } = await harness.requestErasure(messageId)
      await waitFor(async () => (await jobStates(QUEUES.contactErase))[0] === state)
      await waitFor(async () => discardedLogs().length > 0)

      expect(await jobStates(QUEUES.contactEraseDead)).toHaveLength(dead)
      const [log, ...others] = discardedLogs()
      expect(others).toEqual([])
      expect(log).toMatchObject({
        level: 50,
        queue: QUEUES.contactErase,
        definitive,
        dead_letter: definitive,
        trace_id: TRACE_ID,
      })
      const { totals, spans } = await exported()
      const queue = { "messaging.destination.name": QUEUES.contactErase }
      expect(totals.sort()).toEqual(
        [
          ["portfolio.job.discarded", queue, 1],
          ["portfolio.job.failures", queue, 1],
          ...(definitive
            ? [
                ["portfolio.job.dead_letter", queue, 1],
                ["portfolio.job.definitive_failures", queue, 1],
              ]
            : [["portfolio.job.retries", queue, 1]]),
        ].sort()
      )
      const span = spans.find((item) => item.spanContext().spanId === log?.span_id)
      expect(span?.spanContext().traceId).toBe(TRACE_ID)
      expect(span?.attributes).toEqual({ ...queue, outcome: "discarded" })
      const record = JSON.stringify([log, totals, span?.attributes])
      expect(record).not.toContain(messageId)
      expect(record).not.toContain(operationId)
    })
  })

  describe("in a queue without a dead letter", () => {
    const { harness, jobStates, occupySlot, discardedLogs } = setup()

    it("reports a definitive failure only", async () => {
      await occupySlot(QUEUES.operationsPurge, 1)
      await harness.context.boss.send(QUEUES.operationsPurge, {})
      await waitFor(async () => (await jobStates(QUEUES.operationsPurge))[0] === "failed")
      await waitFor(async () => discardedLogs().length > 0)
      expect(discardedLogs()).toEqual([
        expect.objectContaining({ definitive: true, dead_letter: false }),
      ])
    })
  })

  describe("when the drain ends", () => {
    const { harness, jobStates, occupySlot, discardedLogs } = setup()

    it("logs it before the telemetry closes", { timeout: 60_000 }, async () => {
      const messageId = await occupySlot(QUEUES.contactErase, 0)
      await harness.database.pool.query(
        "update pgboss.queue set expire_seconds = 60 where name = $1",
        [QUEUES.contactErase]
      )
      await harness.requestErasure(messageId)
      await waitFor(async () => (await jobStates(QUEUES.contactErase))[0] === "active")

      expect(await harness.context.close()).toBe(true)

      expect(discardedLogs()).toHaveLength(1)
      expect(await jobStates(QUEUES.contactErase)).toEqual(["retry"])
    })
  })
})
