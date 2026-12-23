import { QUEUES } from "@portfolio/db"

import { startQueueMetrics } from "./queue-metrics.ts"

import { createLimiter } from "./concurrency.ts"
import type { WorkerContext } from "./context.ts"
import { createNotifyHandler, type NotifyJobData } from "./handlers/notify-contact-message.ts"
import { createEraseHandler, type EraseJobData } from "./handlers/erase-contact-message.ts"
import { createPurgeOperationsHandler } from "./handlers/purge-operations.ts"

export const startWorkers = async (context: WorkerContext): Promise<void> => {
  // pg-boss limits each queue on its own. Any queue may use the whole WORKER_CONCURRENCY, and the
  // limiter keeps the sum within it; a job claimed without a free slot waits here (Spec 004, 6.1).
  const { concurrency } = context.config
  const limit = createLimiter(concurrency)
  const options = { batchSize: 1, localConcurrency: concurrency }

  const notify = createNotifyHandler(context)
  await context.boss.work<NotifyJobData>(QUEUES.contactNotify, options, async ([job]) => {
    if (job) await limit(() => notify(job))
  })
  const erase = createEraseHandler(context)
  await context.boss.work<EraseJobData>(QUEUES.contactErase, options, async ([job]) => {
    if (job) await limit(() => erase(job))
  })
  const purge = createPurgeOperationsHandler(context)
  await context.boss.work(QUEUES.operationsPurge, options, async ([job]) => {
    await limit(() => purge(job))
  })
  context.stopQueueMetrics = startQueueMetrics(context)
}
