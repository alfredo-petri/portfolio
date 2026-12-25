import { QUEUE_DEFINITIONS, readReadyQueueDelays } from "@portfolio/db"

import type { WorkerContext } from "./context.ts"

export const QUEUE_METRICS_INTERVAL_MS = 30_000

// Samples bounded queue names and states from pg-boss stats; never records job IDs.
export const collectQueueDepths = async (context: WorkerContext): Promise<number> => {
  const entries: { queue: string; state: string; value: number }[] = []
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
  }
  context.telemetry.recordQueueDepth(entries)
  return entries.length
}

// Exports how long the oldest ready job waits. After a failure nothing is exported: an old value, or a
// zero, would pass for a queue that is known to be on time.
export const collectQueueDelays = async (context: WorkerContext): Promise<void> => {
  try {
    context.telemetry.recordQueueDelay(await readReadyQueueDelays(context.pool))
  } catch (error) {
    context.telemetry.recordQueueDelay([])
    throw error
  }
}

export const startQueueMetrics = (context: WorkerContext): (() => void) | null => {
  if (!context.config.background) return null
  const collect = () => {
    void collectQueueDepths(context).catch(() => undefined)
    void collectQueueDelays(context).catch(() => undefined)
  }
  collect()
  const timer = setInterval(collect, QUEUE_METRICS_INTERVAL_MS)
  timer.unref()
  return () => clearInterval(timer)
}
