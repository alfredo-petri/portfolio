import { Socket, connect } from "node:net"
import { readdirSync } from "node:fs"
import { once } from "node:events"

import { afterEach, describe, expect, it } from "vitest"

import { startCollector } from "./testing/collector.ts"
import {
  browserTracePayloads,
  metricPointsOf,
  metricTotals,
  parseRawBody,
  parseRawStatus,
  rawExchange,
  request,
  startTestGateway,
  validPayload,
  waitFor,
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

const bodyText = JSON.stringify(validPayload())

const rawLines = (lines: readonly string[], body: string | Buffer = bodyText): string =>
  `${lines.join("\r\n")}\r\n\r\n${Buffer.isBuffer(body) ? body.toString("latin1") : body}`

const baseLines = (): string[] => [
  "POST /rum/v1/traces HTTP/1.1",
  "Host: localhost",
  "Content-Type: application/json",
  `Content-Length: ${Buffer.byteLength(bodyText)}`,
]

const baseRaw = (extra: readonly string[] = []): string => rawLines([...baseLines(), ...extra])

const chunkedRaw = (body = bodyText): string =>
  rawLines(
    [
      "POST /rum/v1/traces HTTP/1.1",
      "Host: localhost",
      "Content-Type: application/json",
      "Transfer-Encoding: chunked",
    ],
    `${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n0\r\n\r\n`
  )

const expectNoSentinel = async (
  lines: string[],
  collectorRequests: { text: string; headers: unknown }[],
  sentinel: string
) => {
  expect(lines.join("\n")).not.toContain(sentinel)
  for (const item of collectorRequests) {
    expect(item.text).not.toContain(sentinel)
    expect(JSON.stringify(item.headers)).not.toContain(sentinel)
  }
}

const expectGeneric400 = async (rawResponse: Buffer) => {
  expect(parseRawStatus(rawResponse)).toBe(400)
  expect(JSON.parse(parseRawBody(rawResponse))).toEqual({
    error: { code: "invalid_request" },
  })
}

const expectErrorStatus = async (rawResponse: Buffer, status: number) => {
  expect(parseRawStatus(rawResponse)).toBe(status)
  expect(JSON.parse(parseRawBody(rawResponse))).toEqual({
    error: {
      code:
        status === 403
          ? "origin_not_allowed"
          : status === 405
            ? "method_not_allowed"
            : status === 413
              ? "payload_too_large"
              : "invalid_request",
    },
  })
}

describe("request smuggling and repeated headers", () => {
  it("rejects Content-Length with Transfer-Encoding without forwarding or echoing", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = "smuggle-sentinel"
    const baseline = await rawExchange(socket, chunkedRaw())
    expect(parseRawStatus(baseline)).toBe(200)
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)

    const mutated = rawLines(
      [
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(bodyText)}`,
        "Transfer-Encoding: chunked",
        `X-Sentinel: ${sentinel}`,
      ],
      `${Buffer.byteLength(bodyText).toString(16)}\r\n${bodyText}\r\n0\r\n\r\n`
    )
    const res = await rawExchange(socket, mutated)
    await expectGeneric400(res)
    expect(Buffer.from(res).toString("utf8")).not.toContain(sentinel)
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)
    await gateway.telemetry.forceFlush()
    await expectNoSentinel(lines, collector.requests, sentinel)
  })

  it("rejects repeated framing and routing headers", async () => {
    const { socket, collector, lines } = await setup()
    const sentinel = "duplicate-header-sentinel"
    const baseline = await rawExchange(socket, baseRaw())
    expect(parseRawStatus(baseline)).toBe(200)
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)

    const baselineChunked = await rawExchange(socket, chunkedRaw())
    expect(parseRawStatus(baselineChunked)).toBe(200)
    expect(browserTracePayloads(collector.requests)).toHaveLength(2)

    const cases: string[] = [
      rawLines([...baseLines(), `Content-Length: ${Buffer.byteLength(bodyText)}`], bodyText),
      rawLines(
        [
          "POST /rum/v1/traces HTTP/1.1",
          "Host: localhost",
          "Content-Type: application/json",
          "Transfer-Encoding: chunked",
          "Transfer-Encoding: chunked",
        ],
        `${Buffer.byteLength(bodyText).toString(16)}\r\n${bodyText}\r\n0\r\n\r\n`
      ),
      rawLines([...baseLines(), "Host: localhost"], bodyText),
      rawLines([...baseLines(), "Content-Type: application/json"], bodyText),
      rawLines(
        [
          ...baseLines(),
          "Origin: https://alfredopetri.dev.br",
          `Origin: https://${sentinel}.example`,
        ],
        bodyText
      ),
    ]
    for (const shape of cases) {
      const res = await rawExchange(socket, shape)
      await expectGeneric400(res)
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(2)
    expect(lines.join("\n")).not.toContain(sentinel)
  })

  it.each([
    ["Content-Length: 2.0", 400],
    ["Content-Length: +2", 400],
    ["Content-Length: 02", 400],
    ["Content-Length: -1", 400],
    ["Content-Length: abc", 400],
    ["Content-Length: 18446744073709551616", 413],
    ["Content-Length: 999999999999999999999999999999999999", 413],
    ["Transfer-Encoding: gzip", 400],
    ["Transfer-Encoding: gzip, chunked", 400],
    ["Transfer-Encoding: chunked, chunked", 400],
    ["Transfer-Encoding:", 400],
  ])("rejects invalid framing %s", async (framing, expectedStatus) => {
    const { socket, collector } = await setup()
    const chunked = framing.startsWith("Transfer-Encoding:")
    const baseline = await rawExchange(socket, chunked ? chunkedRaw() : baseRaw())
    expect(parseRawStatus(baseline)).toBe(200)
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)

    const lines = chunked
      ? [
          "POST /rum/v1/traces HTTP/1.1",
          "Host: localhost",
          "Content-Type: application/json",
          framing,
        ]
      : [baseLines()[0]!, baseLines()[1]!, baseLines()[2]!, framing]
    const body = chunked
      ? `${Buffer.byteLength(bodyText).toString(16)}\r\n${bodyText}\r\n0\r\n\r\n`
      : bodyText
    const res = await rawExchange(socket, rawLines(lines, body))
    await expectErrorStatus(res, expectedStatus)
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)
  })

  it("answers 413 for a declared Content-Length above 64 KiB without reading the body", async () => {
    const { socket, collector } = await setup()
    const baseline = await rawExchange(socket, baseRaw())
    expect(parseRawStatus(baseline)).toBe(200)
    const lines = baseLines()
    lines[3] = "Content-Length: 1000000000000000000000000000000000000000"
    const res = await rawExchange(socket, rawLines(lines, bodyText))
    await expectErrorStatus(res, 413)
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)
  })

  it("rejects extra bytes received while a batch is being forwarded and aborts the forward", async () => {
    const collector = await startCollector((_req, _res) => {})
    cleanups.push(async () => {
      await collector.close()
    })
    const test = await startTestGateway({ collectorUrl: collector.url })
    cleanups.push(async () => {
      await test.close()
    })
    const sentinel = "forward-extra-sentinel"
    const response = rawExchange(test.socket, [baseRaw(), `EXTRA-${sentinel}`], {
      chunkDelayMs: 120,
      timeoutMs: 3_000,
    })
    await waitFor(
      () => collector.requests.some((item) => item.text.includes("portfolio-web")),
      2_000
    )
    const raw = await response
    expect(parseRawStatus(raw)).toBe(400)
    expect(JSON.parse(parseRawBody(raw))).toEqual({ error: { code: "invalid_request" } })
    expect(Buffer.from(raw).toString("utf8")).not.toContain(sentinel)
    await test.gateway.telemetry.forceFlush()
    await expectNoSentinel(test.lines, collector.requests, sentinel)
  }, 10_000)

  it("rejects extra body bytes beyond Content-Length and pipelined requests", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = "extra-sentinel"
    const baseline = await rawExchange(socket, baseRaw())
    expect(parseRawStatus(baseline)).toBe(200)
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)

    const extra = rawLines(baseLines(), bodyText + `EXTRA-${sentinel}`)
    const res = await rawExchange(socket, extra)
    await expectGeneric400(res)
    expect(Buffer.from(res).toString("utf8")).not.toContain(sentinel)

    const pipelined = baseRaw() + baseRaw()
    const res2 = await rawExchange(socket, pipelined)
    await expectGeneric400(res2)

    const shorterLines = baseLines()
    shorterLines[3] = "Content-Length: 2"
    const res3 = await rawExchange(socket, rawLines(shorterLines, `${bodyText}${sentinel}`))
    expect(parseRawStatus(res3)).toBe(400)
    expect(Buffer.from(res3).toString("utf8")).not.toContain(sentinel)
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)
    await gateway.telemetry.forceFlush()
    await expectNoSentinel(lines, collector.requests, sentinel)
  })

  it("accepts valid chunked bodies and rejects chunk extensions, trailers and trailing bytes", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const baseline = await rawExchange(socket, chunkedRaw())
    expect(parseRawStatus(baseline)).toBe(200)
    expect(JSON.parse(parseRawBody(baseline))).toEqual({})
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)

    const sentinel = "chunk-sentinel"
    const size = Buffer.byteLength(bodyText).toString(16)
    const chunkedCases = [
      `${size};ext=${sentinel}\r\n${bodyText}\r\n0\r\n\r\n`,
      `${size}\r\n${bodyText}\r\n0\r\nX-Trailer: ${sentinel}\r\n\r\n`,
      `${size}\r\n${bodyText}\r\n0\r\n\r\n${sentinel}`,
      `zz\r\n${bodyText}\r\n0\r\n\r\n`,
      `ffffffffffff\r\n${bodyText}\r\n0\r\n\r\n`,
    ]
    for (const chunked of chunkedCases) {
      const bad = rawLines(
        [
          "POST /rum/v1/traces HTTP/1.1",
          "Host: localhost",
          "Content-Type: application/json",
          "Transfer-Encoding: chunked",
        ],
        chunked
      )
      const res = await rawExchange(socket, bad)
      await expectGeneric400(res)
      expect(Buffer.from(res).toString("utf8")).not.toContain(sentinel)
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)
    await gateway.telemetry.forceFlush()
    await expectNoSentinel(lines, collector.requests, sentinel)
  })
})

