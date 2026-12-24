import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import http2 from "node:http2"
import tls from "node:tls"
import { describe, it } from "node:test"

import {
  defaultApiHandler,
  directoryStamp,
  request,
  startCluster,
  type NginxCluster,
  type UpstreamHandler,
} from "../helpers/nginx.mts"
import { waitFor } from "../helpers/sanitizer.mts"
import { assertOwnResponse } from "./helpers.mts"

const readSnippet = (name: string): string =>
  readFileSync(new URL(`../../snippets/${name}`, import.meta.url), "utf8")

const neverAnswers: UpstreamHandler = () => {}

const timed = async <T,>(run: Promise<T>): Promise<{ value: T; elapsed: number }> => {
  const started = Date.now()
  const value = await run
  return { value, elapsed: Date.now() - started }
}

const getWithHttp2Body = (port: number, body: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const client = http2.connect(`https://127.0.0.1:${port}`, {
      servername: "alfredopetri.dev.br",
      rejectUnauthorized: false,
    })
    client.once("error", reject)
    const stream = client.request(
      { ":method": "GET", ":path": "/pt-br", ":authority": "alfredopetri.dev.br" },
      { endStream: false }
    )
    stream.setTimeout(4_000, () => {
      client.destroy()
      reject(new Error("HTTP/2 GET with a body timed out"))
    })
    stream.once("error", reject)
    stream.on("response", (headers) => {
      stream.resume()
      stream.on("end", () => {
        client.close()
        resolve(Number(headers[":status"]))
      })
    })
    stream.end(body)
  })

/** Requests a path, reads nothing for a while and then drains the whole response. */
const readSlowly = (port: number, path: string, onPaused: () => Promise<void>): Promise<number> =>
  new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: "127.0.0.1",
      port,
      servername: "alfredopetri.dev.br",
      rejectUnauthorized: false,
    })
    let received = 0
    socket.once("error", reject)
    socket.once("secureConnect", () => {
      socket.pause()
      socket.write(`GET ${path} HTTP/1.1\r\nHost: alfredopetri.dev.br\r\nConnection: close\r\n\r\n`)
      onPaused().then(() => {
        socket.on("data", (chunk: Buffer) => {
          received += chunk.length
        })
        socket.on("end", () => resolve(received))
        socket.resume()
      }, reject)
    })
  })

const LARGE_BYTES = 48 * 1024 * 1024
const largeApi: UpstreamHandler = (_request, response) => {
  response.writeHead(200, { "content-type": "application/octet-stream" })
  response.end(Buffer.alloc(LARGE_BYTES, "L"))
}

const tempFilesAfterSlowRead = async (
  path: string,
  overrides: Record<string, string>
): Promise<{ created: boolean; log: string }> => {
  const cluster = await startCluster({ config: "edge", overrides, handlers: { api: largeApi } })
  try {
    const before = directoryStamp(cluster.proxyDir)
    const received = await readSlowly(
      cluster.httpsPort,
      path,
      () => new Promise((resolve) => setTimeout(resolve, 1_000))
    )
    assert.ok(received > LARGE_BYTES, `truncated response: ${received} bytes`)
    await new Promise((resolve) => setTimeout(resolve, 200))
    const log = existsSync(cluster.sanitizedPath) ? readFileSync(cluster.sanitizedPath, "utf8") : ""
    return { created: directoryStamp(cluster.proxyDir) !== before, log }
  } finally {
    await cluster.stop()
  }
}

const auditSeverities = (cluster: NginxCluster): Record<string, number> => {
  const totals: Record<string, number> = {}
  if (!existsSync(cluster.auditPath)) return totals
  for (const line of readFileSync(cluster.auditPath, "utf8").split("\n").filter(Boolean)) {
    const { severity } = JSON.parse(line) as { severity: Record<string, number> }
    for (const [name, count] of Object.entries(severity)) totals[name] = (totals[name] ?? 0) + count
  }
  return totals
}

