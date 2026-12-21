import { readFileSync } from "node:fs"

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base"
import { describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"

import { setupTestWorker } from "../../test/test-worker.ts"
import { createNotifyHandler, type NotifyJobData } from "./notify-contact-message.ts"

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
  const lines: string[] = []
  const harness = setupTestWorker(
    {
      telemetry: {
        spanExporter,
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
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", listener)
    }
  })
})
