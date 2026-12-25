import { afterEach, describe, expect, it, vi } from "vitest"

import { collectQueueDepths, startQueueMetrics } from "./queue-metrics.ts"

const fakeContext = (
  stats: readonly {
    capturedOn: Date
    queuedCount: number
    readyCount: number
    activeCount: number
    deferredCount: number
    failedCount: number
    readyOldestSeconds: number | null
  }[] = [
    {
      capturedOn: new Date("2026-12-21T12:00:00Z"),
      queuedCount: 5,
      readyCount: 2,
      activeCount: 1,
      deferredCount: 3,
      failedCount: 4,
      readyOldestSeconds: 301,
    },
  ]
) => {
  const recordQueueDepth = vi.fn()
  const recordQueueDelay = vi.fn()
  const getQueueStats = vi.fn(async () => stats)
  return {
    recordQueueDepth,
    recordQueueDelay,
    getQueueStats,
    context: {
      config: { background: true },
      telemetry: { recordQueueDepth, recordQueueDelay },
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

  it("records the age of the oldest ready job, and 0 when none is ready", async () => {
    const late = fakeContext()
    await collectQueueDepths(late.context)
    expect(late.recordQueueDelay.mock.calls[0]?.[0]).toContainEqual({
      queue: "contact.notify",
      seconds: 301,
    })
    const idle = fakeContext([
      {
        capturedOn: new Date("2026-12-21T12:00:00Z"),
        queuedCount: 0,
        readyCount: 0,
        activeCount: 0,
        deferredCount: 0,
        failedCount: 0,
        readyOldestSeconds: null,
      },
    ])
    await collectQueueDepths(idle.context)
    expect(idle.recordQueueDelay.mock.calls[0]?.[0]).toContainEqual({
      queue: "contact.notify",
      seconds: 0,
    })
  })

  it("uses the newest snapshot when pg-boss returns history newest first", async () => {
    const { context, recordQueueDepth } = fakeContext([
      {
        capturedOn: new Date("2026-12-21T12:02:00Z"),
        queuedCount: 9,
        readyCount: 7,
        activeCount: 2,
        deferredCount: 5,
        failedCount: 3,
        readyOldestSeconds: null,
      },
      {
        capturedOn: new Date("2026-12-21T12:01:00Z"),
        queuedCount: 1,
        readyCount: 1,
        activeCount: 0,
        deferredCount: 0,
        failedCount: 0,
        readyOldestSeconds: 9,
      },
    ])

    await collectQueueDepths(context)

    const entries = recordQueueDepth.mock.calls[0]?.[0] as { state: string; value: number }[]
    expect(entries).toContainEqual({ queue: "contact.notify", state: "ready", value: 7 })
    expect(entries).toContainEqual({ queue: "contact.notify", state: "deferred", value: 5 })
    expect(entries).toContainEqual({ queue: "contact.notify", state: "active", value: 2 })
    expect(entries).toContainEqual({ queue: "contact.notify", state: "failed", value: 3 })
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
