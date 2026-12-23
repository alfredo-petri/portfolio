import { once } from "node:events"
import { createServer } from "node:http"

import { afterEach, describe, expect, it } from "vitest"

import { createTelemetry } from "@portfolio/telemetry"

import { loadApiConfig } from "../config.ts"

const SECRET = "test-secret-with-at-least-32-characters-long"

describe("OTLP endpoint from the environment to the collector", () => {
  const paths: string[] = []
  const collector = createServer((request, response) => {
    paths.push(request.url ?? "")
    request.resume()
    response.writeHead(200, { "content-type": "application/json" }).end("{}")
  })

  afterEach(() => {
    paths.length = 0
    collector.closeAllConnections()
    collector.close()
  })

  it.each(["", "/", "/base/"])("exports to the signal paths with the suffix %j", async (suffix) => {
    collector.listen(0, "127.0.0.1")
    await once(collector, "listening")
    const address = collector.address()
    if (typeof address !== "object" || !address) throw new Error("The collector needs a port")
    const config = loadApiConfig({
      DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/portfolio",
      PORTFOLIO_ORGANIZATION_ID: "0190d5a0-0000-7000-8000-00000000a0b1",
      OPERATION_HASH_SECRET: SECRET,
      BETTER_AUTH_SECRET: SECRET,
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
      WEB_ORIGINS: "http://127.0.0.1:4321",
      SERVICE_VERSION: "0.0.0-test",
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}${suffix}`,
    })
    const telemetry = createTelemetry({
      serviceName: "portfolio-api",
      serviceVersion: config.serviceVersion,
      environment: "test",
      logDestination: { write: () => {} },
      ...(config.otelEndpoint ? { otlpEndpoint: config.otelEndpoint } : {}),
    })
    telemetry.tracer.startSpan("example").end()
    telemetry.logger.info({ event: "http.request" }, "request completed")
    telemetry.recordJob({ queue: "contact.notify", outcome: "notified", durationMs: 1 })
    await telemetry.shutdown()

    const base = suffix === "/base/" ? "/base" : ""
    expect([...new Set(paths)].sort()).toEqual([
      `${base}/v1/logs`,
      `${base}/v1/metrics`,
      `${base}/v1/traces`,
    ])
  })
})
