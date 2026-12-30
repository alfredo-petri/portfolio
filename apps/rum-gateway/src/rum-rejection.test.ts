import { afterEach, describe, expect, it } from "vitest"

import { startCollector, type Collector } from "./testing/collector.ts"
import {
  ORIGIN,
  browserTracePayloads,
  metricTotals,
  parseRawBody,
  parseRawStatus,
  rawExchange,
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

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

const rawFrom = (lines: string[], body: string | Buffer): string =>
  `${lines.join("\r\n")}\r\n\r\n${Buffer.isBuffer(body) ? body.toString("latin1") : body}`

const expectRejectedGeneric = async (response: { status: number; text: string }, status = 400) => {
  expect(response.status).toBe(status)
  expect(JSON.parse(response.text)).toEqual({
    error: {
      code:
        status === 413
          ? "payload_too_large"
          : status === 403
            ? "origin_not_allowed"
            : status === 405
              ? "method_not_allowed"
              : status === 415
                ? "unsupported_media_type"
                : "invalid_request",
    },
  })
}

const expectNoLeak = async (collector: Collector, lines: string[], sentinel: string) => {
  expect(lines.join("\n")).not.toContain(sentinel)
  for (const request of collector.requests) {
    expect(request.text).not.toContain(sentinel)
    expect(JSON.stringify(request.headers)).not.toContain(sentinel)
  }
}

describe("RUM-02 malformed JSON and hostile JSON", () => {
  it("rejects a valid payload prefixed by a UTF-8 BOM with generic 400 and no export", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const body = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify(validPayload())),
    ])
    const response = await request(socket, {
      headers: { "content-type": "application/json" },
      body,
    })
    await expectRejectedGeneric(response)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    await gateway.telemetry.forceFlush()
    expect(lines.join("\n")).not.toContain("portfolio-web")
    for (const forwarded of collector.requests) {
      expect(forwarded.text).not.toContain("portfolio-web")
    }
  })

  it("rejects malformed, duplicated, extreme, deep and invalid Unicode bodies without echoing", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = "malformed-sentinel-Zelda"
    const bodies: (string | Buffer)[] = [
      `not json ${sentinel}`,
      "",
      `{"resourceSpans":[],"resourceSpans":[],"${sentinel}":1}`,
      `{"__proto__":{"${sentinel}":true}}`,
      `{"resourceSpans":NaN,"${sentinel}":1}`,
      `{"resourceSpans":1e400,"${sentinel}":1}`,
      `${"[".repeat(80)}"${sentinel}"${"]".repeat(80)}`,
      `{"resourceSpans":"${sentinel}"} trailing`,
      `{"${sentinel}":"\\ud800"}`,
      Buffer.concat([Buffer.from(`{"${sentinel}":1}`), Buffer.from([0xff])]),
      `{"${sentinel}":01}`,
    ]
    for (const body of bodies) {
      const response = await request(socket, {
        headers: { "content-type": "application/json" },
        body,
      })
      await expectRejectedGeneric(response)
      expect(response.text).not.toContain(sentinel)
      expect(response.headers["cache-control"]).toBe("no-store")
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    await gateway.telemetry.forceFlush()
    await expectNoLeak(collector, lines, sentinel)
  })
})