describe("header and request line bounds", () => {
  it("rejects oversized headers, too many headers, bad framing token, methods, targets and line endings", async () => {
    const { socket, collector, lines } = await setup()
    const sentinel = "header-bound-sentinel"
    const baseline = await rawExchange(socket, baseRaw())
    expect(parseRawStatus(baseline)).toBe(200)
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)

    const withLines = (linesToUse: readonly string[]) => rawLines(linesToUse, bodyText)
    const mutated = [
      withLines([...baseLines(), `X-Big: ${"a".repeat(17 * 1024)}${sentinel}`]),
      withLines([
        ...baseLines(),
        ...Array.from({ length: 70 }, (_, index) => `X-H${index}: ${sentinel}`),
      ]),
      withLines([...baseLines(), `X-Control: ${sentinel}\u0001`]),
      withLines([...baseLines(), ` Observed: ${sentinel}`]),
      withLines([...baseLines(), `Bad Name: ${sentinel}`]),
      rawLines(["POST http://evil.example/ HTTP/1.1", ...baseLines().slice(1)], bodyText),
      rawLines([`POST /${sentinel}\u0001 HTTP/1.1`, ...baseLines().slice(1)], bodyText),
      baseRaw().replaceAll("\r\n", "\n"),
      baseRaw().replace("HTTP/1.1", "HTTP/1.0"),
      rawLines(
        baseLines().map((line) => (line === "Host: localhost" ? "Host:" : line)),
        bodyText
      ),
      rawLines(baseLines().slice(0, 1).concat(baseLines().slice(2)), bodyText),
      withLines([...baseLines(), "Expect: 100-continue"]),
      withLines([...baseLines(), "Upgrade: websocket"]),
    ]
    for (const shape of mutated) {
      const res = await rawExchange(socket, shape)
      await expectGeneric400(res)
      expect(Buffer.from(res).toString("utf8")).not.toContain(sentinel)
    }

    for (const method of ["post", "get", "A".repeat(100)]) {
      const lines = baseLines()
      lines[0] = `${method} /rum/v1/traces HTTP/1.1`
      const res = await rawExchange(socket, rawLines(lines, bodyText))
      await expectErrorStatus(res, 405)
      expect(
        Buffer.from(res)
          .toString("latin1")
          .split("\r\n")
          .some((line) => line.toLowerCase() === "allow: post")
      ).toBe(true)
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)
    expect(lines.join("\n")).not.toContain(sentinel)
  })
})

