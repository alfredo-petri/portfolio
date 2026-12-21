import { QUEUES } from "@portfolio/db"

import type { WorkerContext } from "./context.ts"
import { createNotifyHandler, type NotifyJobData } from "./handlers/notify-contact-message.ts"

export const startWorkers = async (context: WorkerContext): Promise<void> => {
  const notify = createNotifyHandler(context)
  await context.boss.work<NotifyJobData>(QUEUES.contactNotify, { batchSize: 1 }, async ([job]) => {
    if (job) await notify(job)
  })
}