describe("RUM-03 attributes and structural fields outside the closed envelope", () => {
  it.each([
    "schemaUrl",
    "droppedAttributesCount",
    "flags",
    "parentSpanId",
    "traceState",
    "status",
    "events",
    "links",
  ])("rejects span structural field %s with generic 400 and no echo", async (field) => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = `structural-${field}-sentinel`
    const payload = clone(validPayload())
    const span = (payload as any).resourceSpans[0].scopeSpans[0].spans[0]
    span[field] = sentinel
    const response = await request(socket, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    await expectRejectedGeneric(response)
    expect(response.text).not.toContain(sentinel)
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    await gateway.telemetry.forceFlush()
    await expectNoLeak(collector, lines, sentinel)
  })

  it("rejects extra structural keys at every envelope level and unknown attributes", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = "envelope-sentinel"
    const cases: Record<string, unknown>[] = []
    const top = clone(validPayload()) as Record<string, unknown>
    top.schemaUrl = sentinel
    cases.push(top)
    const resourceSpan = clone(validPayload()) as any
    resourceSpan.resourceSpans[0].schemaUrl = sentinel
    cases.push(resourceSpan)
    const resource = clone(validPayload()) as any
    resource.resourceSpans[0].resource.droppedAttributesCount = 1
    cases.push(resource)
    const scope = clone(validPayload()) as any
    scope.resourceSpans[0].scopeSpans[0].scope.schemaUrl = sentinel
    cases.push(scope)
    const unknownResourceAttr = validPayload({
      resourceAttributes: [{ key: `${sentinel}.attr`, value: { stringValue: sentinel } }],
    })
    cases.push(unknownResourceAttr)
    const unknownSpanAttr = validPayload({
      spans: [
        validSpan("web_vitals", {
          extraAttributes: [{ key: `${sentinel}.span`, value: { stringValue: sentinel } }],
        }),
      ],
    })
    cases.push(unknownSpanAttr)
    const duplicateResource = clone(validPayload()) as any
    duplicateResource.resourceSpans[0].resource.attributes.push({
      key: "service.name",
      value: { stringValue: "portfolio-web" },
    })
    cases.push(duplicateResource)
    const duplicateSpan = clone(validPayload()) as any
    duplicateSpan.resourceSpans[0].scopeSpans[0].spans[0].attributes.push({
      key: "page.route",
      value: { stringValue: "home_en" },
    })
    cases.push(duplicateSpan)
    const resourceMetrics = validPayload()
    cases.push({ ...resourceMetrics, resourceMetrics: [] })
    cases.push({ ...resourceMetrics, resourceLogs: [] })

    for (const payload of cases) {
      const response = await request(socket, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
      await expectRejectedGeneric(response)
      expect(response.text).not.toContain(sentinel)
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    await gateway.telemetry.forceFlush()
    await expectNoLeak(collector, lines, sentinel)
  })

  it("rejects an invalid service.name in place and an invalid scope name or version without exporting", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = "scope-service-sentinel"
    const wrongScopeName = clone(validPayload()) as any
    wrongScopeName.resourceSpans[0].scopeSpans[0].scope.name = sentinel
    const wrongScopeVersion = clone(validPayload()) as any
    wrongScopeVersion.resourceSpans[0].scopeSpans[0].scope.version = "2"
    for (const payload of [
      validPayload({ serviceName: sentinel }),
      wrongScopeName,
      wrongScopeVersion,
    ]) {
      const response = await request(socket, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
      await expectRejectedGeneric(response)
      expect(response.text).not.toContain(sentinel)
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    await gateway.telemetry.forceFlush()
    await expectNoLeak(collector, lines, sentinel)
  })

  it("accepts deployment.environment with any value or type, replaces and counts it, never exports it", async () => {
    const { gateway, socket, collector, lines, metricExporter } = await setup()
    const sentinel = "reserved-sentinel-Zelda-cookie=abc-203.0.113.7"
    const variants: unknown[] = [
      { stringValue: sentinel },
      { intValue: "999999999999999999999" },
      { boolValue: true },
      { arrayValue: { values: [{ stringValue: sentinel }] } },
      { kvlistValue: { values: [] } },
      { bytesValue: "AAAA" },
      null,
      sentinel,
      { arbitrary: sentinel },
    ]
    for (const variant of variants) {
      const response = await request(socket, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          validPayload({
            resourceAttributes: [{ key: "deployment.environment", value: variant }],
          })
        ),
      })
      expect(response.status).toBe(200)
      expect(response.text).not.toContain(sentinel)
    }
    const payloads = browserTracePayloads(collector.requests)
    expect(payloads).toHaveLength(variants.length)
    for (const payload of payloads) {
      const attrs = (payload as any).resourceSpans[0].resource.attributes as {
        key: string
        value: { stringValue?: string }
      }[]
      expect(attrs).toContainEqual({
        key: "deployment.environment",
        value: { stringValue: "production" },
      })
      expect(JSON.stringify(payload)).not.toContain(sentinel)
    }
    await gateway.telemetry.forceFlush()
    expect(metricTotals(metricExporter)["portfolio.rum.deployment_environment_replaced"]).toBe(
      variants.length
    )
    await expectNoLeak(collector, lines, sentinel)
  })
})

