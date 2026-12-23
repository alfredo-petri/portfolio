import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import https from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import tls from "node:tls"
import { describe, it } from "node:test"

import { filesContaining, request, startCluster } from "../helpers/nginx.mts"
import { startSanitizer, waitFor } from "../helpers/sanitizer.mts"

import { assertOwnResponse } from "./helpers.mts"

const at = <T,>(values: readonly T[], index: number): T => {
  const value = values.at(index)
  if (value === undefined) throw new Error(`missing item ${index}`)
  return value
}

const RUM_BODY = Buffer.from(JSON.stringify({ resourceSpans: [] }))

const sendChunkedRaw = ({
  port,
  method = "POST",
  path,
  headers = {},
  body,
}: {
  port: number
  method?: string
  path: string
  headers?: Record<string, string>
  body: Buffer
}): Promise<{ status: number; raw: string }> =>
  new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: "127.0.0.1",
      port,
      servername: "alfredopetri.dev.br",
      rejectUnauthorized: false,
    })
    let response = ""
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error("chunked request timed out"))
    }, 5_000)
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.on("data", (chunk: Buffer) => {
      response += chunk.toString("utf8")
    })
    socket.on("end", () => {
      clearTimeout(timer)
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(response)?.[1] ?? 0), raw: response })
    })
    socket.once("secureConnect", () => {
      const head = [
        `${method} ${path} HTTP/1.1`,
        "Host: alfredopetri.dev.br",
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        "Transfer-Encoding: chunked",
        "Connection: close",
        "",
        "",
      ].join("\r\n")
      let encoded = ""
      const pieces = [body.subarray(0, 3), body.subarray(3)]
      for (const piece of pieces) {
        encoded += `${piece.length.toString(16)}\r\n${piece.toString("utf8")}\r\n`
      }
      socket.write(head + encoded + "0\r\n\r\n")
    })
  })

