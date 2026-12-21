import { QUEUES } from "@portfolio/db"

import { startQueueMetrics } from "./queue-metrics.ts"

import type { WorkerContext } from "./context.ts"
import { createNotifyHandler, type NotifyJobData } from "./handlers/notify-contact-message.ts"
import { createEraseHandler, type EraseJobData } from "./handlers/erase-contact-message.ts"
import { createPurgeOperationsHandler } from "./handlers/purge-operations.ts"

export const startWorkers = async (context: WorkerContext): Promise<void> => {
  const notify = createNotifyHandler(context)
  await context.boss.work<NotifyJobData>(QUEUES.contactNotify, { batchSize: 1 }, async ([job]) => {
    if (job) await notify(job)
  })
  const erase = createEraseHandler(context)
  await context.boss.work<EraseJobData>(QUEUES.contactErase, { batchSize: 1 }, async ([job]) => {
    if (job) await erase(job)
  })
  const purge = createPurgeOperationsHandler(context)
  await context.boss.work(QUEUES.operationsPurge, { batchSize: 1 }, async ([job]) => {
    await purge(job)
  })
  context.stopQueueMetrics = startQueueMetrics(context)
}