describe("upstream bodies, deadlines, buffering and log level", () => {
  it("never announces a body length to the external upstream for an HTTP/2 GET with a body", async () => {
    for (const config of ["contingency", "interim"] as const) {
      const cluster = await startCluster({ config, withSanitizer: false })
      try {
        for (const body of ["x", "payload", "y".repeat(8 * 1024)]) {
          const before = cluster.requests.external.length
          const status = await getWithHttp2Body(cluster.httpsPort, body)
          assert.ok(status === 200 || status === 400, `${config}: status ${status}`)
          for (const received of cluster.requests.external.slice(before)) {
            assert.equal(received.headers["content-length"], undefined, config)
            assert.equal(received.headers["transfer-encoding"], undefined, config)
            assert.equal(received.body, "")
          }
        }
      } finally {
        await cluster.stop()
      }
    }
  })

  it("lets a 3 s GitHub callback return its session cookie while /v1/ keeps the short limit", async () => {
    const slowCallback: UpstreamHandler = (captured, response) => {
      if (!captured.url.startsWith("/auth/")) return defaultApiHandler(captured, response)
      if (captured.url.startsWith("/auth/never")) return
      setTimeout(() => defaultApiHandler(captured, response), 3_000)
    }
    for (const config of ["edge", "contingency", "interim"] as const) {
      const cluster = await startCluster({
        config,
        withSanitizer: false,
        handlers: { api: slowCallback },
      })
      try {
        const [callback, slowApi, stuck] = await Promise.all([
          timed(request({ port: cluster.httpsPort, path: "/auth/callback/github?code=c&state=s" })),
          timed(request({ port: cluster.httpsPort, path: "/v1/slow" })),
          config === "edge"
            ? timed(request({ port: cluster.httpsPort, path: "/auth/never" }))
            : undefined,
        ])
        assert.equal(callback.value.status, 200, config)
        assert.match(String(callback.value.headers["set-cookie"]), /^session=local-session/)
        assertOwnResponse(slowApi.value, 503, "unavailable")
        assert.ok(slowApi.elapsed < 2_900, `/v1/ took ${slowApi.elapsed} ms`)
        if (stuck) {
          assertOwnResponse(stuck.value, 503, "unavailable")
          assert.ok(stuck.elapsed < 18_000, `/auth/ took ${stuck.elapsed} ms`)
        }
      } finally {
        await cluster.stop()
      }
    }
  })

  it("gives up on RUM and external targets that accept the request and never answer", async () => {
    const cluster = await startCluster({
      config: "contingency",
      withSanitizer: false,
      handlers: { rum: neverAnswers, external: neverAnswers },
    })
    try {
      const deadline = <T,>(run: Promise<T>): Promise<T> =>
        Promise.race([
          run,
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error("no answer within 14 s")), 14_000).unref()
          ),
        ])
      const [rum, page] = await Promise.allSettled([
        deadline(
          timed(
            request({
              port: cluster.httpsPort,
              path: "/rum/v1/traces",
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Origin: "https://alfredopetri.dev.br",
              },
              body: "{}",
            })
          )
        ),
        deadline(timed(request({ port: cluster.httpsPort, path: "/pt-br" }))),
      ])
      assert.equal(rum.status, "fulfilled", "RUM without its own deadline")
      assert.equal(page.status, "fulfilled", "external target without its own deadline")
      assertOwnResponse(rum.value.value, 503, "unavailable")
      assertOwnResponse(page.value.value, 503, "unavailable")
      assert.ok(rum.value.elapsed < 7_000, `RUM took ${rum.value.elapsed} ms`)
      assert.ok(page.value.elapsed < 12_000, `external took ${page.value.elapsed} ms`)
    } finally {
      await cluster.stop()
    }
  })

  it("keeps large API responses to a slow client out of proxy_temp_path, unlike the Nginx default", async () => {
    for (const [path, snippet] of [
      ["/v1/large", "api-proxy.conf"],
      ["/auth/large", "auth-proxy.conf"],
    ] as const) {
      const current = await tempFilesAfterSlowRead(path, {})
      assert.equal(current.created, false, path)
      assert.equal(current.log.includes("buffered to a temporary file"), false, path)

      const config = readSnippet(snippet)
      const mutation = config.replace("proxy_max_temp_file_size 0;", "")
      assert.notEqual(mutation, config)
      const mutated = await tempFilesAfterSlowRead(path, { [`snippets/${snippet}`]: mutation })
      assert.ok(mutated.created, `${path}: the mutation left no temporary file`)
      assert.match(mutated.log, /\[warn\] upstream response is buffered to a temporary file/)
    }
  })

  it("proxies a valid RUM POST over HTTP/1.1 so the gateway accepts it with 200", async () => {
    const http11OnlyRum: UpstreamHandler = (captured, response) => {
      if (captured.httpVersion !== "1.1") {
        response.writeHead(400, { "content-type": "application/json" })
        response.end('{"error":{"code":"invalid_request"}}')
        return
      }
      response.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "rum=must-not-reach-browser; HttpOnly",
      })
      response.end("{}")
    }
    const body = JSON.stringify({ resourceSpans: [] })
    const post = (port: number) =>
      request({
        port,
        path: "/rum/v1/traces",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://alfredopetri.dev.br",
        },
        body,
      })
    for (const config of ["edge", "contingency"] as const) {
      const cluster = await startCluster({
        config,
        withSanitizer: false,
        handlers: { rum: http11OnlyRum },
      })
      try {
        const response = await post(cluster.httpsPort)
        assert.equal(response.status, 200, config)
        assert.equal(response.body, "{}")
        assert.equal(response.headers["set-cookie"], undefined)
        const captured = cluster.requests.rum.at(-1)
        assert.ok(captured, `${config}: no RUM upstream request`)
        assert.equal(captured.httpVersion, "1.1", config)
        assert.equal(captured.method, "POST")
        assert.equal(captured.body, body)
      } finally {
        await cluster.stop()
      }
    }

    const rumConfig = readSnippet("rum-proxy.conf")
    const mutation = rumConfig.replace("proxy_http_version 1.1;", "proxy_http_version 1.0;")
    assert.notEqual(mutation, rumConfig)
    const downgraded = await startCluster({
      config: "edge",
      withSanitizer: false,
      overrides: { "snippets/rum-proxy.conf": mutation },
      handlers: { rum: http11OnlyRum },
    })
    try {
      const response = await post(downgraded.httpsPort)
      assert.equal(response.status, 400)
      assert.equal(downgraded.requests.rum.at(-1)?.httpVersion, "1.0")
    } finally {
      await downgraded.stop()
    }
  })

  it("logs from warn up: info events never reach the sanitizer and errors still do", async () => {
    const cluster = await startCluster({ config: "edge" })
    try {
      // Nginx reports an abandoned upstream request at info.
      await new Promise<void>((resolve, reject) => {
        const socket = tls.connect({
          host: "127.0.0.1",
          port: cluster.httpsPort,
          servername: "alfredopetri.dev.br",
          rejectUnauthorized: false,
        })
        socket.once("error", reject)
        socket.once("close", () => resolve())
        socket.once("secureConnect", () => {
          socket.write("GET /v1/slow HTTP/1.1\r\nHost: alfredopetri.dev.br\r\n\r\n")
          setTimeout(() => socket.destroy(), 200)
        })
      })
      await new Promise((resolve) => setTimeout(resolve, 300))
      assert.equal(
        (await request({ port: cluster.httpsPort, path: "/v1/trigger-error" })).status,
        503
      )
      const severities = await waitFor(
        () => {
          const totals = auditSeverities(cluster)
          return totals.err ? totals : undefined
        },
        { timeoutMs: 2_000, message: "audited error" }
      )
      assert.deepEqual(Object.keys(severities), ["err"])
    } finally {
      await cluster.stop()
    }
  })
})