describe("RUM-04 and RUM-04b types, values, limits and descriptor SHA", () => {
  it("accepts boundaries and optional fingerprint, and rejects values or types outside the closed contract", async () => {
    const { socket, collector } = await setup()
    const accepted = [
      validPayload({
        spans: [
          validSpan("web_vitals", { vitalName: "LCP", vitalValue: 0 }),
          validSpan("web_vitals", { vitalName: "INP", vitalValue: 600_000 }),
          validSpan("web_vitals", {
            vitalName: "CLS",
            vitalValue: 1,
            spanId: "1".repeat(16),
          }),
        ],
      }),
      validPayload({
        spans: [
          validSpan("js_error", {
            spanId: "2".repeat(16),
            extraAttributes: [],
          }),
        ],
      }),
    ]
    // Remove error.fingerprint for the js_error acceptance case.
    const jsError = accepted[1] as any
    jsError.resourceSpans[0].scopeSpans[0].spans[0].attributes =
      jsError.resourceSpans[0].scopeSpans[0].spans[0].attributes.slice(0, 2)
    for (const payload of accepted) {
      const response = await request(socket, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
      expect(response.status).toBe(200)
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(2)

    const rejected: Record<string, unknown>[] = []
    const mutateSpan = (change: Partial<Record<string, unknown>>) => {
      const payload = clone(validPayload()) as any
      Object.assign(payload.resourceSpans[0].scopeSpans[0].spans[0], change)
      rejected.push(payload)
    }
    mutateSpan({ name: "unknown" })
    mutateSpan({ kind: 2 })
    mutateSpan({ kind: "1" })
    mutateSpan({ traceId: "0".repeat(32) })
    mutateSpan({ traceId: "C".repeat(32) })
    mutateSpan({ traceId: "c".repeat(31) })
    mutateSpan({ spanId: "0".repeat(16) })
    mutateSpan({ spanId: "d".repeat(15) })
    mutateSpan({ startTimeUnixNano: -1 })
    mutateSpan({ startTimeUnixNano: "1.5" })
    mutateSpan({ startTimeUnixNano: "18446744073709551616" })
    mutateSpan({
      startTimeUnixNano: "1700000000001000000",
      endTimeUnixNano: "1700000000000000000",
    })
    const vital = (change: Partial<Parameters<typeof validSpan>[1]>) =>
      validPayload({ spans: [validSpan("web_vitals", change)] })
    rejected.push(vital({ route: "/?token=secret" }))
    rejected.push(vital({ route: "home" }))
    rejected.push(vital({ vitalName: "FCP" }))
    rejected.push(vital({ rating: "great" }))
    rejected.push(vital({ vitalName: "LCP", vitalValue: -1 }))
    rejected.push(vital({ vitalName: "LCP", vitalValue: 600_001 }))
    rejected.push(vital({ vitalName: "CLS", vitalValue: 1.01 }))
    rejected.push(vital({ vitalName: "CLS", vitalValue: -0.01 }))
    rejected.push(validPayload({ spans: [validSpan("js_error", { errorType: "other" })] }))
    rejected.push(validPayload({ spans: [validSpan("js_error", { fingerprint: "f".repeat(63) })] }))
    const wrongType = clone(validPayload()) as any
    wrongType.resourceSpans[0].scopeSpans[0].spans[0].attributes[2].value = { intValue: "5" }
    rejected.push(wrongType)
    const missingAttr = clone(validPayload()) as any
    missingAttr.resourceSpans[0].scopeSpans[0].spans[0].attributes.pop()
    rejected.push(missingAttr)
    rejected.push(validPayload({ version: `${"1.2.3"}+sha`, revision: "a".repeat(40) }))
    rejected.push(validPayload({ version: "1.2.3+local" }))
    rejected.push(validPayload({ version: "1.2.4" }))
    rejected.push(validPayload({ revision: "a".repeat(39) }))
    rejected.push(validPayload({ revision: "A".repeat(40) }))
    rejected.push(validPayload({ instanceId: "b".repeat(31) }))
    rejected.push(validPayload({ instanceId: "B".repeat(32) }))

    for (const payload of rejected) {
      const response = await request(socket, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
      await expectRejectedGeneric(response)
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(2)
  })

  it("rejects raw paths, slugs, searches, filters and unknown routes in both span types without echo, log or export", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const cases = [
      {
        route: "/pt-br/blog/artigo-sentinela",
        fragments: [
          "/pt-br/blog/artigo-sentinela",
          "pt-br/blog/artigo-sentinela",
          "artigo-sentinela",
        ],
      },
      {
        route: "blog_post_pt_br/artigo-sentinela",
        fragments: ["blog_post_pt_br/artigo-sentinela", "artigo-sentinela"],
      },
      { route: "artigo-sentinela", fragments: ["artigo-sentinela"] },
      {
        route: "blog_pt_br?q=busca-sentinela",
        fragments: ["blog_pt_br?q=busca-sentinela", "busca-sentinela", "q=busca-sentinela"],
      },
      {
        route: "projects_en?filter=filtro-sentinela",
        fragments: [
          "projects_en?filter=filtro-sentinela",
          "filtro-sentinela",
          "filter=filtro-sentinela",
        ],
      },
      { route: "unknown-route-sentinela", fragments: ["unknown-route-sentinela"] },
    ]
    for (const { route, fragments } of cases) {
      for (const payload of [
        validPayload({ spans: [validSpan("web_vitals", { route })] }),
        validPayload({ spans: [validSpan("js_error", { route })] }),
      ]) {
        const response = await request(socket, {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        })
        await expectRejectedGeneric(response)
        expect(response.headers["cache-control"]).toBe("no-store")
        for (const fragment of fragments) {
          expect(response.text).not.toContain(fragment)
          expect(JSON.stringify(response.headers)).not.toContain(fragment)
        }
      }
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    await gateway.telemetry.forceFlush()
    for (const { fragments } of cases) {
      for (const fragment of fragments) await expectNoLeak(collector, lines, fragment)
    }
  })

  it.each([
    {
      name: "an earlier invalid attribute",
      expectedStatus: 400,
      payload: () =>
        validPayload({
          resourceAttributes: [
            { key: "service.version", value: { intValue: "1" } },
            {
              key: "deployment.environment",
              value: { stringValue: "staging-sentinel-Zelda" },
            },
          ],
        }),
    },
    {
      name: "65 spans",
      expectedStatus: 413,
      payload: () =>
        validPayload({
          spans: Array.from({ length: 65 }, (_, index) =>
            validSpan("web_vitals", {
              spanId: (index + 1).toString(16).padStart(16, "0"),
            })
          ),
          resourceAttributes: [
            {
              key: "deployment.environment",
              value: { stringValue: "staging-sentinel-Zelda" },
            },
          ],
        }),
    },
  ])("counts deployment.environment replacement before rejecting $name", async (testCase) => {
    const { gateway, socket, collector, lines, metricExporter } = await setup()
    const response = await request(socket, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(testCase.payload()),
    })
    await expectRejectedGeneric(response, testCase.expectedStatus)
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    await gateway.telemetry.forceFlush()
    expect(metricTotals(metricExporter)["portfolio.rum.deployment_environment_replaced"]).toBe(1)
    await expectNoLeak(collector, lines, "staging-sentinel-Zelda")
  })

  it("accepts 64 spans and answers 413 for 65 spans", async () => {
    const { socket, collector } = await setup()
    const spans64 = Array.from({ length: 64 }, (_, index) =>
      validSpan("web_vitals", { spanId: (index + 1).toString(16).padStart(16, "0") })
    )
    const ok = await request(socket, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validPayload({ spans: spans64 })),
    })
    expect(ok.status).toBe(200)
    const spans65 = [...spans64, validSpan("web_vitals", { spanId: "9".repeat(16) })]
    const tooMany = await request(socket, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validPayload({ spans: spans65 })),
    })
    await expectRejectedGeneric(tooMany, 413)
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)
  })
})

