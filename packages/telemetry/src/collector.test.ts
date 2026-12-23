import { once } from "node:events"
import { createServer, type RequestListener } from "node:http"
import type { AddressInfo } from "node:net"

import { afterEach, describe, expect, it } from "vitest"

import { createTelemetry, FLUSH_TIMEOUT_MS, type Telemetry } from "./index.ts"

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const startCollector = async (listener: RequestListener) => {
  const server = createServer(listener)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  cleanups.push(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const setup = (otlpEndpoint: string) => {
  const lines: string[] = []
  const telemetry = createTelemetry({
    serviceName: "portfolio-example",
    serviceVersion: "1.2.3",
    serviceCommitSha: "0123456789abcdef0123456789abcdef01234567",
    environment: "test",
    logDestination: { write: (line) => void lines.push(line) },
    otlpEndpoint,
  })
  return {
    telemetry,
    entries: () => lines.map((line) => JSON.parse(line) as { event?: string; signal?: string }),
  }
}

const emit = (telemetry: Telemetry, times = 1) => {
  for (let index = 0; index < times; index++) {
    telemetry.tracer.startSpan("contact.notify").end()
    telemetry.logger.info({ event: "job.completed", queue: "contact.notify" }, "job completed")
  }
  telemetry.recordJob({ queue: "contact.notify", outcome: "notified", durationMs: 1 })
}

describe("OTLP resource", () => {
  it("identifies the version, the commit and the instance in every signal", async () => {
    const resources = new Map<string, Record<string, string>>()
    const endpoint = await startCollector((request, response) => {
      let body = ""
      request.on("data", (chunk) => (body += chunk))
      request.on("end", () => {
        const [signal] = Object.values(JSON.parse(body)) as [
          [{ resource: { attributes: { key: string; value: { stringValue: string } }[] } }],
        ]
        const { attributes } = signal[0].resource
        resources.set(
          request.url ?? "",
          Object.fromEntries(attributes.map(({ key, value }) => [key, value.stringValue]))
        )
        response.writeHead(200, { "content-type": "application/json" }).end("{}")
      })
    })
    const { telemetry } = setup(endpoint)
    emit(telemetry)
    await telemetry.shutdown()

    expect([...resources.keys()].sort()).toEqual(["/v1/logs", "/v1/metrics", "/v1/traces"])
    const [first] = resources.values()
    expect(first).toEqual({
      "service.name": "portfolio-example",
      "service.version": "1.2.3",
      "vcs.revision": "0123456789abcdef0123456789abcdef01234567",
      "service.instance.id": expect.stringMatching(/^[0-9a-f]{32}$/),
      "deployment.environment": "test",
    })
    for (const resource of resources.values()) expect(resource).toEqual(first)
  })
})

describe("bounded queues", () => {
  const startCounter = async () => {
    const received = { spans: 0, logs: 0 }
    const endpoint = await startCollector((request, response) => {
      let body = ""
      request.on("data", (chunk) => (body += chunk))
      request.on("end", () => {
        const { resourceSpans, resourceLogs } = JSON.parse(body) as {
          resourceSpans?: [{ scopeSpans: [{ spans: unknown[] }] }]
          resourceLogs?: [{ scopeLogs: [{ logRecords: unknown[] }] }]
        }
        received.spans += resourceSpans?.[0].scopeSpans[0].spans.length ?? 0
        received.logs += resourceLogs?.[0].scopeLogs[0].logRecords.length ?? 0
        response.writeHead(200, { "content-type": "application/json" }).end("{}")
      })
    })
    return { endpoint, received }
  }

  it("delivers a full queue at shutdown", async () => {
    const { endpoint, received } = await startCounter()
    const { telemetry } = setup(endpoint)
    emit(telemetry, 2_000)
    await telemetry.shutdown()
    expect(received).toEqual({ spans: 2_000, logs: 2_000 })
  })

  it("drops what does not fit instead of growing", async () => {
    const { endpoint, received } = await startCounter()
    const { telemetry } = setup(endpoint)
    emit(telemetry, 10_000)
    await telemetry.shutdown()
    // The queue and the batch that was already leaving.
    expect(received).toEqual({ spans: 2_048 + 512, logs: 2_048 + 512 })
  })
})

describe("collector that does not answer (T19)", () => {
  // Each byte restarts the idle timeout of the exporter, so only the shutdown deadline ends the wait.
  const drip: RequestListener = (request, response) => {
    request.resume()
    response.writeHead(200, { "content-type": "application/json" })
    const timer = setInterval(() => response.write(" "), 50)
    response.on("close", () => clearInterval(timer))
  }

  it("ends the shutdown at its deadline", async () => {
    const { telemetry } = setup(await startCollector(drip))
    emit(telemetry)
    const startedAt = performance.now()
    await telemetry.shutdown()
    const elapsed = performance.now() - startedAt
    expect(elapsed).toBeGreaterThan(FLUSH_TIMEOUT_MS - 50)
    expect(elapsed).toBeLessThan(FLUSH_TIMEOUT_MS + 200)
  })

  it("reports a series of failures once per signal, without the collector address", async () => {
    let healthy = false
    const endpoint = await startCollector((request, response) => {
      request.resume()
      response.writeHead(healthy ? 200 : 400).end()
    })
    const { telemetry, entries } = setup(endpoint)
    const failures = () => entries().filter(({ event }) => event === "telemetry.export-failed")
    const flush = async () => {
      emit(telemetry)
      await telemetry.forceFlush()
    }
    await flush()
    await flush()
    expect(failures().map((entry) => entry.signal)).toEqual(
      expect.arrayContaining(["traces", "metrics", "logs"])
    )
    expect(failures()).toHaveLength(3)
    expect(JSON.stringify(failures())).not.toContain("127.0.0.1")

    healthy = true
    await flush()
    healthy = false
    await flush()
    expect(failures()).toHaveLength(6)
    await telemetry.shutdown()
  })
})
