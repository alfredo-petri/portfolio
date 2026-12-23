import type { Job } from "pg-boss"

import { QUEUES, type QueueName } from "@portfolio/db"

import { startQueueMetrics } from "./queue-metrics.ts"

import { createLimiter } from "./concurrency.ts"
import { startErasureRecovery } from "./erasure-recovery.ts"
import type { WorkerContext } from "./context.ts"
import { reportDiscardedJob } from "./discarded-job.ts"
import { createNotifyHandler, type NotifyJobData } from "./handlers/notify-contact-message.ts"
import { createEraseHandler, type EraseJobData } from "./handlers/erase-contact-message.ts"
import { createPurgeOperationsHandler } from "./handlers/purge-operations.ts"

export const startWorkers = async (context: WorkerContext): Promise<void> => {
  // pg-boss limits each queue on its own. Any queue may use the whole WORKER_CONCURRENCY, and the
  // limiter keeps the sum within it; a job claimed without a free slot waits here (Spec 004, 6.1).
  const { concurrency } = context.config
  const limit = createLimiter(concurrency)
  const consume = <T extends object>(queue: QueueName, handle: (job: Job<T>) => Promise<unknown>) =>
    // When the drain ends, pg-boss stops waiting for the handler and settles the job without a
    // result. With perJobResults that fails the attempt again; without it, a job whose return to the
    // queue had just failed would be completed without running.
    context.boss.work<T>(
      queue,
      { batchSize: 1, localConcurrency: concurrency, perJobResults: true },
      async ([job]: Job<T>[]) => {
        if (!job) return []
        const claimedAt = performance.now()
        let started = false
        try {
          const output = await limit(job.signal, () => {
            started = true
            return handle(job)
          })
          return [{ id: job.id, status: "completed", output }]
        } catch (error) {
          if (!started) {
            await reportDiscardedJob(context.telemetry, queue, job, performance.now() - claimedAt)
          }
          throw error
        }
      }
    )

  await consume<NotifyJobData>(QUEUES.contactNotify, createNotifyHandler(context))
  await consume<EraseJobData>(QUEUES.contactErase, createEraseHandler(context))
  await consume(QUEUES.operationsPurge, createPurgeOperationsHandler(context))
  context.stopQueueMetrics = startQueueMetrics(context)
  context.stopErasureRecovery = startErasureRecovery(context)
}