describe("timestamp window around the gateway clock", () => {
  it("accepts the four borders and rejects 0, max uint64 and a mixed invalid batch without forwarding", async () => {
    const nowMs = 1_700_000_000_000
    const nowNs = BigInt(nowMs) * 1_000_000n
    const past = 24n * 60n * 60n * 1_000_000_000n
    const future = 5n * 60n * 1_000_000_000n
    const { socket, collector } = await setup({ serve: { now: () => nowMs } })
    const post = (spans: Record<string, unknown>[]) =>
      request(socket, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validPayload({ spans })),
      })
    const spanAt = (start: bigint, end: bigint, spanId: string) =>
      validSpan("web_vitals", {
        spanId,
        startTimeUnixNano: start.toString(),
        endTimeUnixNano: end.toString(),
      })
    expect((await post([spanAt(nowNs - past, nowNs, "1".repeat(16))])).status).toBe(200)
    expect((await post([spanAt(nowNs, nowNs + future, "2".repeat(16))])).status).toBe(200)
    expect((await post([spanAt(nowNs, nowNs, "3".repeat(16))])).status).toBe(200)
    const rejected = [
      [spanAt(nowNs - past - 1n, nowNs, "4".repeat(16))],
      [spanAt(nowNs, nowNs + future + 1n, "5".repeat(16))],
      [spanAt(nowNs + 1n, nowNs, "6".repeat(16))],
      [spanAt(0n, 0n, "7".repeat(16))],
      [spanAt((1n << 64n) - 1n, (1n << 64n) - 1n, "8".repeat(16))],
      [
        spanAt(nowNs, nowNs, "9".repeat(16)),
        spanAt(nowNs + future + 1n, nowNs + future + 2n, "a".repeat(16)),
      ],
    ]
    for (const spans of rejected) {
      await expectRejectedGeneric(await post(spans))
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(3)
  })
})

