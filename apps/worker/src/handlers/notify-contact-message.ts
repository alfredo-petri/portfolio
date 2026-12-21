import { sql } from "drizzle-orm"
import { fromDrizzle, type Job } from "pg-boss"

import { notifyContactMessage, type NotifyContactMessageResult } from "@portfolio/contact"
import { QUEUES, createContactMessageRepository, createContactNotificationLog } from "@portfolio/db"

import type { WorkerContext } from "../context.ts"

export type NotifyJobData = {
  eventId: string
  organizationId: string
  messageId: string
  traceparent: string | null
}

export type NotifyJob = Pick<Job<NotifyJobData>, "id" | "data" | "retryCount">

export const createNotifyHandler = (context: WorkerContext) => {
  return async (job: NotifyJob): Promise<NotifyContactMessageResult> => {
    const notify = notifyContactMessage({
      messages: createContactMessageRepository(context.db),
      notifications: createContactNotificationLog(context.db),
      notifier: context.notifier,
      clock: context.clock,
      // The record and the job completion commit together (Spec 003, plan).
      record: (organizationId, messageId, at) =>
        context.db.transaction(async (tx) => {
          const outcome = await createContactNotificationLog(tx).recordOnce(
            organizationId,
            messageId,
            at
          )
          const completed = await context.boss.complete(QUEUES.contactNotify, job, null, {
            db: fromDrizzle(tx, sql),
          })
          // A lapsed claim means another attempt owns the job: roll the record back with it.
          if (completed.affected < 1)
            throw new Error(`Job ${job.id} is no longer held by this attempt`)
          await context.afterNotificationRecord(tx)
          return outcome
        }),
    })
    return notify({ organizationId: job.data.organizationId, messageId: job.data.messageId })
  }
}
