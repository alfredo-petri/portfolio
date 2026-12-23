import { QUEUES, uuidv7 } from "@portfolio/shared-kernel"

import type { ContactErasureRecoveryUnitOfWork } from "./ports.ts"

const BATCH_SIZE = 100

export type RecoverStalledErasuresResult = {
  requeued: number
  exhausted: number
  exhaustedPending: number
}

// The queue may finish a job that never ran, which would leave a confirmed erasure waiting forever
// (Spec 004, 8.1). The new job revalidates everything, so a repeated one has no further effect. An
// erasure that used up its attempts is only marked: trying again takes a new confirmed request.
export const recoverStalledErasures =
  ({ unitOfWork }: { unitOfWork: ContactErasureRecoveryUnitOfWork }) =>
  (): Promise<RecoverStalledErasuresResult> =>
    unitOfWork.run(async ({ stalledErasures, jobs }) => {
      const stalled = await stalledErasures.lock(BATCH_SIZE)
      const result = { requeued: 0, exhausted: 0 }
      for (const { organizationId, operationId, messageId, actorKey, exhausted } of stalled) {
        if (exhausted) {
          await stalledErasures.markExhausted(organizationId, operationId)
          result.exhausted++
          continue
        }
        await jobs.enqueue(
          QUEUES.contactErase,
          { operationId, organizationId, messageId, requestedBy: actorKey, traceparent: null },
          // The first job used the operation id and may still be stored.
          { id: uuidv7() }
        )
        result.requeued++
      }
      return { ...result, exhaustedPending: await stalledErasures.countPendingExhausted() }
    })