describe("RUM-05 PII in every allowed string field", () => {
  it("rejects addresses, cookies, URLs, e-mails and names with generic 400 and leaks nothing", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const piiValues = [
      "203.0.113.7",
      "2001:db8::1",
      "cookie=session-sentinel",
      "Zelda Unique",
      "https://example.test/?q=secret",
      "user@example.com",
    ]
    for (const pii of piiValues) {
      const payloads: Record<string, unknown>[] = [
        validPayload({ version: pii }),
        validPayload({ instanceId: pii }),
        validPayload({ revision: pii }),
        validPayload({ serviceName: pii }),
        validPayload({ spans: [validSpan("web_vitals", { route: pii })] }),
        validPayload({ spans: [validSpan("web_vitals", { vitalName: pii })] }),
        validPayload({ spans: [validSpan("web_vitals", { rating: pii })] }),
        validPayload({ spans: [validSpan("js_error", { route: pii })] }),
        validPayload({ spans: [validSpan("js_error", { errorType: pii })] }),
        validPayload({ spans: [validSpan("js_error", { fingerprint: pii })] }),
      ]
      for (const payload of payloads) {
        const response = await request(socket, {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        })
        await expectRejectedGeneric(response)
        expect(response.text).not.toContain(pii)
      }
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    await gateway.telemetry.forceFlush()
    for (const pii of piiValues) await expectNoLeak(collector, lines, pii)
  })
})

describe("RUM-06 automatic transport headers", () => {
  it("removes transport headers without error and never logs, echoes or exports them", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = "header-sentinel-Zelda-203.0.113.7"
    const clientTrace = "1".repeat(32)
    const response = await request(socket, {
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: `session=${sentinel}`,
        authorization: `Bearer ${sentinel}`,
        "proxy-authorization": `Basic ${sentinel}`,
        "x-api-key": sentinel,
        "x-forwarded-for": "198.51.100.9",
        "x-forwarded-proto": "https",
        "x-real-ip": "198.51.100.9",
        forwarded: `for=198.51.100.9;host=${sentinel}`,
        referer: `https://example.test/${sentinel}?token=1`,
        "user-agent": `Mozilla ${sentinel}`,
        traceparent: `00-${clientTrace}-${"2".repeat(16)}-01`,
        tracestate: `vendor=${sentinel}`,
        baggage: `key=${sentinel}`,
      },
      body: JSON.stringify(validPayload()),
    })
    expect(response.status).toBe(200)
    expect(response.text).not.toContain(sentinel)
    expect(JSON.stringify(response.headers)).not.toContain(sentinel)
    const forwarded = collector.requests.find((item) => item.path === "/v1/traces")!
    expect(forwarded).toBeDefined()
    expect(JSON.stringify(forwarded.headers)).not.toContain(sentinel)
    expect(forwarded.headers.cookie).toBeUndefined()
    expect(forwarded.headers.authorization).toBeUndefined()
    expect(forwarded.headers["proxy-authorization"]).toBeUndefined()
    expect(forwarded.headers["x-api-key"]).toBeUndefined()
    expect(forwarded.headers["x-forwarded-for"]).toBeUndefined()
    expect(forwarded.headers["x-forwarded-proto"]).toBeUndefined()
    expect(forwarded.headers["x-real-ip"]).toBeUndefined()
    expect(forwarded.headers.forwarded).toBeUndefined()
    expect(forwarded.headers.referer).toBeUndefined()
    expect(forwarded.headers["user-agent"]).toBeUndefined()
    expect(forwarded.headers.traceparent).toBeUndefined()
    expect(forwarded.headers.tracestate).toBeUndefined()
    expect(forwarded.headers.baggage).toBeUndefined()
    await gateway.telemetry.forceFlush()
    await expectNoLeak(collector, lines, sentinel)
    expect(JSON.stringify(collector.requests)).not.toContain(clientTrace)
  })
})

