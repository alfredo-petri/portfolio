import { recoverStalledErasures } from "@portfolio/contact"
import { createContactErasureRecoveryUnitOfWork, safeErrorCode } from "@portfolio/db"
import { logBackgroundError } from "@portfolio/telemetry"

import type { WorkerContext } from "./context.ts"

export const ERASURE_RECOVERY_INTERVAL_MS = 60_000

// Queues again the confirmed erasures left without a job and marks the ones that used up their
// attempts, at startup and then periodically. Nothing
// waits for a run in progress when the worker stops: it is one transaction, which commits before
// the pool closes or has no effect.
export const startErasureRecovery = (context: WorkerContext): (() => void) | null => {
  if (!context.config.background) return null
  const recover = recoverStalledErasures({
    unitOfWork: createContactErasureRecoveryUnitOfWork(context.db, context.boss),
  })
  let stopped = false
  let running = false
  const run = async () => {
    if (running) return
    running = true
    try {
      const { requeued, exhausted, exhaustedPending } = await recover()
      context.telemetry.recordExhaustedPending(exhaustedPending)
      if (requeued > 0) {
        context.telemetry.logger.warn(
          { event: "contact.erase-requeued", requeued },
          "erasures without a job were queued again"
        )
      }
      if (exhausted > 0) {
        context.telemetry.logger.error(
          { event: "contact.erase-exhausted", exhausted },
          "erasures used up their attempts and wait for a decision"
        )
      }
    } catch (error) {
      if (stopped) return
      logBackgroundError(
        context.telemetry,
        "contact.erase-recovery-failed",
        error,
        "erasures without a job were not checked",
        safeErrorCode(error)
      )
    } finally {
      running = false
    }
  }
  void run()
  const timer = setInterval(() => void run(), ERASURE_RECOVERY_INTERVAL_MS)
  timer.unref()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}
