import { fromDrizzle, type Job } from "pg-boss"

import { SpanKind, runSpan } from "@portfolio/telemetry"

import { notifyContactMessage, type NotifyContactMessageResult } from "@portfolio/contact"
import {
  QUEUES,
  QUEUE_DEFINITIONS,
  createContactMessageRepository,
  createContactNotificationLog,
  sql,
} from "@portfolio/db"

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
    const started = performance.now()
    return runSpan(
      context.telemetry,
      {
        name: "contact.notify",
        kind: SpanKind.CONSUMER,
        traceparent: job.data.traceparent,
        attributes: {
          "messaging.destination.name": QUEUES.contactNotify,
          "messaging.operation": "process",
        },
      },
      async (span) => {
        const spanContext = span.spanContext()
        const logger = context.telemetry.logger.child({
          trace_id: spanContext.traceId,
          span_id: spanContext.spanId,
        })
        const notify = notifyContactMessage({
          messages: createContactMessageRepository(context.db),
          notifications: createContactNotificationLog(context.db),
          notifier: context.notifier,
          clock: context.clock,
          // The record and the job completion commit together (Spec 003, plan).
          record: (organizationId, messageId, at) =>
            context.db.transaction(async (tx) => {
              // Revalidates under FOR SHARE so an erasure commits either before this check or after
              // the record and job completion, never between an active read and the stored record.
              const current = await createContactMessageRepository(tx).findCurrent(
                organizationId,
                messageId,
                { lock: "share" }
              )
              const outcome = !current
                ? ("skipped-missing" as const)
                : current.state === "erased"
                  ? ("skipped-erased" as const)
                  : await createContactNotificationLog(tx).recordOnce(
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
        try {
          const outcome = await notify({
            organizationId: job.data.organizationId,
            messageId: job.data.messageId,
          })
          const durationMs = Math.round(performance.now() - started)
          context.telemetry.recordJob({
            queue: QUEUES.contactNotify,
            outcome,
            durationMs: performance.now() - started,
          })
          logger.info(
            {
              event: "job.completed",
              queue: QUEUES.contactNotify,
              outcome,
              duration_ms: durationMs,
            },
            "job completed"
          )
          return outcome
        } catch (error) {
          context.telemetry.recordJob({
            queue: QUEUES.contactNotify,
            outcome: "error",
            durationMs: performance.now() - started,
            retryCount: job.retryCount,
            definitive:
              job.retryCount >=
              (QUEUE_DEFINITIONS.find((queue) => queue.name === QUEUES.contactNotify)?.retryLimit ??
                0),
            hasDeadLetter: Boolean(
              QUEUE_DEFINITIONS.find((queue) => queue.name === QUEUES.contactNotify)?.deadLetter
            ),
          })
          logger.error(
            {
              event: "job.failed",
              queue: QUEUES.contactNotify,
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
