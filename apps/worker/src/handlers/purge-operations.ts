import { SpanKind, runSpan } from "@portfolio/telemetry"
import { purgeExpiredSubmissions } from "@portfolio/contact"
import { QUEUES, QUEUE_DEFINITIONS } from "@portfolio/db"
import { createOperationStore } from "@portfolio/db"

import type { WorkerContext } from "../context.ts"

export const createPurgeOperationsHandler = (context: WorkerContext) => {
  const purge = purgeExpiredSubmissions({
    operations: createOperationStore(context.db),
    clock: context.clock,
  })
  return async (job?: { retryCount?: number }): Promise<number> => {
    const started = performance.now()
    const retryCount = job?.retryCount ?? 0
    return runSpan(
      context.telemetry,
      { name: "operations.purge", kind: SpanKind.INTERNAL },
      async (span) => {
        const spanContext = span.spanContext()
        const logger = context.telemetry.logger.child({
          trace_id: spanContext.traceId,
          span_id: spanContext.spanId,
        })
        try {
          const outcome = await purge()
          context.telemetry.recordJob({
            queue: QUEUES.operationsPurge,
            outcome: "completed",
            durationMs: performance.now() - started,
          })
          logger.info(
            {
              event: "job.completed",
              queue: QUEUES.operationsPurge,
              outcome: "completed",
              duration_ms: Math.round(performance.now() - started),
            },
            "job completed"
          )
          return outcome
        } catch (error) {
          context.telemetry.recordJob({
            queue: QUEUES.operationsPurge,
            outcome: "error",
            durationMs: performance.now() - started,
            retryCount,
            definitive:
              retryCount >=
              (QUEUE_DEFINITIONS.find((queue) => queue.name === QUEUES.operationsPurge)
                ?.retryLimit ?? 0),
            hasDeadLetter: false,
          })
          logger.error(
            {
              event: "job.failed",
              queue: QUEUES.operationsPurge,
              error_name: error instanceof Error ? error.name : "unknown",
            },
            "job failed"
          )
          throw error
        }
      }
    )
  }
}