describe("P3n review class 2 hardening", () => {
  it("own responses are JSON with HSTS and no-store; 429 uses the API contract with Retry-After", async () => {
    const cluster = await startCluster({ config: "edge", withSanitizer: false })
    try {
      const tooLarge = await request({
        port: cluster.httpsPort,
        path: "/v1/contact-messages",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: Buffer.alloc(64 * 1024 + 1, "a"),
        localAddress: "127.0.0.90",
      })
      assertOwnResponse(tooLarge, 413, "payload_too_large")

      const health = await request({ port: cluster.httpsPort, path: "/HEALTH/ready" })
      assertOwnResponse(health, 404, "not_found")
      assert.equal(
        cluster.requests.api.some((entry) => entry.url.toLowerCase().includes("health")),
        false
      )

      const mcp = await request({ port: cluster.httpsPort, path: "/mcp/ping" })
      assertOwnResponse(mcp, 404, "not_found")

      const method = await request({
        port: cluster.httpsPort,
        path: "/rum/v1/traces",
        method: "GET",
      })
      assertOwnResponse(method, 405, "bad_request")

      const media = await request({
        port: cluster.httpsPort,
        path: "/rum/v1/traces",
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: RUM_BODY,
      })
      assertOwnResponse(media, 415, "unsupported_media_type")

      const origin = await request({
        port: cluster.httpsPort,
        path: "/rum/v1/traces",
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: RUM_BODY,
      })
      assertOwnResponse(origin, 403, "origin_not_allowed")

      const query = await request({
        port: cluster.httpsPort,
        path: "/rum/v1/traces?x=1",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: RUM_BODY,
      })
      assertOwnResponse(query, 400, "bad_request")

      const burst = await Promise.all(
        Array.from({ length: 10 }, () =>
          request({
            port: cluster.httpsPort,
            path: "/v1/contact-messages",
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
            localAddress: "127.0.0.91",
          })
        )
      )
      const limited = burst.find((response) => response.status === 429)
      assert.ok(limited, `expected 429 in ${burst.map(({ status }) => status).join(",")}`)
      assertOwnResponse(limited, 429, "rate_limited")
      assert.ok(Number(limited.headers["retry-after"]) > 0)
    } finally {
      await cluster.stop()
    }
  })

  it("returns 503 own JSON when the RUM gateway is down or the API is slow", async () => {
    const missingRum = await startCluster({
      config: "edge",
      rumEnabled: false,
      withSanitizer: false,
    })
    try {
      const down = await request({
        port: missingRum.httpsPort,
        path: "/rum/v1/traces",
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://alfredopetri.dev.br" },
        body: RUM_BODY,
      })
      assertOwnResponse(down, 503, "unavailable")
    } finally {
      await missingRum.stop()
    }

    const slow = await startCluster({ config: "edge", withSanitizer: false })
    try {
      const started = Date.now()
      const response = await request({ port: slow.httpsPort, path: "/v1/slow" })
      assert.ok(Date.now() - started < 5_000)
      assertOwnResponse(response, 503, "unavailable")
    } finally {
      await slow.stop()
    }
  })

  it("encoded redirects preserve original encoding and Location exactly like Vercel", async () => {
    const cluster = await startCluster({ config: "edge", withSanitizer: false })
    try {
      const cases: Array<[string, number, string]> = [
        ["/pt-BR/a%20b", 307, "/pt-br/a%20b"],
        ["/pt-BR/a%3Fb", 307, "/pt-br/a%3Fb"],
        ["/pt-BR/a%23b/", 307, "/pt-br/a%23b"],
        ["/x%25y/", 308, "/x%25y"],
        ["/en/%0D/", 307, "/%0D"],
        ["/en/%C3%A7", 307, "/%C3%A7"],
        ["/pt-BR/%20?x=%3F%23", 307, "/pt-br/%20?x=%3F%23"],
        ["/x/%0D/", 308, "/x/%0D"],
        ["/en/a%20b?x=%23", 307, "/a%20b?x=%23"],
      ]
      for (const [path, status, location] of cases) {
        const response = await request({ port: cluster.httpsPort, path })
        assert.equal(response.status, status, path)
        assert.equal(response.headers.location, location, path)
      }
    } finally {
      await cluster.stop()
    }
  })

  it("external branches accept only GET/HEAD without a body and remove Range and If-Range together", async () => {
    for (const config of ["contingency", "interim"] as const) {
      const cluster = await startCluster({ config, withSanitizer: false })
      try {
        const before = cluster.requests.external.length
        const post = await request({
          port: cluster.httpsPort,
          path: "/",
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
        assertOwnResponse(post, 405, "bad_request")
        const getBody = await request({
          port: cluster.httpsPort,
          path: "/",
          method: "GET",
          body: "payload",
        })
        assertOwnResponse(getBody, 400, "bad_request")
        const chunked = await sendChunkedRaw({
          port: cluster.httpsPort,
          method: "GET",
          path: "/",
          body: Buffer.from("payload"),
        })
        assert.equal(chunked.status, 400, chunked.raw.slice(0, 300))
        assert.equal(cluster.requests.external.length, before)

        const head = await request({ port: cluster.httpsPort, path: "/", method: "HEAD" })
        assert.equal(head.status, 200)
        assert.equal(head.body, "")
        const range = await request({
          port: cluster.httpsPort,
          path: "/assets/app.js",
          headers: { Range: "bytes=0-3", "If-Range": '"etag"' },
        })
        assert.equal(range.status, 200)
        const received = at(cluster.requests.external, -1)
        assert.equal(received.method, "GET")
        assert.equal(received.headers.host, "portfolio-gules-omega-42.vercel.app")
        assert.equal(received.headers.range, undefined)
        assert.equal(received.headers["if-range"], undefined)
        assert.equal(received.body, "")
        assert.equal(at(cluster.requests.external, -2).method, "HEAD")
      } finally {
        await cluster.stop()
      }
    }
  })

  it("T42: detects temp-file buffering on 1 KiB client_body_buffer_size and never writes proxy temp files", async () => {
    const normal = await startCluster({ config: "edge", withSanitizer: true })
    try {
      const body = Buffer.alloc(55 * 1024, "z")
      const response = await request({
        port: normal.httpsPort,
        path: "/v1/admin/contact-messages/00000000-0000-0000-0000-000000000000/erasure",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        localAddress: "127.0.0.95",
      })
      assert.equal(response.status, 413)
      await new Promise((resolve) => setTimeout(resolve, 150))
      const normalLog = existsSync(normal.sanitizedPath)
        ? readFileSync(normal.sanitizedPath, "utf8")
        : ""
      assert.equal(normalLog.includes("buffered to a temporary file"), false)

      let finished = false
      const pending = request({ port: normal.httpsPort, path: "/v1/stream" }).then(
        (streamResponse) => {
          finished = true
          return streamResponse
        }
      )
      const seen: string[] = []
      while (!finished) {
        seen.push(...readdirSync(normal.proxyDir))
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      seen.push(...readdirSync(normal.proxyDir))
      const streamed = await pending
      assert.equal(streamed.status, 200)
      assert.equal(streamed.body.length, 12 * 1024)
      assert.deepEqual([...new Set(seen)], [])
      assert.deepEqual(readdirSync(normal.proxyDir), [])
      const afterLog = existsSync(normal.sanitizedPath)
        ? readFileSync(normal.sanitizedPath, "utf8")
        : ""
      assert.equal(afterLog.includes("upstream response is buffered to a temporary file"), false)
    } finally {
      await normal.stop()
    }

    const apexMutation = readFileSync(
      new URL("../../snippets/apex-common.conf", import.meta.url),
      "utf8"
    ).replace("client_body_buffer_size 128k;", "client_body_buffer_size 1k;")
    const mutated = await startCluster({
      config: "edge",
      overrides: { "snippets/apex-common.conf": apexMutation },
      withSanitizer: true,
    })
    try {
      const response = await request({
        port: mutated.httpsPort,
        path: "/v1/admin/contact-messages/00000000-0000-0000-0000-000000000000/erasure",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: Buffer.alloc(55 * 1024, "q"),
        localAddress: "127.0.0.96",
      })
      assert.equal(response.status, 413)
      const log = await waitFor(
        () => {
          if (!existsSync(mutated.sanitizedPath)) return undefined
          const content = readFileSync(mutated.sanitizedPath, "utf8")
          return content.includes("buffered to a temporary file") ? content : undefined
        },
        { timeoutMs: 2_000, message: "temp-file buffering warning" }
      )
      assert.match(log, /a client request body is buffered to a temporary file/)
    } finally {
      await mutated.stop()
    }
  })

  it("production external-target.conf passes nginx -t and the fake HTTPS target verifies the certificate", async () => {
    const production = await startCluster({
      config: "contingency",
      useProductionExternalTarget: true,
      withSanitizer: false,
    })
    try {
      assert.match(production.nginxConfigTest(), /syntax is ok/)
    } finally {
      await production.stop()
    }

    const certDir = mkdtempSync(join(tmpdir(), "portfolio-nginx-ca-"))
    const openssl = (...args: string[]) => {
      const result = spawnSync("openssl", args, { encoding: "utf8" })
      if (result.status !== 0) throw new Error(result.stderr || result.error?.message)
    }
    try {
      openssl(
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(certDir, "ca.key"),
        "-out",
        join(certDir, "ca.crt"),
        "-days",
        "2",
        "-subj",
        "/CN=Portfolio Test CA"
      )
      openssl(
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(certDir, "server.key"),
        "-out",
        join(certDir, "server.csr"),
        "-subj",
        "/CN=portfolio-gules-omega-42.vercel.app"
      )
      writeFileSync(
        join(certDir, "san.cnf"),
        "subjectAltName=DNS:portfolio-gules-omega-42.vercel.app\nbasicConstraints=CA:FALSE\n"
      )
      openssl(
        "x509",
        "-req",
        "-in",
        join(certDir, "server.csr"),
        "-CA",
        join(certDir, "ca.crt"),
        "-CAkey",
        join(certDir, "ca.key"),
        "-CAcreateserial",
        "-out",
        join(certDir, "server.crt"),
        "-days",
        "2",
        "-sha256",
        "-extfile",
        join(certDir, "san.cnf")
      )

      const startTlsCluster = async (hostName: string) => {
        const cluster = await startCluster({
          config: "contingency",
          overrides: {
            "external-target.conf": `set $portfolio_external_host "${hostName}";\nset $portfolio_external_base "https://unix:/run/portfolio/external-tls.sock:";\n`,
          },
          caFile: join(certDir, "ca.crt"),
          withSanitizer: false,
        })
        const seen: string[] = []
        const server = https.createServer(
          {
            key: readFileSync(join(certDir, "server.key")),
            cert: readFileSync(join(certDir, "server.crt")),
          },
          (req, res) => {
            seen.push(req.url ?? "")
            res.writeHead(200, { "content-type": "text/html" })
            res.end(`tls ${req.url}`)
          }
        )
        const socketPath = join(cluster.runDir, "external-tls.sock")
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject)
          server.listen(socketPath, () => resolve())
        })
        chmodSync(socketPath, 0o666)
        return { cluster, server, seen }
      }

      const good = await startTlsCluster("portfolio-gules-omega-42.vercel.app")
      try {
        const response = await request({ port: good.cluster.httpsPort, path: "/?a=%20" })
        assert.equal(response.status, 200)
        assert.equal(response.body, "tls /?a=%20")
        assert.deepEqual(good.seen, ["/?a=%20"])
      } finally {
        await new Promise<void>((resolve) => good.server.close(() => resolve()))
        await good.cluster.stop()
      }

      const wrong = await startTlsCluster("wrong.example")
      try {
        const response = await request({ port: wrong.cluster.httpsPort, path: "/" })
        assertOwnResponse(response, 503, "unavailable")
        assert.deepEqual(wrong.seen, [])
      } finally {
        await new Promise<void>((resolve) => wrong.server.close(() => resolve()))
        await wrong.cluster.stop()
      }
    } finally {
      rmSync(certDir, { recursive: true, force: true })
    }
  })

  it("restarts the sanitizer with Nginx active and discards errors into no raw file while it is down", async () => {
    const cluster = await startCluster({ config: "edge", withSanitizer: true })
    try {
      const trigger = (sentinel: string) =>
        request({
          port: cluster.httpsPort,
          path: `/v1/trigger-error?secret=${sentinel}`,
          headers: { Cookie: `session=${sentinel}` },
          localAddress: "127.0.0.97",
        })
      const firstSentinel = "FIRST_ERROR_SENTINEL"
      assertOwnResponse(await trigger(firstSentinel), 503, "unavailable")
      await waitFor(
        () => {
          if (!existsSync(cluster.sanitizedPath)) return undefined
          const text = readFileSync(cluster.sanitizedPath, "utf8")
          return text.includes("upstream prematurely closed connection") ? text : undefined
        },
        { timeoutMs: 2_000, message: "first sanitized error" }
      )
      assert.deepEqual(filesContaining(cluster.root, firstSentinel), [])
      const beforeSize = readFileSync(cluster.sanitizedPath, "utf8").length

      await cluster.stopSanitizer()
      assert.equal(existsSync(join(cluster.logDir, "nginx-error.sock")), false)
      assert.equal((await request({ port: cluster.httpsPort, path: "/" })).status, 200)

      const droppedSentinel = "DROPPED_ERROR_SENTINEL"
      assertOwnResponse(await trigger(droppedSentinel), 503, "unavailable")
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.deepEqual(filesContaining(cluster.root, droppedSentinel), [])
      assert.equal((await request({ port: cluster.httpsPort, path: "/" })).status, 200)

      const restarted = await startSanitizer({
        socketPath: join(cluster.logDir, "nginx-error.sock"),
        outputPath: cluster.sanitizedPath,
        auditPath: cluster.auditPath,
        flushIntervalMs: 50,
      })
      chmodSync(restarted.socketPath, 0o666)
      try {
        const restartedSentinel = "RESTARTED_ERROR_SENTINEL"
        assertOwnResponse(await trigger(restartedSentinel), 503, "unavailable")
        await waitFor(
          () => {
            const text = readFileSync(cluster.sanitizedPath, "utf8")
            return text.length > beforeSize ? text : undefined
          },
          { timeoutMs: 2_000, message: "restarted sanitizer output" }
        )
        assert.deepEqual(filesContaining(cluster.root, restartedSentinel), [])
      } finally {
        assert.equal(await restarted.stop(), 0)
      }
    } finally {
      await cluster.stop()
    }
  })

  it("does not block Nginx when the sanitizer socket queue is full", async () => {
    const cluster = await startCluster({ config: "edge", withSanitizer: true })
    const pid = cluster.sanitizer?.process.pid
    assert.ok(pid !== undefined, "sanitizer process")
    process.kill(pid, "SIGSTOP")
    try {
      const query = "x".repeat(900)
      const burst = await Promise.all(
        Array.from({ length: 220 }, () =>
          request({
            port: cluster.httpsPort,
            path: `/v1/trigger-error?q=${query}`,
            headers: { Cookie: "session=QUEUE_FULL_SENTINEL" },
            localAddress: "127.0.0.98",
          })
        )
      )
      assert.ok(burst.some(({ status }) => status === 503))
      const home = await request({ port: cluster.httpsPort, path: "/" })
      assert.equal(home.status, 200)
    } finally {
      process.kill(pid, "SIGCONT")
      await cluster.stop()
    }
  })

  it("handles crit and alert error levels, including the global error_log alert line", async () => {
    const critCluster = await startCluster({
      config: "edge",
      rumEnabled: false,
      withSanitizer: true,
    })
    try {
      const response = await request({
        port: critCluster.httpsPort,
        path: "/rum/v1/traces",
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://alfredopetri.dev.br" },
        body: RUM_BODY,
      })
      assertOwnResponse(response, 503, "unavailable")
      const text = await waitFor(
        () => {
          if (!existsSync(critCluster.sanitizedPath)) return undefined
          const content = readFileSync(critCluster.sanitizedPath, "utf8")
          return content.includes("connect to upstream failed") ? content : undefined
        },
        { timeoutMs: 2_000, message: "crit sanitized output" }
      )
      assert.match(text, /\[crit\]/)
      assert.match(text, /connect to upstream failed number=2/)
      assert.equal(text.includes("/run/portfolio/rum/a.sock"), false)
    } finally {
      await critCluster.stop()
    }

    const alertCluster = await startCluster({
      config: "edge",
      withSanitizer: false,
      globalErrorLog: true,
    })
    try {
      const sentinel = "ALERT_QUERY_SENTINEL"
      const response = await request({
        port: alertCluster.httpsPort,
        path: `/v1/trigger-error?secret=${sentinel}`,
        headers: { Cookie: `session=${sentinel}` },
        localAddress: "127.0.0.99",
      })
      assertOwnResponse(response, 503, "unavailable")
      const globalLog = await waitFor(
        () => {
          if (!existsSync(alertCluster.globalErrorLogPath)) return undefined
          const content = readFileSync(alertCluster.globalErrorLogPath, "utf8")
          return content.includes("[alert]") ? content : undefined
        },
        { timeoutMs: 2_000, message: "global error_log alert" }
      )
      assert.match(globalLog, /connect\(\) failed.*while logging to syslog/)
      assert.equal(globalLog.includes(sentinel), false)
      assert.equal((await request({ port: alertCluster.httpsPort, path: "/" })).status, 200)
    } finally {
      await alertCluster.stop()
    }
  })

  it("sanitizes a real Nginx error carrying a 2,048-byte hostile query under 100 ms", async () => {
    const cluster = await startCluster({ config: "edge", withSanitizer: true })
    try {
      const sentinel = "REAL_NGINX_WEIRD_SENTINEL"
      const hostile = `${'\\"'.repeat(1024)}${sentinel}`.slice(0, 2048)
      const status = await new Promise<number>((resolve, reject) => {
        const socket = tls.connect({
          host: "127.0.0.1",
          port: cluster.httpsPort,
          servername: "alfredopetri.dev.br",
          rejectUnauthorized: false,
        })
        let response = ""
        socket.once("error", reject)
        socket.on("data", (chunk: Buffer) => {
          response += chunk.toString("utf8")
        })
        socket.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(response)?.[1] ?? 0)))
        socket.once("secureConnect", () => {
          const request = [
            `GET /v1/trigger-error?q=${hostile} HTTP/1.1`,
            "Host: alfredopetri.dev.br",
            `Cookie: session=${sentinel}`,
            "Connection: close",
            "",
            "",
          ].join("\r\n")
          socket.write(request)
        })
      })
      assert.ok(status >= 400 && status < 600)
      await waitFor(
        () => {
          if (!existsSync(cluster.sanitizedPath)) return undefined
          const text = readFileSync(cluster.sanitizedPath, "utf8")
          return text.includes("upstream prematurely closed") ? true : undefined
        },
        { timeoutMs: 100, message: "real Nginx sanitized error under 100 ms" }
      )
      assert.deepEqual(filesContaining(cluster.root, sentinel), [])
    } finally {
      await cluster.stop()
    }
  })
})
