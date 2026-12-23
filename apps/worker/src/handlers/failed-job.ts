import { QUEUE_DEFINITIONS, safeErrorCode, type QueueName } from "@portfolio/db"
import type { Logger, Telemetry } from "@portfolio/telemetry"

// No job row survives its last attempt except in the dead letter, if the queue has one.
export const failureOf = (queue: QueueName, retryCount: number) => {
  const { retryLimit = 0, deadLetter } = QUEUE_DEFINITIONS.find(({ name }) => name === queue) ?? {}
  return { definitive: retryCount >= retryLimit, hasDeadLetter: Boolean(deadLetter) }
}

// Counts and logs a failed attempt and returns the error for pg-boss, which stores it, and copies it
// to the dead letter, with every property, the stack and the causes. The original may carry SQL,
// parameters and data of the sender, so only its name and safe code are kept.
export const reportFailedJob = (
  telemetry: Telemetry,
  logger: Logger,
  job: { queue: QueueName; retryCount: number; durationMs: number },
  error: unknown
): Error => {
  const code = safeErrorCode(error)
  const name = error instanceof Error ? error.name : "unknown"
  telemetry.recordJob({ ...job, outcome: "error", ...failureOf(job.queue, job.retryCount) })
  logger.error(
    {
      event: "job.failed",
      queue: job.queue,
      error_name: name,
      ...(code ? { error_code: code } : {}),
    },
    "job failed"
  )
  const safe = new Error(code ? `job failed (${code})` : "job failed")
  safe.name = name
  delete safe.stack
  return safe
}
