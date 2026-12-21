import { afterEach, describe, expect, it, vi } from "vitest"

import { collectQueueDepths, startQueueMetrics } from "./queue-metrics.ts"

const fakeContext = () => {
  const recordQueueDepth = vi.fn()
  const getQueueStats = vi.fn(async () => [
    {
      queuedCount: 5,
      readyCount: 2,
      activeCount: 1,
      deferredCount: 3,
      failedCount: 4,
    },
  ])
  return {
    recordQueueDepth,
    getQueueStats,
    context: {
      config: { background: true },
      telemetry: { recordQueueDepth },
      boss: { getQueueStats },
    } as never,
  }
}

describe("queue metrics", () => {
  afterEach(() => vi.useRealTimers())

  it("records ready/deferred/active/failed from real fields without overlapping queued", async () => {
    const { context, recordQueueDepth } = fakeContext()
    expect(await collectQueueDepths(context)).toBeGreaterThan(0)
    const entries = recordQueueDepth.mock.calls[0]?.[0] as { state: string; value: number }[]
    expect(entries).toContainEqual({ queue: "contact.notify", state: "ready", value: 2 })
    expect(entries).toContainEqual({ queue: "contact.notify", state: "deferred", value: 3 })
    expect(entries.some((entry) => entry.state === "queued")).toBe(false)
  })

  it("returns a stop function that stops the periodic collector", async () => {
    vi.useFakeTimers()
    const { context, getQueueStats } = fakeContext()
    const stop = startQueueMetrics(context)
    await vi.runOnlyPendingTimersAsync()
    const callsAfterStart = getQueueStats.mock.calls.length
    stop?.()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(getQueueStats.mock.calls.length).toBe(callsAfterStart)
    const nonBackground = Object.assign(Object.create(Object.getPrototypeOf(context)), context, {
      config: { background: false },
    })
    expect(startQueueMetrics(nonBackground as never)).toBeNull()
  })
})
