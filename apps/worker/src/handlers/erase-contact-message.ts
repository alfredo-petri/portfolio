import { fromDrizzle, type Job } from "pg-boss"

import { SpanKind, formatTraceparent, parseTraceparent, runSpan } from "@portfolio/telemetry"

import {
  eraseContactMessage,
  type ContactErasurePorts,
  type EraseContactMessageResult,
} from "@portfolio/contact"
import {
  QUEUES,
  QUEUE_DEFINITIONS,
  createContactErasurePorts,
  sql,
  type Transaction,
} from "@portfolio/db"

import type { WorkerContext } from "../context.ts"
import { safeJobError } from "./safe-job-error.ts"

export type EraseJobData = {
  operationId: string
  organizationId: string
  messageId: string
  requestedBy: string
  traceparent: string | null
}

export type EraseJob = Pick<Job<EraseJobData>, "id" | "data" | "retryCount">

export const createEraseHandler =
  (context: WorkerContext) =>
  async (job: EraseJob): Promise<EraseContactMessageResult> => {
    const started = performance.now()
    return runSpan(
      context.telemetry,
      {
        name: "contact.erase",
        kind: SpanKind.CONSUMER,
        traceparent: job.data.traceparent,
        attributes: {
          "messaging.destination.name": QUEUES.contactErase,
          "messaging.operation": "process",
        },
      },
      async (span) => {
        const spanContext = span.spanContext()
        const logger = context.telemetry.logger.child({
          trace_id: spanContext.traceId,
          span_id: spanContext.spanId,
        })
        const execute = eraseContactMessage({
          clock: context.clock,
          unitOfWork: {
            run: <T>(work: (ports: ContactErasurePorts) => Promise<T>): Promise<T> =>
              context.db.transaction(async (tx: Transaction) => {
                // The job completion commits or rolls back together with the operation and its effects.
                const result = await work(
                  createContactErasurePorts(tx, context.boss, context.clock)
                )
                const completed = await context.boss.complete(QUEUES.contactErase, job, null, {
                  db: fromDrizzle(tx, sql),
                })
                if (completed.affected < 1) {
                  throw new Error(`Job ${job.id} is no longer held by this attempt`)
                }
                return result
              }),
          },
        })
        try {
          const result = await execute({
            organizationId: job.data.organizationId,
            operationId: job.data.operationId,
            messageId: job.data.messageId,
            requestedBy: job.data.requestedBy,
            // Without a valid job trace, the span above started a new one.
            traceparent: parseTraceparent(job.data.traceparent)
              ? job.data.traceparent
              : formatTraceparent(span),
            traceId: spanContext.traceId,
          })
          context.telemetry.recordJob({
            queue: QUEUES.contactErase,
            outcome: result.outcome,
            durationMs: performance.now() - started,
          })
          logger.info(
            {
              event: "job.completed",
              queue: QUEUES.contactErase,
              outcome: result.outcome,
              duration_ms: Math.round(performance.now() - started),
            },
            "job completed"
          )
          return result
        } catch (error) {
          context.telemetry.recordJob({
            queue: QUEUES.contactErase,
            outcome: "error",
            durationMs: performance.now() - started,
            retryCount: job.retryCount,
            definitive:
              job.retryCount >=
              (QUEUE_DEFINITIONS.find((queue) => queue.name === QUEUES.contactErase)?.retryLimit ??
                0),
            hasDeadLetter: Boolean(
              QUEUE_DEFINITIONS.find((queue) => queue.name === QUEUES.contactErase)?.deadLetter
            ),
          })
          logger.error(
            {
              event: "job.failed",
              queue: QUEUES.contactErase,
              error_name: error instanceof Error ? error.name : "unknown",
            },
            "job failed"
          )
          throw safeJobError(error)
        }
      }
    )
  }
