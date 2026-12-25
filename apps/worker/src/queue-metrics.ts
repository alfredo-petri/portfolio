import { QUEUE_DEFINITIONS } from "@portfolio/db"

import type { WorkerContext } from "./context.ts"

export const QUEUE_METRICS_INTERVAL_MS = 30_000

// Samples bounded queue names and states from pg-boss stats; never records job IDs.
export const collectQueueDepths = async (context: WorkerContext): Promise<number> => {
  const entries: { queue: string; state: string; value: number }[] = []
  const delays: { queue: string; seconds: number }[] = []
  for (const definition of QUEUE_DEFINITIONS) {
    const stats = await context.boss.getQueueStats(definition.name, { force: true })
    let current: (typeof stats)[number] | undefined
    for (const snapshot of stats) {
      // pg-boss returns history newest first, but select by capturedOn so ordering cannot matter.
      if (!current || snapshot.capturedOn > current.capturedOn) current = snapshot
    }
    if (!current) continue
    entries.push(
      { queue: definition.name, state: "ready", value: current.readyCount },
      { queue: definition.name, state: "active", value: current.activeCount },
      { queue: definition.name, state: "deferred", value: current.deferredCount },
      { queue: definition.name, state: "failed", value: current.failedCount }
    )
    delays.push({ queue: definition.name, seconds: current.readyOldestSeconds ?? 0 })
  }
  context.telemetry.recordQueueDepth(entries)
  context.telemetry.recordQueueDelay(delays)
  return entries.length
}

export const startQueueMetrics = (context: WorkerContext): (() => void) | null => {
  if (!context.config.background) return null
  void collectQueueDepths(context).catch(() => undefined)
  const timer = setInterval(() => {
    void collectQueueDepths(context).catch(() => undefined)
  }, QUEUE_METRICS_INTERVAL_MS)
  timer.unref()
  return () => clearInterval(timer)
}
