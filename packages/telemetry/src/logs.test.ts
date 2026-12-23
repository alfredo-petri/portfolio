import { SeverityNumber } from "@opentelemetry/api"
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs"
import { describe, expect, it } from "vitest"

import { createTelemetry, runSpan } from "./index.ts"

const setup = () => {
  const logExporter = new InMemoryLogRecordExporter()
  const lines: string[] = []
  const telemetry = createTelemetry({
    serviceName: "portfolio-example",
    serviceVersion: "1.2.3",
    environment: "preview",
    logDestination: { write: (line) => void lines.push(line) },
    logExporter,
  })
  const exported = async () => {
    await telemetry.forceFlush()
    return logExporter.getFinishedLogRecords()
  }
  return { telemetry, lines, exported }
}

describe("log export (T09, D-044)", () => {
  it("exports the listed fields correlated with the trace and the version", async () => {
    const { telemetry, exported } = setup()
    const { traceId, spanId } = await runSpan(
      telemetry,
      { name: "contact.notify" },
      async (span) => {
        const spanContext = span.spanContext()
        telemetry.logger
          .child({ trace_id: spanContext.traceId, span_id: spanContext.spanId })
          .error(
            { event: "job.failed", queue: "contact.notify", error_name: "TypeError" },
            "job failed"
          )
        return spanContext
      }
    )

    const [record] = await exported()
    expect(record).toMatchObject({
      eventName: "job.failed",
      body: "job.failed",
      severityNumber: SeverityNumber.ERROR,
      severityText: "error",
      attributes: { queue: "contact.notify", error_name: "TypeError" },
      spanContext: { traceId, spanId },
    })
    expect(record?.resource.attributes).toMatchObject({
      "service.name": "portfolio-example",
      "service.version": "1.2.3",
      "deployment.environment": "preview",
    })
  })

  it("keeps free text, unlisted fields and addresses out of the export", async () => {
    const { telemetry, exported } = setup()
    telemetry.logger.info(
      {
        event: "http.request",
        http_route: "/v1/admin/operations/0190d5a0-0000-7000-8000-00000000a0b1",
        status_code: 200,
        reason: "person@example.com",
        outcome: "203.0.113.7",
        email: "person@example.com",
        remoteAddress: "203.0.113.7",
        req: { headers: { cookie: "session=synthetic", "x-forwarded-for": "203.0.113.7" } },
        err: new Error("Zelda Unique"),
      },
      "Zelda Unique sent ?token=synthetic"
    )
    telemetry.logger.warn("Server listening at http://203.0.113.7:4000")
    telemetry.logger.info({ event: "Zelda Unique" })

    const records = (await exported()).map(({ eventName, body, attributes }) => ({
      eventName,
      body,
      attributes,
    }))
    const unlisted = { eventName: "unlisted", body: "unlisted", attributes: {} }
    expect(records).toEqual([
      { eventName: "http.request", body: "http.request", attributes: { status_code: 200 } },
      unlisted,
      unlisted,
    ])
  })

  it("exports the counts of erasure recovery without IDs", async () => {
    const { telemetry, exported } = setup()
    telemetry.logger.warn({ event: "contact.erase-requeued", requeued: 2 }, "requeued")
    telemetry.logger.error({ event: "contact.erase-exhausted", exhausted: 1 }, "exhausted")
    const records = (await exported()).map(({ eventName, attributes }) => ({
      eventName,
      attributes,
    }))
    expect(records).toEqual([
      { eventName: "contact.erase-requeued", attributes: { requeued: 2 } },
      { eventName: "contact.erase-exhausted", attributes: { exhausted: 1 } },
    ])
  })

  it("keeps the message in the local copy", () => {
    const { telemetry, lines } = setup()
    telemetry.logger.info({ event: "http.request" }, "request completed")
    expect(JSON.parse(lines[0]!)).toMatchObject({
      event: "http.request",
      msg: "request completed",
    })
  })

  it("exports an entry whose trace is unknown without inventing one", async () => {
    const { telemetry, exported } = setup()
    telemetry.logger.warn({ event: "auth.log", trace_id: "none", span_id: "none" }, "auth")
    expect((await exported())[0]?.spanContext).toBeUndefined()
  })
})
