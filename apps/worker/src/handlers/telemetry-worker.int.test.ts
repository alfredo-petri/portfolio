import { readFileSync } from "node:fs"

import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs"
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace"
import { describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"

import { setupTestWorker } from "../../test/test-worker.ts"
import { createNotifyHandler, type NotifyJobData } from "./notify-contact-message.ts"
import { createPurgeOperationsHandler } from "./purge-operations.ts"

const manifestVersion = (
  JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8")) as {
    version: string
  }
).version
const TRACE_ID = "c".repeat(32)
const TRACEPARENT = `00-${TRACE_ID}-${"d".repeat(16)}-01`
const IP = "203.0.113.9"

describe("worker telemetry (CA19, CA20)", () => {
  const spanExporter = new InMemorySpanExporter()
  const logExporter = new InMemoryLogRecordExporter()
  const lines: string[] = []
  const harness = setupTestWorker(
    {
      telemetry: {
        spanExporter,
        logExporter,
        logDestination: { write: (line: string) => void lines.push(line) },
        logLevel: "info",
      },
    },
    { serviceVersion: manifestVersion }
  )

  it("keeps the POST trace in the worker span and logs without PII or IP", async () => {
    const messageId = await harness.submitMessage("en", undefined, TRACEPARENT)

    const result = await harness.runNext<NotifyJobData>(
      QUEUES.contactNotify,
      createNotifyHandler(harness.context)
    )

    expect(result).toEqual({ outcome: "notified" })
    await harness.context.telemetry.forceFlush()
    const spans = spanExporter.getFinishedSpans()
    const workerSpan = spans.find((span) => span.name === "contact.notify")
    expect(workerSpan?.spanContext().traceId).toBe(TRACE_ID)
    expect(workerSpan?.resource.attributes["service.version"]).toBe(manifestVersion)
    const spanJson = JSON.stringify({
      attributes: workerSpan?.attributes,
      resource: workerSpan?.resource.attributes,
    })
    expect(spanJson).not.toMatch(
      new RegExp(
        `Example Person|person@example\\.com|Hello, I would|${IP}|client\\.address|network\\.peer\\.address`
      )
    )

    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    const jobLog = parsed.find((entry) => entry.event === "job.completed")
    expect(jobLog?.trace_id).toBe(TRACE_ID)
    expect(jobLog?.["service.version"]).toBe(manifestVersion)
    expect(lines.join("\n")).not.toMatch(
      new RegExp(`Example Person|person@example\\.com|Hello, I would|${messageId}`)
    )
    const [exportedLog] = logExporter.getFinishedLogRecords()
    expect(exportedLog).toMatchObject({
      eventName: "job.completed",
      attributes: { queue: QUEUES.contactNotify, outcome: "notified" },
      spanContext: { traceId: TRACE_ID, spanId: workerSpan?.spanContext().spanId },
    })
    expect(exportedLog?.resource.attributes["service.version"]).toBe(manifestVersion)
  })

  it("correlates purge completion and failure logs with spans without leaking errors", async () => {
    await harness.context.boss.send(QUEUES.operationsPurge, {})
    const outcome = await harness.runNext<NotifyJobData>(
      QUEUES.operationsPurge,
      createPurgeOperationsHandler(harness.context)
    )
    expect(outcome).toEqual({ outcome: expect.any(Number) })
    await harness.context.telemetry.forceFlush()
    const purgeSpan = spanExporter
      .getFinishedSpans()
      .find((span) => span.name === "operations.purge")
    expect(purgeSpan).toBeDefined()
    const purgeLog = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.event === "job.completed" && entry.queue === QUEUES.operationsPurge)
    expect(purgeLog?.trace_id).toBe(purgeSpan?.spanContext().traceId)
    expect(purgeLog?.span_id).toBe(purgeSpan?.spanContext().spanId)

    const failing = {
      telemetry: harness.context.telemetry,
      clock: harness.context.clock,
      db: {
        delete: () => {
          throw new Error("synthetic purge failure secret")
        },
      },
    } as never
    await expect(createPurgeOperationsHandler(failing)()).rejects.toMatchObject({
      name: "Error",
      message: "job failed",
    })
    const failedLog = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.event === "job.failed" && entry.queue === QUEUES.operationsPurge)
    expect(failedLog?.trace_id).toMatch(/^[0-9a-f]{32}$/)
    expect(failedLog?.span_id).toMatch(/^[0-9a-f]{16}$/)
    expect(lines.join("\n")).not.toContain("synthetic purge failure secret")
  })
})

describe("worker with an unavailable OTLP collector (CA25)", () => {
  const harness = setupTestWorker(
    { telemetry: { logLevel: "silent" } },
    { serviceVersion: manifestVersion, otelEndpoint: "http://127.0.0.1:1" }
  )

  it("processes the job without unhandled rejections", async () => {
    const unhandled: unknown[] = []
    const listener = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", listener)
    try {
      await harness.submitMessage()
      const result = await harness.runNext<NotifyJobData>(
        QUEUES.contactNotify,
        createNotifyHandler(harness.context)
      )
      expect(result).toEqual({ outcome: "notified" })
      const flushStarted = performance.now()
      await harness.context.telemetry.forceFlush()
      expect(performance.now() - flushStarted).toBeLessThan(1_500)
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", listener)
    }
  })
})
