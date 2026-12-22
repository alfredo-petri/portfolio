import type { Clock, OperationStore } from "@portfolio/shared-kernel"

// Idempotency records of public submissions hash personal data; they are kept for 24 hours (I5e).
export const SUBMISSION_RETENTION_MS = 24 * 60 * 60 * 1000

export type PurgeExpiredSubmissionsDeps = {
  operations: Pick<OperationStore, "purgeSubmissions">
  clock: Clock
}

export const purgeExpiredSubmissions =
  ({ operations, clock }: PurgeExpiredSubmissionsDeps) =>
  (): Promise<number> =>
    operations.purgeSubmissions(new Date(clock.now().getTime() - SUBMISSION_RETENTION_MS))
