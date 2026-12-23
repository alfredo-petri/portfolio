import type { Job } from "pg-boss"

import { QUEUE_DEFINITIONS, type QueueName } from "@portfolio/db"
import { SpanKind, SpanStatusCode, runSpan, type Telemetry } from "@portfolio/telemetry"

// Reports a job that lost its claim while it waited for a slot, because its own deadline or that of
// the drain ended. No handler saw it, so nothing else would tell. pg-boss retries it or, on the last
// attempt, sends it to the dead letter of the queue, if there is one.
export const reportDiscardedJob = async (
  telemetry: Telemetry,
  queue: QueueName,
  job: Job<object>,
  waitedMs: number
): Promise<void> => {
  const { retryLimit = 0, deadLetter } = QUEUE_DEFINITIONS.find(({ name }) => name === queue) ?? {}
  const definitive = job.retryCount >= retryLimit
  const hasDeadLetter = Boolean(deadLetter)
  // The data of a scheduled job is null.
  const { traceparent } = (job.data ?? {}) as { traceparent?: string | null }
  await runSpan(
    telemetry,
    {
      name: queue,
      kind: SpanKind.CONSUMER,
      traceparent: traceparent ?? null,
      attributes: { "messaging.destination.name": queue, outcome: "discarded" },
    },
    async (span) => {
      span.setStatus({ code: SpanStatusCode.ERROR })
      const { traceId, spanId } = span.spanContext()
      telemetry.recordDiscardedJob({ queue, definitive, hasDeadLetter })
      telemetry.logger.child({ trace_id: traceId, span_id: spanId }).error(
        {
          event: "job.discarded",
          queue,
          definitive,
          dead_letter: definitive && hasDeadLetter,
          duration_ms: Math.round(waitedMs),
        },
        "job discarded while it waited for a slot"
      )
    }
  )
}