describe("RUM-06 discarded transport headers tolerate non-ASCII and repetition", () => {
  it("accepts valid payloads with repeated or non-ASCII User-Agent, Referer, Cookie and X-Forwarded-*", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = "discarded-sentinel-Zelda"
    const headers = [
      "POST /rum/v1/traces HTTP/1.1",
      "Host: localhost",
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(JSON.stringify(validPayload()))}`,
      "Origin: https://alfredopetri.dev.br",
    ]
    const body = JSON.stringify(validPayload())
    const baseline = await rawExchange(socket, rawFrom([...headers, "User-Agent: baseline"], body))
    expect(parseRawStatus(baseline)).toBe(200)
    const nonAscii = Buffer.from(
      [
        ...headers,
        `Cookie: session=${sentinel}`,
        "Cookie: other=\xff\xfe",
        "User-Agent: \xff\xfe" + sentinel,
        "User-Agent: second",
        `Referer: https://example.test/${sentinel}`,
        "Referer: \xc3\xa9",
        `X-Forwarded-For: 203.0.113.7`,
        "X-Forwarded-For: 203.0.113.8",
        "X-Forwarded-Proto: \xff",
        `Authorization: Bearer ${sentinel}`,
        "Authorization: Basic \xff",
        "Forwarded: for=203.0.113.7",
        "Forwarded: \xff",
      ].join("\r\n") + "\r\n\r\n",
      "latin1"
    )
    const response = await rawExchange(socket, Buffer.concat([nonAscii, Buffer.from(body)]))
    expect(parseRawStatus(response)).toBe(200)
    expect(parseRawBody(response)).toBe("{}")
    expect(Buffer.from(response).toString("utf8")).not.toContain(sentinel)
    expect(browserTracePayloads(collector.requests)).toHaveLength(2)
    await gateway.telemetry.forceFlush()
    await expectNoLeak(collector, lines, sentinel)
  })
})

describe("RUM-07 Origin allowlist", () => {
  it("accepts absent or exact origin and rejects divergent, null, external and malformed origins with 403", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = "origin-sentinel-Zelda"
    const absent = await request(socket, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validPayload()),
    })
    expect(absent.status).toBe(200)
    const exact = await request(socket, {
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify(validPayload()),
    })
    expect(exact.status).toBe(200)
    expect(exact.headers["access-control-allow-origin"]).toBeUndefined()
    for (const origin of [
      "null",
      "https://evil.example",
      `${ORIGIN}/`,
      "http://alfredopetri.dev.br",
      "https://ALFREDOPETRI.dev.br",
      "*",
      sentinel,
    ]) {
      const response = await request(socket, {
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify(
          validPayload({
            resourceAttributes: [{ key: "service.version", value: { stringValue: sentinel } }],
          })
        ),
      })
      await expectRejectedGeneric(response, 403)
      expect(response.text).not.toContain(sentinel)
      expect(response.headers["access-control-allow-origin"]).toBeUndefined()
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(2)
    await gateway.telemetry.forceFlush()
    await expectNoLeak(collector, lines, sentinel)
  })

  it("accepts preview and isolated test origins explicitly configured per environment", async () => {
    for (const mode of ["preview", "isolated"] as const) {
      const testOrigin = `https://${mode}.alfredopetri.dev.br`
      const collector = await startCollector()
      cleanups.push(async () => {
        await collector.close()
      })
      const test = await startTestGateway({
        collectorUrl: collector.url,
        overrides: {
          runtimeEnv: mode,
          deploymentEnvironment: "production",
          webOrigins: [ORIGIN, testOrigin],
        },
      })
      cleanups.push(async () => {
        await test.close()
      })
      for (const origin of [ORIGIN, testOrigin]) {
        const response = await request(test.socket, {
          headers: { "content-type": "application/json", origin },
          body: JSON.stringify(validPayload()),
        })
        expect(response.status).toBe(200)
      }
      const denied = await request(test.socket, {
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify(validPayload()),
      })
      expect(denied.status).toBe(403)
    }
  })
})

