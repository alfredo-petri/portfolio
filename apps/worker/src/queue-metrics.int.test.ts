import { describe, expect, it } from "vitest"

import { setupTestWorker } from "../test/test-worker.ts"
import { collectQueueDepths } from "./queue-metrics.ts"

describe("collectQueueDepths with real pg-boss (low cardinality)", () => {
  const harness = setupTestWorker()

  it("reads real queue fields including ready and never emits overlapping queued state", async () => {
    await harness.submitMessage()
    const entries: { queue: string; state: string; value: number }[] = []
    const delays: { queue: string; seconds: number }[] = []
    const collector = Object.assign(
      Object.create(Object.getPrototypeOf(harness.context)),
      harness.context,
      {
        telemetry: {
          recordQueueDepth: (value: typeof entries) => entries.push(...value),
          recordQueueDelay: (value: typeof delays) => delays.push(...value),
        },
      }
    )
    expect(await collectQueueDepths(collector as never)).toBeGreaterThan(0)
    expect(entries.some((entry) => entry.state === "queued")).toBe(false)
    expect(entries).toContainEqual(
      expect.objectContaining({ queue: "contact.notify", state: "ready", value: 1 })
    )
    expect(delays).toContainEqual({ queue: "contact.notify", seconds: expect.any(Number) })
    expect(new Set(entries.map((entry) => entry.queue))).toEqual(
      new Set([
        "contact.notify",
        "contact.notify.dead",
        "contact.erase",
        "contact.erase.dead",
        "operations.purge",
      ])
    )
  })
})
