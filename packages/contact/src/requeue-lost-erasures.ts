import { QUEUES, uuidv7 } from "@portfolio/shared-kernel"

import type { ContactErasureRecoveryUnitOfWork } from "./ports.ts"

const BATCH_SIZE = 100

// The queue may finish a job that never ran, which would leave a confirmed erasure waiting forever
// (Spec 004, 8.1). The new job revalidates everything, so a repeated one has no further effect.
export const requeueLostErasures =
  ({ unitOfWork }: { unitOfWork: ContactErasureRecoveryUnitOfWork }) =>
  (): Promise<number> =>
    unitOfWork.run(async ({ lostErasures, jobs }) => {
      const lost = await lostErasures.lock(BATCH_SIZE)
      for (const { actorKey, ...erasure } of lost) {
        await jobs.enqueue(
          QUEUES.contactErase,
          { ...erasure, requestedBy: actorKey, traceparent: null },
          // The first job used the operation id and may still be stored.
          { id: uuidv7() }
        )
      }
      return lost.length
    })
