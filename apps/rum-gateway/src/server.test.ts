import { afterEach, describe, expect, it } from "vitest"

import { startCollector, type Collector } from "./testing/collector.ts"
import {
  COMMIT,
  ORIGIN,
  VERSION,
  browserTracePayloads,
  constRandom,
  metricsOf,
  metricTotals,
  request,
  startTestGateway,
  validPayload,
  validSpan,
} from "./testing/gateway.ts"

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const setup = async (options: Parameters<typeof startTestGateway>[0] = {}) => {
  const collector = await startCollector()
  cleanups.push(async () => {
    await collector.close()
  })
  const test = await startTestGateway({ collectorUrl: collector.url, ...options })
  cleanups.push(async () => {
    await test.close()
  })
  return { collector, ...test }
}

const forwardedSpans = (collector: Collector) => {
  const payloads = browserTracePayloads(collector.requests)
  expect(payloads).toHaveLength(1)
  const payload = payloads[0] as {
    resourceSpans: {
      resource: { attributes: { key: string; value: { stringValue?: string } }[] }
      scopeSpans: {
        scope: { name: string; version: string }
        spans: Record<string, unknown>[]
      }[]
    }[]
  }
  return payload
}

describe("RUM-01 valid payload", () => {
  it("accepts a valid batch, answers OTLP and forwards only the rebuilt envelope", async () => {
    const { gateway, socket, collector, metricExporter } = await setup()
    const reserved =
      "deployment-sentinel-Zelda 203.0.113.7 cookie=abc https://example.test/x?secret=1"
    const input = validPayload({
      spans: [
        validSpan("web_vitals", { route: "home_pt_br", vitalName: "CLS", vitalValue: 0.1 }),
        validSpan("js_error"),
      ],
      resourceAttributes: [
        {
          key: "deployment.environment",
          value: { stringValue: "staging" },
        },
      ],
    })
    const response = await request(socket, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
      },
      body: JSON.stringify(input),
    })
    expect(response.status).toBe(200)
    expect(JSON.parse(response.text)).toEqual({})
    expect(response.headers["content-type"]).toBe("application/json")
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.headers["set-cookie"]).toBeUndefined()
    expect(response.headers["access-control-allow-origin"]).toBeUndefined()
    expect(response.text).not.toContain("sentinel")
    expect(response.text).not.toContain("Zelda")

    const payload = forwardedSpans(collector)
    expect(payload.resourceSpans).toHaveLength(1)
    const resource = payload.resourceSpans[0]!
    expect(
      Object.fromEntries(
        resource.resource.attributes.map(({ key, value }) => [key, value.stringValue])
      )
    ).toEqual({
      "service.name": "portfolio-web",
      "service.version": VERSION,
      "service.instance.id": "b".repeat(32),
      "vcs.revision": COMMIT,
      "deployment.environment": "production",
    })
    expect(resource.scopeSpans).toHaveLength(1)
    expect(resource.scopeSpans[0]?.scope).toEqual({ name: "portfolio.web.rum", version: "1" })
    const inputSpans = (
      input as {
        resourceSpans: { scopeSpans: { spans: unknown[] }[] }[]
      }
    ).resourceSpans[0]!.scopeSpans[0]!.spans
    expect(resource.scopeSpans[0]?.spans).toEqual(inputSpans)
    const serialized = JSON.stringify(payload)
    expect(serialized).not.toContain("sentinel")
    expect(serialized).not.toContain("staging")
    expect(Object.keys(payload)).toEqual(["resourceSpans"])

    const forwardedRequest = collector.requests.find((item) => item.path === "/v1/traces")!
    expect(forwardedRequest.method).toBe("POST")
    expect(forwardedRequest.headers["content-type"]).toBe("application/json")
    expect(forwardedRequest.headers.cookie).toBeUndefined()
    expect(forwardedRequest.headers.authorization).toBeUndefined()
    expect(forwardedRequest.headers.referer).toBeUndefined()
    expect(forwardedRequest.headers["user-agent"]).toBeUndefined()
    expect(forwardedRequest.headers["x-forwarded-for"]).toBeUndefined()
    expect(forwardedRequest.headers["x-real-ip"]).toBeUndefined()
    expect(forwardedRequest.headers.forwarded).toBeUndefined()

    await gateway.telemetry.forceFlush()
    expect(metricTotals(metricExporter)["portfolio.rum.deployment_environment_replaced"]).toBe(1)
  })

  it("stamps deployment.environment from the runtime mode in production, preview and isolated", async () => {
    const cases = [
      {
        runtimeEnv: "production" as const,
        deploymentEnvironment: "production" as const,
        webOrigins: [ORIGIN],
        origin: ORIGIN,
        expected: "production",
      },
      {
        runtimeEnv: "preview" as const,
        deploymentEnvironment: "production" as const,
        webOrigins: [ORIGIN, "https://preview.alfredopetri.dev.br"],
        origin: "https://preview.alfredopetri.dev.br",
        expected: "preview",
      },
      {
        runtimeEnv: "isolated" as const,
        deploymentEnvironment: "production" as const,
        webOrigins: [ORIGIN, "https://isolated.alfredopetri.dev.br"],
        origin: "https://isolated.alfredopetri.dev.br",
        expected: "isolated",
      },
    ]
    for (const item of cases) {
      const collector = await startCollector()
      cleanups.push(async () => {
        await collector.close()
      })
      const test = await startTestGateway({
        collectorUrl: collector.url,
        overrides: {
          runtimeEnv: item.runtimeEnv,
          deploymentEnvironment: item.deploymentEnvironment,
          webOrigins: item.webOrigins,
        },
      })
      cleanups.push(async () => {
        await test.close()
      })
      const response = await request(test.socket, {
        headers: { "content-type": "application/json", origin: item.origin },
        body: JSON.stringify(validPayload()),
      })
      expect(response.status).toBe(200)
      const payload = forwardedSpans(collector)
      const attrs = payload.resourceSpans[0]!.resource.attributes
      expect(attrs).toContainEqual({
        key: "deployment.environment",
        value: { stringValue: item.expected },
      })
      expect(attrs.find((attr) => attr.key === "deployment.environment")?.value.stringValue).toBe(
        item.expected
      )
    }
  })

  it("counts deployment.environment replacement only when the reserved field was present", async () => {
    const { gateway, socket, metricExporter } = await setup()
    const without = await request(socket, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validPayload()),
    })
    expect(without.status).toBe(200)
    await gateway.telemetry.forceFlush()
    expect(
      metricTotals(metricExporter)["portfolio.rum.deployment_environment_replaced"]
    ).toBeUndefined()

    const withField = await request(socket, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        validPayload({
          resourceAttributes: [{ key: "deployment.environment", value: { intValue: "12345" } }],
        })
      ),
    })
    expect(withField.status).toBe(200)
    await gateway.telemetry.forceFlush()
    expect(metricTotals(metricExporter)["portfolio.rum.deployment_environment_replaced"]).toBe(1)
  })

  it("samples batches in the gateway according to RUM_SAMPLE_RATIO", async () => {
    const ratio = 0.5
    for (const [randomValue, expectedForwarded] of [
      [0.49, true],
      [0.5, false],
    ] as const) {
      const collector = await startCollector()
      cleanups.push(async () => {
        await collector.close()
      })
      const test = await startTestGateway({
        collectorUrl: collector.url,
        overrides: { rumSampleRatio: ratio },
        serve: { random: constRandom(randomValue) },
      })
      cleanups.push(async () => {
        await test.close()
      })
      const response = await request(test.socket, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          validPayload({
            resourceAttributes: [
              { key: "deployment.environment", value: { stringValue: "production" } },
            ],
          })
        ),
      })
      expect(response.status).toBe(200)
      await test.gateway.telemetry.forceFlush()
      expect(
        metricTotals(test.metricExporter)["portfolio.rum.deployment_environment_replaced"]
      ).toBe(1)
      expect(browserTracePayloads(collector.requests)).toHaveLength(expectedForwarded ? 1 : 0)
    }
  })

  it("accepts the local or configured contingency pair and rejects cross combinations", async () => {
    const observed = { serviceVersion: "1.2.4", vcsRevision: "f".repeat(40) }
    const localPair = { serviceVersion: VERSION, vcsRevision: COMMIT }
    const { socket, collector } = await setup({
      overrides: { acceptedVersionPairs: [localPair, observed] },
    })
    const post = (version: string, revision: string) =>
      request(socket, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validPayload({ version, revision })),
      })
    expect((await post(VERSION, COMMIT)).status).toBe(200)
    expect((await post(observed.serviceVersion, observed.vcsRevision)).status).toBe(200)
    expect((await post(VERSION, observed.vcsRevision)).status).toBe(400)
    expect((await post(observed.serviceVersion, COMMIT)).status).toBe(400)
    expect(browserTracePayloads(collector.requests)).toHaveLength(2)
  })

  it("serves health endpoints with the version and keeps the socket private to the service", async () => {
    const { socket } = await setup()
    const live = await request(socket, { method: "GET", path: "/health/live" })
    expect(live.status).toBe(200)
    expect(JSON.parse(live.text)).toEqual({ status: "ok", version: VERSION })
    expect(live.headers["cache-control"]).toBe("no-store")
    const ready = await request(socket, { method: "GET", path: "/health/ready" })
    expect(ready.status).toBe(200)
    expect(JSON.parse(ready.text)).toEqual({ status: "ok", version: VERSION })
  })

  it("exports gateway logs and spans with its own resource identity and only closed fields", async () => {
    const { gateway, socket, collector } = await setup()
    const sentinel = "telemetry-sentinel-Zelda-203.0.113.7"
    const response = await request(socket, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        validPayload({
          resourceAttributes: [{ key: "service.name", value: { stringValue: sentinel } }],
        })
      ),
    })
    expect(response.status).toBe(400)
    await gateway.telemetry.forceFlush()
    const logs = collector.requests.find((item) => item.path === "/v1/logs")
    expect(logs).toBeDefined()
    const logJson = logs!.json as {
      resourceLogs: {
        resource: { attributes: { key: string; value: { stringValue?: string } }[] }
        scopeLogs: {
          logRecords: { body?: { stringValue?: string }; attributes?: { key: string }[] }[]
        }[]
      }[]
    }
    const logResource = Object.fromEntries(
      logJson.resourceLogs[0]!.resource.attributes.map(({ key, value }) => [key, value.stringValue])
    )
    expect(logResource).toMatchObject({
      "service.name": "portfolio-rum-gateway",
      "service.version": VERSION,
      "vcs.revision": COMMIT,
      "deployment.environment": "production",
    })
    expect(logResource["service.instance.id"]).toMatch(/^[0-9a-f]{32}$/)
    const records = logJson.resourceLogs[0]!.scopeLogs.flatMap((scope) => scope.logRecords)
    expect(records.length).toBeGreaterThan(0)
    const allowed = new Set([
      "http_method",
      "http_route",
      "status_code",
      "duration_ms",
      "signal",
      "event",
    ])
    for (const record of records) {
      expect(record.body?.stringValue).toBe("http.request")
      for (const attribute of record.attributes ?? []) {
        expect(allowed.has(attribute.key)).toBe(true)
      }
    }
    expect(JSON.stringify(logs)).not.toContain(sentinel)
    const traces = collector.requests.find((item) => item.path === "/v1/traces")
    expect(traces).toBeDefined()
    expect(traces!.text).toContain("portfolio-rum-gateway")
    expect(traces!.text).not.toContain(sentinel)
  })

  it("starts the gateway span at the real request start and matches the metric duration", async () => {
    const collector = await startCollector((_req, res, body) => {
      if (body.includes("portfolio-web")) {
        setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end("{}"), 150)
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end("{}")
      }
    })
    cleanups.push(async () => {
      await collector.close()
    })
    const test = await startTestGateway({ collectorUrl: collector.url })
    cleanups.push(async () => {
      await test.close()
    })
    const started = Date.now()
    const response = await request(test.socket, {
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify(validPayload()),
    })
    expect(response.status).toBe(200)
    expect(Date.now() - started).toBeGreaterThanOrEqual(100)
    await test.gateway.telemetry.forceFlush()

    const metric = metricsOf(test.metricExporter).find(
      (item) => item.descriptor.name === "http.server.request.duration"
    )
    const point = (
      metric?.dataPoints as unknown as
        | { attributes?: Record<string, unknown>; value?: { sum?: number } }[]
        | undefined
    )?.find((item) => item.attributes?.["http.route"] === "/rum/v1/traces")
    const metricSum = point?.value?.sum
    expect(metricSum).toBeGreaterThan(100)

    type TracePayload = {
      resourceSpans: {
        resource: { attributes: { key: string; value: { stringValue?: string } }[] }
        scopeSpans: { spans: Record<string, unknown>[] }[]
      }[]
    }
    const spans = collector.requests
      .filter((item) => item.path === "/v1/traces")
      .flatMap((item) => {
        const payload = item.json as TracePayload | undefined
        if (!payload) return []
        const resource = payload.resourceSpans[0]?.resource.attributes
        const isGateway =
          resource?.some(
            (attr) =>
              attr.key === "service.name" && attr.value.stringValue === "portfolio-rum-gateway"
          ) ?? false
        if (!isGateway) return []
        return payload.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans))
      })
    const span = spans.find((item) => item.name === "HTTP POST")
    expect(span).toBeDefined()
    const startNs = BigInt(String(span!.startTimeUnixNano))
    const endNs = BigInt(String(span!.endTimeUnixNano))
    const spanDurationMs = Number(endNs - startNs) / 1_000_000
    expect(spanDurationMs).toBeGreaterThan(100)
    expect(Math.abs(spanDurationMs - metricSum!)).toBeLessThan(50)
    const startMs = Number(startNs) / 1_000_000
    expect(startMs).toBeGreaterThan(started - 1_000)
    expect(startMs).toBeLessThan(started + 100)
  })
})
