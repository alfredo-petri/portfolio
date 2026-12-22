import { describe, expect, it } from "vitest"

import { createTelemetry } from "@portfolio/telemetry"

import { createAuthLogger, runWithAuthTrace } from "./logger.ts"

describe("Better Auth logger", () => {
  it("routes to Pino with trace_id and never logs messages, emails or secrets", () => {
    const lines: string[] = []
    const telemetry = createTelemetry({
      serviceName: "example",
      serviceVersion: "0.0.0",
      environment: "test",
      logLevel: "info",
      logDestination: { write: (line: string) => void lines.push(line) },
    })
    const logger = createAuthLogger(telemetry)
    runWithAuthTrace({ trace_id: "a".repeat(32), span_id: "b".repeat(16) }, () => {
      logger.log("error", "Bearer secret-token user@example.com cookie=abc")
    })
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>
    expect(entry.event).toBe("auth.log")
    expect(entry.trace_id).toBe("a".repeat(32))
    expect(entry.span_id).toBe("b".repeat(16))
    expect(lines.join("\n")).not.toMatch(/secret-token|user@example\.com|cookie=abc/)
  })
})
