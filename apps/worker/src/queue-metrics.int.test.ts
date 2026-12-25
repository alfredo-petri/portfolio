import { InMemoryMetricExporter, AggregationTemporality } from "@opentelemetry/sdk-metrics"
import { describe, expect, it } from "vitest"

import { setupTestWorker } from "../test/test-worker.ts"
import { collectQueueDelays, collectQueueDepths } from "./queue-metrics.ts"

describe("collectQueueDepths with real pg-boss (low cardinality)", () => {
  const harness = setupTestWorker()

  it("reads real queue fields including ready and never emits overlapping queued state", async () => {
    await harness.submitMessage()
    const entries: { queue: string; state: string; value: number }[] = []
    const collector = Object.assign(
      Object.create(Object.getPrototypeOf(harness.context)),
      harness.context,
      {
        telemetry: { recordQueueDepth: (value: typeof entries) => entries.push(...value) },
      }
    )
    expect(await collectQueueDepths(collector as never)).toBeGreaterThan(0)
    expect(entries.some((entry) => entry.state === "queued")).toBe(false)
    expect(entries).toContainEqual(
      expect.objectContaining({ queue: "contact.notify", state: "ready", value: 1 })
    )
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

describe("collectQueueDelays with real pg-boss", () => {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
  const harness = setupTestWorker({ telemetry: { metricExporter: exporter } })

  const exported = async (): Promise<Record<string, unknown>> => {
    exporter.reset()
    await harness.context.telemetry.forceFlush()
    const gauge = exporter
      .getMetrics()
      .flatMap(({ scopeMetrics }) => scopeMetrics)
      .flatMap(({ metrics }) => metrics)
      .find(({ descriptor }) => descriptor.name === "portfolio.queue.ready_oldest")
    return Object.fromEntries(
      (gauge?.dataPoints ?? []).map(({ attributes, value }) => [
        attributes["messaging.destination.name"],
        value,
      ])
    )
  }
  const age = (queue: string, change: string) =>
    harness.database.pool.query(`update pgboss.job set ${change} where name = $1`, [queue])

  it("exports the age of the oldest job ready to run, only for queues with a consumer", async () => {
    await collectQueueDelays(harness.context)
    expect(await exported()).toEqual({
      "contact.notify": 0,
      "contact.erase": 0,
      "operations.purge": 0,
    })

    await harness.submitMessage()
    const late = "now() - interval '305 s'"
    await age("contact.notify", `created_on = ${late}, start_after = ${late}`)
    await harness.context.boss.send("contact.erase.dead", { operationId: "old" })
    await age("contact.erase.dead", "created_on = now() - interval '10 days'")
    await collectQueueDelays(harness.context)
    const delays = await exported()
    expect(delays["contact.notify"]).toBeGreaterThan(300)
    expect(delays["contact.notify"]).toBeLessThan(400)
    expect(delays).not.toHaveProperty(["contact.erase.dead"])

    // A retry counts from when it could run again, not from its creation.
    await age("contact.notify", "start_after = now() + interval '1 min'")
    await collectQueueDelays(harness.context)
    expect((await exported())["contact.notify"]).toBe(0)
  })

  it("stops exporting instead of repeating an old value when the query fails", async () => {
    await collectQueueDelays(harness.context)
    expect(await exported()).toHaveProperty(["contact.notify"])
    const broken = Object.assign(Object.create(harness.context), harness.context, {
      pool: { query: () => Promise.reject(new Error("no connection")) },
    })
    await expect(collectQueueDelays(broken)).rejects.toThrow("no connection")
    expect(await exported()).toEqual({})
  })
})
