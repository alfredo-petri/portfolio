import { SpanKind, runSpan } from "@portfolio/telemetry"
import { purgeExpiredSubmissions } from "@portfolio/contact"
import { QUEUES } from "@portfolio/db"
import { createOperationStore } from "@portfolio/db"

import type { WorkerContext } from "../context.ts"
import { reportFailedJob } from "./failed-job.ts"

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
          throw reportFailedJob(
            context.telemetry,
            logger,
            {
              queue: QUEUES.operationsPurge,
              retryCount,
              durationMs: performance.now() - started,
            },
            error
          )
        }
      }
    )
  }
}