describe("RUM-08 method and Content-Type", () => {
  it("answers 405 for methods other than POST and 415 for non-JSON Content-Type, without processing the body", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = "method-sentinel"
    for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS", "PROPFIND"]) {
      const response = await request(socket, {
        method,
        headers: { "content-type": "application/json" },
        body: undefined,
      })
      expect(response.status).toBe(405)
      expect(response.headers.allow).toBe("POST")
      expect(response.headers["cache-control"]).toBe("no-store")
      if (method !== "HEAD") await expectRejectedGeneric(response, 405)
    }
    const validBody = JSON.stringify(validPayload())
    for (const method of ["post", "get", "A".repeat(100)]) {
      const raw = await rawExchange(
        socket,
        `${method} /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(validBody)}\r\n\r\n${validBody}`
      )
      expect(parseRawStatus(raw)).toBe(405)
      expect(Buffer.from(raw).toString("latin1")).toContain("Allow: POST")
    }
    for (const contentType of [undefined, "text/plain", "application/xml", "application/jsonx"]) {
      const headers: Record<string, string> = contentType ? { "content-type": contentType } : {}
      const response = await request(socket, {
        headers,
        body: JSON.stringify(validPayload({ serviceName: sentinel })),
      })
      await expectRejectedGeneric(response, 415)
      expect(response.text).not.toContain(sentinel)
    }
    const jsonWithCharset = await request(socket, {
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(validPayload()),
    })
    expect(jsonWithCharset.status).toBe(200)
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)
    const unknown = await request(socket, {
      method: "POST",
      path: `/rum/v1/traces/${sentinel}`,
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(unknown.status).toBe(404)
    expect(unknown.text).not.toContain(sentinel)
    await gateway.telemetry.forceFlush()
    await expectNoLeak(collector, lines, sentinel)
  })
})

describe("RUM-09 size, quantity and query string", () => {
  it("rejects query strings with generic 400 without processing or echoing them", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = "query-sentinel-Zelda"
    for (const path of [
      `/rum/v1/traces?token=${sentinel}`,
      "/rum/v1/traces?",
      `/rum/v1/traces?${encodeURIComponent(sentinel)}=1`,
    ]) {
      const response = await request(socket, {
        path,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validPayload()),
      })
      await expectRejectedGeneric(response)
      expect(response.text).not.toContain(sentinel)
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    await gateway.telemetry.forceFlush()
    await expectNoLeak(collector, lines, sentinel)
  })

  it("enforces the 64 KiB body ceiling with 413 for Content-Length and chunked bodies", async () => {
    const { gateway, socket, collector } = await setup()
    const base = JSON.stringify(validPayload())
    const exact = base + " ".repeat(65_536 - Buffer.byteLength(base))
    expect(Buffer.byteLength(exact)).toBe(65_536)
    const ok = await request(socket, {
      headers: { "content-type": "application/json" },
      body: exact,
    })
    expect(ok.status).toBe(200)

    const over = base + " ".repeat(65_537 - Buffer.byteLength(base))
    const rejected = await request(socket, {
      headers: { "content-type": "application/json" },
      body: over,
    })
    await expectRejectedGeneric(rejected, 413)

    const chunkedRes = await rawExchange(socket, [
      "POST /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n",
      ...(() => {
        const size = (65_537).toString(16)
        const body = base + " ".repeat(65_537 - Buffer.byteLength(base))
        return [`${size}\r\n${body}\r\n0\r\n\r\n`]
      })(),
    ])
    expect(parseRawStatus(chunkedRes)).toBe(413)
    expect(JSON.parse(parseRawBody(chunkedRes))).toEqual({
      error: { code: "payload_too_large" },
    })
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)
    const response = await request(socket, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validPayload()),
    })
    expect(response.status).toBe(200)
    // The gateway remains healthy after an oversized body.
    const ready = await request(socket, { method: "GET", path: "/health/ready" })
    expect(ready.status).toBe(200)
  })
})
