import { connect } from "node:net"
import { readdirSync } from "node:fs"
import { once } from "node:events"

import { afterEach, describe, expect, it } from "vitest"

import { startCollector } from "./testing/collector.ts"
import {
  browserTracePayloads,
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

const raw = (lines: readonly string[], body: string | Buffer = bodyText): string =>
  `${lines.join("\r\n")}\r\n\r\n${Buffer.isBuffer(body) ? body.toString("latin1") : body}`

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

describe("request smuggling and repeated headers", () => {
  it("rejects Content-Length with Transfer-Encoding without forwarding or echoing", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = "smuggle-sentinel"
    const shape = raw(
      [
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Length: 2",
        "Transfer-Encoding: chunked",
        `X-Sentinel: ${sentinel}`,
      ],
      "0\r\n\r\n"
    )
    const res = await rawExchange(socket, shape)
    await expectGeneric400(res)
    expect(Buffer.from(res).toString("utf8")).not.toContain(sentinel)
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    await gateway.telemetry.forceFlush()
    await expectNoSentinel(lines, collector.requests, sentinel)
  })

  it("rejects repeated framing and routing headers", async () => {
    const { socket, collector, lines } = await setup()
    const sentinel = "duplicate-header-sentinel"
    const cases: string[] = [
      raw([
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Length: 2",
        "Content-Length: 2",
      ]),
      raw(
        [
          "POST /rum/v1/traces HTTP/1.1",
          "Host: localhost",
          "Content-Type: application/json",
          "Transfer-Encoding: chunked",
          "Transfer-Encoding: chunked",
        ],
        "2\r\n{}\r\n0\r\n\r\n"
      ),
      raw([
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Length: 2",
      ]),
      raw([
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Type: text/plain",
        "Content-Length: 2",
      ]),
      raw([
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Length: 2",
        "Origin: https://alfredopetri.dev.br",
        `Origin: https://${sentinel}.example`,
      ]),
      raw([
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Length: 2",
        "Cookie: a=1",
        `Cookie: b=${sentinel}`,
      ]),
    ]
    for (const shape of cases) {
      const res = await rawExchange(socket, shape)
      await expectGeneric400(res)
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    expect(lines.join("\n")).not.toContain(sentinel)
  })

  it.each([
    ["Content-Length: 2.0", "{}"],
    ["Content-Length: +2", "{}"],
    ["Content-Length: 02", "{}"],
    ["Content-Length: -1", "{}"],
    ["Content-Length: abc", "{}"],
    ["Content-Length: 18446744073709551616", "{}"],
    ["Transfer-Encoding: gzip", "{}"],
    ["Transfer-Encoding: gzip, chunked", "0\r\n\r\n"],
    ["Transfer-Encoding: chunked, chunked", "0\r\n\r\n"],
    ["Transfer-Encoding:", "{}"],
  ])("rejects invalid framing %s", async (framing, body) => {
    const { socket, collector } = await setup()
    const res = await rawExchange(
      socket,
      raw(
        [
          "POST /rum/v1/traces HTTP/1.1",
          "Host: localhost",
          "Content-Type: application/json",
          ...framing.split("\n"),
        ],
        body
      )
    )
    await expectGeneric400(res)
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
  })

  it("answers 413 for a declared Content-Length above 64 KiB without reading the body", async () => {
    const { socket, collector } = await setup()
    const res = await rawExchange(
      socket,
      "POST /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 10000000\r\n\r\n"
    )
    expect(parseRawStatus(res)).toBe(413)
    expect(JSON.parse(parseRawBody(res))).toEqual({ error: { code: "payload_too_large" } })
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
  })

  it("rejects extra body bytes beyond Content-Length and pipelined requests", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const sentinel = "extra-sentinel"
    const extra = raw(
      [
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(bodyText)}`,
      ],
      bodyText + `EXTRA-${sentinel}`
    )
    const res = await rawExchange(socket, extra)
    await expectGeneric400(res)
    expect(Buffer.from(res).toString("utf8")).not.toContain(sentinel)

    const pipelined = raw(
      [
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(bodyText)}`,
      ],
      bodyText
    )
    const two = pipelined + pipelined
    const res2 = await rawExchange(socket, two)
    await expectGeneric400(res2)
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)

    const shorter = raw(
      [
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Length: 2",
      ],
      `{}${sentinel}`
    )
    const res3 = await rawExchange(socket, shorter)
    await expectGeneric400(res3)
    expect(Buffer.from(res3).toString("utf8")).not.toContain(sentinel)
    await gateway.telemetry.forceFlush()
    await expectNoSentinel(lines, collector.requests, sentinel)
  })

  it("accepts valid chunked bodies and rejects chunk extensions, trailers and trailing bytes", async () => {
    const { gateway, socket, collector, lines } = await setup()
    const validChunked = raw(
      [
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Transfer-Encoding: chunked",
      ],
      `${Buffer.byteLength(bodyText).toString(16)}\r\n${bodyText}\r\n0\r\n\r\n`
    )
    const ok = await rawExchange(socket, validChunked)
    expect(parseRawStatus(ok)).toBe(200)
    expect(JSON.parse(parseRawBody(ok))).toEqual({})
    expect(browserTracePayloads(collector.requests)).toHaveLength(1)

    const sentinel = "chunk-sentinel"
    for (const chunked of [
      `2;ext=${sentinel}\r\n{}\r\n0\r\n\r\n`,
      `2\r\n{}\r\n0\r\nX-Trailer: ${sentinel}\r\n\r\n`,
      `2\r\n{}\r\n0\r\n\r\n${sentinel}`,
      `zz\r\n{}\r\n0\r\n\r\n`,
      `ffffffffffff\r\n{}\r\n0\r\n\r\n`,
    ]) {
      const bad = raw(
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
  it("rejects oversized headers, too many headers, bad methods, targets and line endings", async () => {
    const { socket, collector, lines } = await setup()
    const sentinel = "header-bound-sentinel"
    const bases = [
      raw([
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Length: 2",
        `X-Big: ${"a".repeat(17 * 1024)}${sentinel}`,
      ]),
      raw([
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Length: 2",
        ...Array.from({ length: 70 }, (_, index) => `X-H${index}: ${sentinel}`),
      ]),
      raw([
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Length: 2",
        `X-Control: ${sentinel}\u0001`,
      ]),
      raw([
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Length: 2",
        ` Observed: ${sentinel}`,
      ]),
      raw([
        "POST /rum/v1/traces HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Length: 2",
        `Bad Name: ${sentinel}`,
      ]),
      `POST /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`,
      `post /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nContent-Token: ${sentinel}\r\nContent-Length: 2\r\n\r\n{}`,
      `GET http://evil.example/ HTTP/1.1\r\nHost: localhost\r\n\r\n`,
      `POST /${sentinel}\u0001 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n`,
      `POST /rum/v1/traces HTTP/1.1\nHost: localhost\nContent-Length: 2\n\n{}`,
      `POST /rum/v1/traces HTTP/1.0\r\nHost: localhost\r\nContent-Length: 2\r\n\r\n{}`,
      `POST /rum/v1/traces HTTP/1.1\r\nHost:\r\nContent-Length: 2\r\n\r\n{}`,
      `POST /rum/v1/traces HTTP/1.1\r\nOrigin: x\r\nContent-Length: 2\r\n\r\n{}`,
      `POST /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nExpect: 100-continue\r\nContent-Length: 2\r\n\r\n{}`,
      `POST /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nContent-Length: 2\r\n\r\n{}`,
    ]
    for (const shape of bases) {
      const res = await rawExchange(socket, shape)
      await expectGeneric400(res)
      expect(Buffer.from(res).toString("utf8")).not.toContain(sentinel)
    }
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    expect(lines.join("\n")).not.toContain(sentinel)
  })
})

describe("slow, idle and cancelled clients", () => {
  it("closes idle and trickling headers on a total deadline without retaining the socket", async () => {
    const { gateway, socket } = await setup({ serve: { limits: { headersTimeoutMs: 80 } } })
    const started = Date.now()
    const idle = await rawExchange(socket, [])
    expect(parseRawStatus(idle)).toBe(400)
    expect(Date.now() - started).toBeLessThan(1_000)
    await waitFor(() => gateway.connections() === 0)

    const trickleStart = Date.now()
    const trickle = await rawExchange(
      socket,
      [
        "POST /rum/v1/traces HTTP/1.1\r\n",
        "Host: localhost\r\n",
        "Content-Type: application/json\r\n",
        "Content-Length: 2\r\n",
        "\r\n",
        "{}",
      ],
      { chunkDelayMs: 40 }
    )
    expect(parseRawStatus(trickle)).toBe(400)
    // The total deadline is not reset by each byte: six 40 ms chunks would take 240 ms.
    expect(Date.now() - trickleStart).toBeLessThan(220)
    await waitFor(() => gateway.connections() === 0)
  }, 10_000)

  it("closes a trickling body on a total body deadline without forwarding", async () => {
    const { gateway, socket, collector } = await setup({
      serve: { limits: { bodyTimeoutMs: 120 } },
    })
    const body = JSON.stringify(validPayload({ spans: [] }))
    const started = Date.now()
    const res = await rawExchange(
      socket,
      [
        `POST /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body) + 100}\r\n\r\n`,
        "{",
        " ".repeat(10),
        " ".repeat(10),
        " ".repeat(10),
        " ".repeat(10),
        " ".repeat(10),
        " ".repeat(10),
        " ".repeat(10),
        " ".repeat(10),
      ],
      { chunkDelayMs: 50, timeoutMs: 3_000 }
    )
    expect(parseRawStatus(res)).toBe(400)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    await waitFor(() => gateway.connections() === 0)
  }, 10_000)

  it("clears timers and descriptors when clients cancel during headers and body", async () => {
    const { gateway, socket, collector, lines } = await setup({
      serve: { limits: { headersTimeoutMs: 60, bodyTimeoutMs: 60 } },
    })
    const beforeFds = readdirSync("/proc/self/fd").length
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
    // Wait beyond both deadlines: a retained timer would try to answer and log.
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(lines.length).toBe(beforeLines)
    expect(gateway.connections()).toBe(0)
    expect(browserTracePayloads(collector.requests)).toHaveLength(0)
    const afterFds = readdirSync("/proc/self/fd").length
    expect(afterFds - beforeFds).toBeLessThanOrEqual(4)
    const ready = await request(socket, { method: "GET", path: "/health/ready" })
    expect(ready.status).toBe(200)
  }, 10_000)

  it("bounds connection count and rejects connections beyond the limit", async () => {
    const { gateway, socket } = await setup({ serve: { limits: { maxConnections: 1 } } })
    const first = connect(socket)
    await once(first, "connect")
    await waitFor(() => gateway.connections() === 1)
    const second = connect(socket)
    const closedSecond = new Promise<void>((resolve) => second.once("close", () => resolve()))
    await Promise.race([
      closedSecond,
      new Promise((_, reject) => setTimeout(() => reject(new Error("second stayed open")), 500)),
    ])
    first.write(
      `POST /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(bodyText)}\r\n\r\n${bodyText}`
    )
    const chunks: Buffer[] = []
    first.on("data", (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)))
    await once(first, "close")
    expect(parseRawStatus(Buffer.concat(chunks))).toBe(200)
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