describe("slow, idle and cancelled clients", () => {
  it("closes idle and trickling headers near the total deadline without retaining the socket", async () => {
    const { gateway, socket } = await setup({ serve: { limits: { headersTimeoutMs: 80 } } })
    const idleStart = Date.now()
    const idle = await rawExchange(socket, [], { timeoutMs: 2_000 })
    expect(parseRawStatus(idle)).toBe(400)
    const idleElapsed = Date.now() - idleStart
    expect(idleElapsed).toBeGreaterThanOrEqual(60)
    expect(idleElapsed).toBeLessThan(300)
    await waitFor(() => gateway.connections() === 0)

    const trickleStart = Date.now()
    const chunks = ["POST /rum/v1/traces HTTP/1.1\r\n"]
    for (let index = 0; index < 55; index++) {
      chunks.push(index === 0 ? "Host: localhost\r\n" : `X-Trickle-${index}: a\r\n`)
    }
    const trickle = await rawExchange(socket, chunks, { chunkDelayMs: 20, timeoutMs: 3_000 })
    expect(parseRawStatus(trickle)).toBe(400)
    const elapsed = Date.now() - trickleStart
    // 55 chunks * 20 ms would last 1.1 s; the total 80 ms deadline must win.
    expect(elapsed).toBeGreaterThanOrEqual(60)
    expect(elapsed).toBeLessThan(350)
    await waitFor(() => gateway.connections() === 0)
  }, 10_000)

  it("closes a trickling body near the total body deadline without forwarding", async () => {
    const { gateway, socket, collector } = await setup({
      serve: { limits: { bodyTimeoutMs: 120 } },
    })
    const started = Date.now()
    const chunks = [
      `POST /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(bodyText) + 500}\r\n\r\n`,
      bodyText.slice(0, 20),
    ]
    for (let index = 0; index < 40; index++) chunks.push(" ")
    const res = await rawExchange(socket, chunks, { chunkDelayMs: 20, timeoutMs: 3_000 })
    expect(parseRawStatus(res)).toBe(400)
    const elapsed = Date.now() - started
    // 40 chunks * 20 ms would last 800 ms; the 120 ms total deadline must win.
    expect(elapsed).toBeGreaterThanOrEqual(100)
    expect(elapsed).toBeLessThan(400)
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    await waitFor(() => gateway.connections() === 0)
  }, 10_000)

  it("clears timers and descriptors when clients cancel during headers and body", async () => {
    const { gateway, socket, collector, lines } = await setup({
      serve: { limits: { headersTimeoutMs: 500, bodyTimeoutMs: 500 } },
    })
    const beforeFds = readdirSync("/proc/self/fd").length
    const beforeTimers = process
      .getActiveResourcesInfo()
      .filter((name) => name === "Timeout").length
    const beforeLines = lines.length
    const aborted: Promise<void>[] = []
    for (let index = 0; index < 40; index++) {
      aborted.push(
        new Promise<void>((resolve) => {
          const sock = connect(socket)
          sock.on("connect", () => {
            if (index % 2 === 0) sock.write("POST /rum/v1/traces HTTP/1.1\r\nHost: local")
            else
              sock.write(
                "POST /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"
              )
            setTimeout(() => {
              sock.destroy()
              resolve()
            }, 10)
          })
          sock.on("error", () => resolve())
        })
      )
    }
    await Promise.all(aborted)
    await waitFor(() => gateway.connections() === 0)
    // Before the 500 ms deadlines: retained timers would still be active here.
    const cancelledTimers = process
      .getActiveResourcesInfo()
      .filter((name) => name === "Timeout").length
    expect(cancelledTimers).toBeLessThanOrEqual(beforeTimers + 2)
    // Wait well beyond both deadlines: retained timers would answer and log.
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(lines.length).toBe(beforeLines)
    expect(gateway.connections()).toBe(0)
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    const afterFds = readdirSync("/proc/self/fd").length
    expect(afterFds - beforeFds).toBeLessThanOrEqual(4)
    const afterTimers = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length
    expect(afterTimers).toBeLessThanOrEqual(beforeTimers + 2)
    const ready = await request(socket, { method: "GET", path: "/health/ready" })
    expect(ready.status).toBe(200)
  }, 10_000)

  it("answers 503 with a deadline above the connection limit without retaining the socket", async () => {
    const { gateway, socket, metricExporter } = await setup({
      serve: { limits: { maxConnections: 1, rejectTimeoutMs: 40 } },
    })
    const first = connect(socket)
    await once(first, "connect")
    await waitFor(() => gateway.connections() === 1)

    const second = new Socket({ allowHalfOpen: true })
    const opened = once(second, "connect")
    second.resume()
    second.connect(socket)
    await opened
    const chunks: Buffer[] = []
    second.on("data", (chunk: Buffer) => chunks.push(chunk))
    await waitFor(() => chunks.length > 0)
    expect(parseRawStatus(Buffer.concat(chunks))).toBe(503)
    expect(JSON.parse(parseRawBody(Buffer.concat(chunks)))).toEqual({
      error: { code: "unavailable" },
    })
    expect(gateway.connections()).toBe(1)
    second.on("error", () => {})
    const closedAt = Date.now()
    const deadline = setInterval(() => {
      try {
        second.write("x")
      } catch {
        second.destroy()
      }
    }, 10)
    await Promise.race([
      new Promise<void>((resolve) => {
        second.once("close", () => resolve())
        second.once("error", () => resolve())
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("second stayed open")), 500)),
    ])
    clearInterval(deadline)
    expect(Date.now() - closedAt).toBeLessThan(300)

    await gateway.telemetry.forceFlush()
    const rejectionPoint = metricPointsOf(metricExporter, "http.server.request.duration").find(
      (point) =>
        point.attributes?.["http.request.method"] === "OTHER" &&
        point.attributes?.["http.route"] === "unmatched" &&
        point.attributes?.["http.response.status_code"] === 503
    )
    expect(rejectionPoint).toBeDefined()
    expect(typeof rejectionPoint!.value).toBe("object")
    expect((rejectionPoint!.value as { count?: number }).count).toBe(1)
    expect(Object.keys(rejectionPoint!.attributes ?? {}).sort()).toEqual([
      "http.request.method",
      "http.response.status_code",
      "http.route",
    ])

    first.write(baseRaw())
    const firstChunks: Buffer[] = []
    first.on("data", (chunk: Buffer | string) => firstChunks.push(Buffer.from(chunk)))
    await once(first, "close")
    expect(parseRawStatus(Buffer.concat(firstChunks))).toBe(200)
    await waitFor(() => gateway.connections() === 0)
  })
})

