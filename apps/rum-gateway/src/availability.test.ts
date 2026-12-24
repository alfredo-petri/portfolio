import { createServer as createNetServer, connect, type Socket } from "node:net"
import { once } from "node:events"
import type { AddressInfo } from "node:net"

import { afterEach, describe, expect, it } from "vitest"

import { startCollector, type Collector } from "./testing/collector.ts"
import {
  browserTracePayloads,
  metricTotals,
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

describe("RUM-10 collector unavailable, slow or partial", () => {
  it("answers 503 when the collector is down without affecting health or leaking the address", async () => {
    const closed = await startCollector()
    const closedUrl = closed.url
    await closed.close()
    const test = await startTestGateway({
      collectorUrl: closedUrl,
      overrides: { otelEndpoint: closedUrl },
    })
    cleanups.push(async () => {
      await test.close()
    })
    const started = Date.now()
    const response = await request(test.socket, {
      headers: { "content-type": "application/json" },
      body: bodyText,
    })
    expect(response.status).toBe(503)
    expect(JSON.parse(response.text)).toEqual({ error: { code: "unavailable" } })
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(test.lines.join("\n")).not.toContain(closedUrl)
    expect(test.lines.join("\n")).not.toContain("127.0.0.1")
    const ready = await request(test.socket, { method: "GET", path: "/health/ready" })
    expect(ready.status).toBe(200)
    const live = await request(test.socket, { method: "GET", path: "/health/live" })
    expect(live.status).toBe(200)
  })

  it("does not retry or follow a collector redirect, and does not echo the collector response", async () => {
    const target = await startCollector()
    cleanups.push(async () => {
      await target.close()
    })
    const sentinel = "collector-response-sentinel"
    const collector = await startCollector((_req, res) => {
      res.writeHead(302, { location: `${target.url}/steal`, "content-type": "text/plain" })
      res.end(sentinel)
    })
    cleanups.push(async () => {
      await collector.close()
    })
    const test = await startTestGateway({ collectorUrl: collector.url })
    cleanups.push(async () => {
      await test.close()
    })
    const response = await request(test.socket, {
      headers: { "content-type": "application/json" },
      body: bodyText,
    })
    expect(response.status).toBe(503)
    expect(response.text).not.toContain(sentinel)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(
      collector.requests.filter(
        (item) => item.path === "/v1/traces" && item.text.includes("portfolio-web")
      )
    ).toHaveLength(1)
    expect(target.requests).toHaveLength(0)
    expect(test.lines.join("\n")).not.toContain(sentinel)
  })

  it("times out a collector that never answers, closes the outbound socket and stays healthy", async () => {
    const held: (() => void)[] = []
    const collector = await startCollector((_req, res) => {
      held.push(() => res.writeHead(200, { "content-type": "application/json" }).end("{}"))
    })
    cleanups.push(async () => {
      await collector.close()
    })
    const test = await startTestGateway({
      collectorUrl: collector.url,
      serve: { limits: { forwardTimeoutMs: 120 } },
    })
    cleanups.push(async () => {
      await test.close()
    })
    const started = Date.now()
    const response = await request(test.socket, {
      headers: { "content-type": "application/json" },
      body: bodyText,
    })
    expect(response.status).toBe(503)
    expect(Date.now() - started).toBeLessThan(800)
    expect(held).toHaveLength(1)
    const live = await request(test.socket, { method: "GET", path: "/health/live" })
    expect(live.status).toBe(200)
    held[0]!()
    await waitFor(() => test.gateway.connections() === 0)
    const ok = await request(test.socket, {
      headers: { "content-type": "application/json" },
      body: bodyText,
    })
    expect(ok.status).toBe(503)
  })

  it("times out a collector that sends response headers one byte at a time, near the deadline", async () => {
    const sockets = new Set<Socket>()
    let closed = false
    const timers = new Set<NodeJS.Timeout>()
    const server = createNetServer((socket) => {
      sockets.add(socket)
      socket.on("close", () => {
        sockets.delete(socket)
        closed = true
      })
      socket.on("error", () => {})
      socket.on("data", () => {
        const response = "HTTP/1.1 200 OK\r\nX-Partial: "
        let index = 0
        const timer = setInterval(() => {
          if (index >= response.length) {
            clearInterval(timer)
            timers.delete(timer)
            return
          }
          socket.write(response[index]!)
          index++
        }, 15)
        timers.add(timer)
        socket.on("close", () => {
          clearInterval(timer)
          timers.delete(timer)
        })
      })
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const port = (server.address() as AddressInfo).port
    cleanups.push(async () => {
      for (const timer of timers) clearInterval(timer)
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const test = await startTestGateway({
      collectorUrl: `http://127.0.0.1:${port}`,
      overrides: { otelEndpoint: `http://127.0.0.1:${port}` },
      serve: { limits: { forwardTimeoutMs: 120 } },
    })
    cleanups.push(async () => {
      await test.close()
    })
    const started = Date.now()
    const response = await request(test.socket, {
      headers: { "content-type": "application/json" },
      body: bodyText,
    })
    expect(response.status).toBe(503)
    const elapsed = Date.now() - started
    // 28 bytes * 15 ms would last 420 ms; the 120 ms forwarding deadline must win.
    expect(elapsed).toBeGreaterThanOrEqual(80)
    expect(elapsed).toBeLessThan(350)
    await waitFor(() => closed, 1_000)
  })

  it("accepts once response headers arrive even if the collector body is slow, and closes it", async () => {
    let responseClosed = false
    const collector = await startCollector((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.flushHeaders()
      const timer = setInterval(() => {
        if (!res.destroyed) res.write(" ")
      }, 20)
      res.on("close", () => {
        clearInterval(timer)
        responseClosed = true
      })
    })
    cleanups.push(async () => {
      await collector.close()
    })
    const test = await startTestGateway({
      collectorUrl: collector.url,
      serve: { limits: { forwardTimeoutMs: 1_000 } },
    })
    cleanups.push(async () => {
      await test.close()
    })
    const started = Date.now()
    const response = await request(test.socket, {
      headers: { "content-type": "application/json" },
      body: bodyText,
    })
    expect(response.status).toBe(200)
    expect(Date.now() - started).toBeLessThan(500)
    await waitFor(() => responseClosed, 1_000)
  })

  it("handles a 5xx collector response as 503 without echoing its body", async () => {
    const sentinel = "collector-error-sentinel"
    const collector = await startCollector((_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" }).end(sentinel)
    })
    cleanups.push(async () => {
      await collector.close()
    })
    const test = await startTestGateway({ collectorUrl: collector.url })
    cleanups.push(async () => {
      await test.close()
    })
    const response = await request(test.socket, {
      headers: { "content-type": "application/json" },
      body: bodyText,
    })
    expect(response.status).toBe(503)
    expect(response.text).not.toContain(sentinel)
    expect(test.lines.join("\n")).not.toContain(sentinel)
  })

  it("aborts the collector request and releases capacity when the client disconnects", async () => {
    let collectorClosed = false
    let hold: (() => void) | undefined
    const collector = await startCollector((_req, res, _body, index) => {
      if (index === 0) {
        hold = () => res.writeHead(200, { "content-type": "application/json" }).end("{}")
        res.on("close", () => {
          collectorClosed = true
        })
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end("{}")
      }
    })
    cleanups.push(async () => {
      await collector.close()
    })
    const test = await startTestGateway({
      collectorUrl: collector.url,
      serve: { limits: { maxInFlight: 1, forwardTimeoutMs: 5_000 } },
    })
    cleanups.push(async () => {
      await test.close()
    })
    const beforeLines = test.lines.length
    const socket = connect(test.socket)
    await once(socket, "connect")
    socket.write(
      `POST /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(bodyText)}\r\n\r\n${bodyText}`
    )
    await waitFor(() => hold !== undefined)
    socket.destroy()
    await waitFor(() => collectorClosed, 2_000)
    await waitFor(() => test.gateway.connections() === 0)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(test.lines.length).toBe(beforeLines)
    const response = await request(test.socket, {
      headers: { "content-type": "application/json" },
      body: bodyText,
    })
    expect(response.status).toBe(200)
    expect(browserTracePayloads(collector.requests)).toHaveLength(2)
    expect(metricTotals(test.metricExporter)["portfolio.rum.deployment_environment_replaced"]).toBe(
      undefined
    )
  })
})
