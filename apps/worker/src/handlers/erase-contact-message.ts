import { fromDrizzle, type Job } from "pg-boss"

import {
  eraseContactMessage,
  type ContactErasurePorts,
  type EraseContactMessageResult,
} from "@portfolio/contact"
import { QUEUES, createContactErasurePorts, sql, type Transaction } from "@portfolio/db"

import type { WorkerContext } from "../context.ts"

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
    const execute = eraseContactMessage({
      clock: context.clock,
      unitOfWork: {
        run: <T>(work: (ports: ContactErasurePorts) => Promise<T>): Promise<T> =>
          context.db.transaction(async (tx: Transaction) => {
            // The job completion commits or rolls back together with the operation and its effects.
            const result = await work(createContactErasurePorts(tx, context.boss, context.clock))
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
    return execute({
      organizationId: job.data.organizationId,
      operationId: job.data.operationId,
      messageId: job.data.messageId,
      requestedBy: job.data.requestedBy,
    })
  }
