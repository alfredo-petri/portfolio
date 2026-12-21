import { SpanKind, runSpan } from "@portfolio/telemetry"
import { purgeExpiredSubmissions } from "@portfolio/contact"
import { QUEUES } from "@portfolio/db"
import { createOperationStore } from "@portfolio/db"

import type { WorkerContext } from "../context.ts"

export const createPurgeOperationsHandler = (context: WorkerContext) => {
  const purge = purgeExpiredSubmissions({
    operations: createOperationStore(context.db),
    clock: context.clock,
  })
  return async (): Promise<number> => {
    const started = performance.now()
    const outcome = await runSpan(
      context.telemetry,
      { name: "operations.purge", kind: SpanKind.INTERNAL },
      () => purge()
    )
    context.telemetry.recordJob({
      queue: QUEUES.operationsPurge,
      outcome: "completed",
      durationMs: performance.now() - started,
    })
    context.telemetry.logger.info(
      { event: "job.completed", queue: QUEUES.operationsPurge, outcome: "completed" },
      "job completed"
    )
    return outcome
  }
}