describe("concurrency and bounded forwarding", () => {
  it("responds 503 without queueing when maxInFlight is exhausted and recovers afterwards", async () => {
    const held: (() => void)[] = []
    const collector = await startCollector((_req, res, _body, index) => {
      if (index === 0)
        held.push(() => res.writeHead(200, { "content-type": "application/json" }).end("{}"))
      else res.writeHead(200, { "content-type": "application/json" }).end("{}")
    })
    cleanups.push(async () => {
      await collector.close()
    })
    const test = await startTestGateway({
      collectorUrl: collector.url,
      serve: { limits: { maxInFlight: 1 } },
    })
    cleanups.push(async () => {
      await test.close()
    })
    const first = request(test.socket, {
      headers: { "content-type": "application/json" },
      body: bodyText,
    })
    await waitFor(() => held.length === 1)
    const rejected = await request(test.socket, {
      headers: { "content-type": "application/json" },
      body: bodyText,
    })
    expect(rejected.status).toBe(503)
    expect(JSON.parse(rejected.text)).toEqual({ error: { code: "unavailable" } })
    held[0]!()
    expect((await first).status).toBe(200)
    const next = await request(test.socket, {
      headers: { "content-type": "application/json" },
      body: bodyText,
    })
    expect(next.status).toBe(200)
    await test.gateway.telemetry.forceFlush()
    expect(metricTotals(test.metricExporter)["portfolio.rum.deployment_environment_replaced"]).toBe(
      undefined
    )
  })
})
