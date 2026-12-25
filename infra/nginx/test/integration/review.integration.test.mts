import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import http2 from "node:http2"
import tls from "node:tls"
import { describe, it } from "node:test"

import { request, startCluster, type NginxCluster } from "../helpers/nginx.mts"
import { assertOwnResponse } from "./helpers.mts"

const at = <T,>(values: readonly T[], index: number): T => {
  const value = values.at(index)
  if (value === undefined) throw new Error(`missing item ${index}`)
  return value
}

const sendChunked = ({
  port,
  path,
  headers = {},
  body,
}: {
  port: number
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
      const status = Number(/^HTTP\/1\.1 (\d+)/.exec(response)?.[1] ?? 0)
      resolve({ status, raw: response })
    })
    socket.once("secureConnect", () => {
      const lines = [
        `POST ${path} HTTP/1.1`,
        "Host: alfredopetri.dev.br",
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        "Transfer-Encoding: chunked",
        "Connection: close",
        "",
        "",
      ].join("\r\n")
      const pieces = [
        body.subarray(0, 7),
        body.subarray(7, body.length - 2),
        body.subarray(body.length - 2),
      ]
      let encoded = ""
      for (const piece of pieces) {
        encoded += `${piece.length.toString(16)}\r\n${piece.toString("utf8")}\r\n`
      }
      socket.write(lines + encoded + "0\r\n\r\n")
    })
  })

const sendHttp2 = ({
  port,
  path,
  headers = {},
  body,
}: {
  port: number
  path: string
  headers?: Record<string, string>
  body: Buffer
}): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const client = http2.connect(`https://127.0.0.1:${port}`, {
      servername: "alfredopetri.dev.br",
      rejectUnauthorized: false,
    })
    const timer = setTimeout(() => {
      client.destroy()
      reject(new Error("http2 request timed out"))
    }, 5_000)
    client.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    client.once("connect", () => {
      const requestHeaders: Record<string, string> = {
        ":method": "POST",
        ":path": path,
        ...headers,
      }
      const request = client.request(requestHeaders)
      let status = 0
      const chunks: Buffer[] = []
      request.on("response", (responseHeaders) => {
        status = Number(responseHeaders[":status"] ?? 0)
      })
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        clearTimeout(timer)
        client.close()
        resolve({ status, body: Buffer.concat(chunks).toString("utf8") })
      })
      request.on("error", reject)
      request.end(body)
    })
  })

const bodyFor = (marker: string) =>
  Buffer.concat([
    Buffer.from(`{"marker":"${marker}","nested":"`),
    Buffer.from(`\r\nGET /${marker}-smuggled HTTP/1.1\r\nHost: evil.example\r\n\r\n`),
    Buffer.from('"}'),
  ])

const sendRawTls = (port: number, rawRequest: string): Promise<{ status: number; raw: string }> =>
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
      reject(new Error("raw request timed out"))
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
    socket.once("secureConnect", () => socket.write(rawRequest))
  })

const assertSmuggling = async (
  cluster: NginxCluster,
  target: "rum" | "api",
  mark: string
): Promise<void> => {
  const requests = target === "rum" ? cluster.requests.rum : cluster.requests.api
  const path = target === "rum" ? "/rum/v1/traces" : "/v1/contact-messages"
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(target === "rum" ? { Origin: "https://alfredopetri.dev.br" } : {}),
  }
  const body = bodyFor(`${mark}-chunked`)
  const beforeChunked = requests.length
  const chunked = await sendChunked({ port: cluster.httpsPort, path, headers, body })
  assert.equal(chunked.status, 200, chunked.raw.slice(0, 800))
  assert.equal(requests.length, beforeChunked + 1, `${mark}: chunked produced extra requests`)
  const receivedChunked = at(requests, beforeChunked)
  assert.equal(receivedChunked.body, body.toString("utf8"), `${mark}: chunked body corrupted`)
  assert.equal(
    receivedChunked.headers["content-length"],
    String(body.length),
    `${mark}: chunked upstream Content-Length`
  )
  assert.equal(
    requests.some((request) => request.url.includes("smuggled")),
    false,
    `${mark}: embedded request reached upstream`
  )

  const h2Body = bodyFor(`${mark}-h2`)
  const beforeH2 = requests.length
  const h2 = await sendHttp2({ port: cluster.httpsPort, path, headers, body: h2Body })
  assert.equal(h2.status, 200)
  assert.equal(requests.length, beforeH2 + 1, `${mark}: HTTP/2 produced extra requests`)
  const receivedH2 = at(requests, beforeH2)
  assert.equal(receivedH2.body, h2Body.toString("utf8"), `${mark}: HTTP/2 body corrupted`)
  assert.equal(
    receivedH2.headers["content-length"],
    String(h2Body.length),
    `${mark}: HTTP/2 upstream Content-Length`
  )
}

describe("P3n review reproductions and security matrix", () => {
  it("needs the decoded separator guard to keep /v1 local", async () => {
    const original = readFileSync(
      new URL("../../snippets/apex-common.conf", import.meta.url),
      "utf8"
    )
    const guard =
      'location ~* "^(?:/|\\x5c|%2f|%5c)+v1(?:[/?#;]|\\x5c|%[0-9a-f]{2}|[[:space:]]|$)" {'
    assert.ok(original.includes(guard))
    const mutation = original.replace(guard, "location ~* ^/+v1(?:/|$) {")
    assert.notEqual(mutation, original)
    const cluster = await startCluster({
      config: "contingency",
      withSanitizer: false,
      overrides: { "snippets/apex-common.conf": mutation },
    })
    try {
      const response = await request({
        port: cluster.httpsPort,
        path: "/v1%5ccontact-messages",
      })
      assert.equal(response.status, 200)
      assert.match(response.body, /^external /)
      assert.equal(
        cluster.requests.external.some((entry) => entry.url === "/v1%5ccontact-messages"),
        true
      )
    } finally {
      await cluster.stop()
    }
  })

  it("B1: chunked and HTTP/2 bodies do not smuggle requests into /rum/ or /v1/ on edge and contingency", async () => {
    for (const config of ["edge", "contingency"] as const) {
      const cluster = await startCluster({ config, withSanitizer: false })
      try {
        await assertSmuggling(cluster, "rum", config)
        await assertSmuggling(cluster, "api", config)
      } finally {
        await cluster.stop()
      }
    }
  })

  it("rejects mixed double-encoded dot segments after decoded %3f or %0a before any upstream", async () => {
    const paths = [
      "/foo%3f/%25%32%65%25%32%65/bar",
      "/v1%3f/%25%32%65%25%32%65/x",
      "/v1/a%3Fb/%25%32%65%25%32%65/x",
      "/foo%0a/%25%32%65%25%32%65/bar",
      "/foo%0a%3f/%25%32%65%25%32%65/bar",
      "/v1%0a/%25%32%65%25%32%65/x",
      "/v1%0a%3f/%25%32%65%25%32%65/x",
    ]
    for (const config of ["edge", "contingency", "interim"] as const) {
      const cluster = await startCluster({ config, withSanitizer: false })
      try {
        const before = {
          web: cluster.requests.web.length,
          api: cluster.requests.api.length,
          rum: cluster.requests.rum.length,
          external: cluster.requests.external.length,
        }
        for (const path of paths) {
          const response = await request({
            port: cluster.httpsPort,
            path,
            localAddress: "127.0.0.70",
          })
          assertOwnResponse(response, 400, "bad_request")
          assert.equal(JSON.parse(response.body).error.code, "bad_request", `${config} ${path}`)
        }
        assert.equal(cluster.requests.web.length, before.web, `${config} web upstream request`)
        assert.equal(cluster.requests.api.length, before.api, `${config} api upstream request`)
        assert.equal(cluster.requests.rum.length, before.rum, `${config} rum upstream request`)
        assert.equal(
          cluster.requests.external.length,
          before.external,
          `${config} external upstream request`
        )
        const callback = await request({
          port: cluster.httpsPort,
          path: "/auth/callback?next=/../x",
          localAddress: "127.0.0.70",
        })
        assert.equal(callback.status, 200, `${config} callback query must stay allowed`)
        const doubleEncodedSlash = await request({
          port: cluster.httpsPort,
          path: "/v1%252f/contact-messages",
          localAddress: "127.0.0.70",
        })
        assert.equal(
          doubleEncodedSlash.body.startsWith("external "),
          false,
          `${config} /v1%252f must stay local`
        )
      } finally {
        await cluster.stop()
      }
    }
  })

  it("B4: external branches never forward internal paths in any case, double-slash or encoded form", async () => {
    const attacks: Array<{ method: string; path: string; body?: string }> = [
      { method: "GET", path: "/V1/contact-messages" },
      { method: "POST", path: "/v1/contact-messages", body: "{}" },
      { method: "GET", path: "//v1//contact-messages" },
      { method: "GET", path: "/%76%31/contact-messages" },
      { method: "GET", path: "/v1%2fcontact-messages" },
      { method: "GET", path: "/./v1/contact-messages" },
      { method: "GET", path: "/Auth/session" },
      { method: "GET", path: "//auth//session" },
      { method: "GET", path: "/%61uth/session" },
      { method: "GET", path: "/auth%2fsession" },
      {
        method: "POST",
        path: "/RUM/v1/traces",
        body: JSON.stringify({ resourceSpans: [] }),
      },
      {
        method: "POST",
        path: "//rum//v1//traces",
        body: JSON.stringify({ resourceSpans: [] }),
      },
      { method: "POST", path: "/%72um/v1/traces", body: JSON.stringify({ resourceSpans: [] }) },
      {
        method: "POST",
        path: "/rum/v1/%74races",
        body: JSON.stringify({ resourceSpans: [] }),
      },
      { method: "GET", path: "/HEALTH/ready" },
      { method: "GET", path: "//health//ready" },
      { method: "GET", path: "/%68ealth/ready" },
      { method: "GET", path: "/MCP/ping" },
      { method: "GET", path: "//mcp//ping" },
      { method: "GET", path: "/%6dcp/ping" },
      { method: "GET", path: "/../v1/contact-messages" },
      { method: "GET", path: "/v1/%2e%2e/contact-messages" },
      { method: "GET", path: "/mcp/%2e%2e/../v1/contact-messages" },
      { method: "POST", path: "/rum/./v1/traces", body: JSON.stringify({ resourceSpans: [] }) },
      { method: "POST", path: "/rum/v1/../v1/traces", body: JSON.stringify({ resourceSpans: [] }) },
      { method: "POST", path: "/RUM//V1//TRACES", body: JSON.stringify({ resourceSpans: [] }) },
      { method: "GET", path: "/%2Fv1%2Fcontact-messages" },
      { method: "GET", path: "/%2F%2Fhealth%2Fready" },
      { method: "GET", path: "/v1%5ccontact-messages" },
      { method: "GET", path: "/v1%252fcontact-messages" },
      { method: "GET", path: "/%5cv1/contact-messages" },
      { method: "GET", path: "/%255cv1/contact-messages" },
      { method: "POST", path: "/v1%252fcontact-messages", body: "{}" },
      { method: "GET", path: "/%5cAuth/session" },
      { method: "POST", path: "/%5cRUM/v1/traces", body: JSON.stringify({ resourceSpans: [] }) },
      { method: "GET", path: "/V1\\contact-messages" },
      { method: "GET", path: "/v1;foo/contact-messages" },
      { method: "GET", path: "/v1%3bfoo/contact-messages" },
      { method: "GET", path: "/v1%09/contact-messages" },
      { method: "GET", path: "/auth%5csession" },
      { method: "GET", path: "/auth;foo/session" },
      { method: "POST", path: "/rum%5cv1%5ctraces", body: JSON.stringify({ resourceSpans: [] }) },
      { method: "POST", path: "/rum;foo/v1/traces", body: JSON.stringify({ resourceSpans: [] }) },
      { method: "GET", path: "/health%5cready" },
      { method: "GET", path: "/mcp%5cping" },
    ]
    for (const config of ["interim", "contingency"] as const) {
      const cluster = await startCluster({ config, withSanitizer: false })
      try {
        const externalBefore = cluster.requests.external.length
        for (const attack of attacks) {
          const response = await request({
            port: cluster.httpsPort,
            path: attack.path,
            method: attack.method,
            headers: {
              ...(attack.method === "POST"
                ? { "Content-Type": "application/json", Origin: "https://alfredopetri.dev.br" }
                : {}),
            },
            body: attack.body,
            localAddress: "127.0.0.70",
          })
          assert.equal(
            response.body.startsWith("external "),
            false,
            `${config} ${attack.method} ${attack.path} went external`
          )
        }
        assert.equal(
          cluster.requests.external.length,
          externalBefore,
          `${config} external upstream received protected-path requests`
        )
      } finally {
        await cluster.stop()
      }
    }
  })

  it("applies the same RUM matrix and bursts on edge and contingency without side effects", async () => {
    const rumBody = Buffer.from(JSON.stringify({ resourceSpans: [] }))
    for (const config of ["edge", "contingency"] as const) {
      const cluster = await startCluster({ config, withSanitizer: false })
      try {
        const externalBefore = cluster.requests.external.length
        const valid = await request({
          port: cluster.httpsPort,
          path: "/rum/v1/traces",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://alfredopetri.dev.br",
            Cookie: "session=RUM_COOKIE_SENTINEL",
            Authorization: "Bearer RUM_AUTH_SENTINEL",
            "X-Forwarded-For": "203.0.113.55",
            "X-Forwarded-Custom": "RUM_XFF_SENTINEL",
            Forwarded: "for=203.0.113.55",
            "X-Real-IP": "203.0.113.55",
          },
          body: rumBody,
          localAddress: "127.0.0.80",
        })
        assert.equal(valid.status, 200)
        const captured = at(cluster.requests.rum, -1)
        const serialized = JSON.stringify(captured.headers)
        for (const sentinel of [
          "RUM_COOKIE_SENTINEL",
          "RUM_AUTH_SENTINEL",
          "RUM_XFF_SENTINEL",
          "203.0.113.55",
        ]) {
          assert.equal(serialized.includes(sentinel), false, `${config}: ${sentinel} leaked`)
        }
        const invalid = await Promise.all([
          request({
            port: cluster.httpsPort,
            path: "/rum/v1/traces?x=1",
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: rumBody,
          }),
          request({ port: cluster.httpsPort, path: "/rum/v1/traces", method: "GET" }),
          request({
            port: cluster.httpsPort,
            path: "/rum/v1/traces",
            method: "POST",
            headers: { "Content-Type": "text/plain" },
            body: rumBody,
          }),
          request({
            port: cluster.httpsPort,
            path: "/rum/v1/traces",
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
            body: rumBody,
          }),
          request({
            port: cluster.httpsPort,
            path: "/rum/v1/traces",
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: "null" },
            body: rumBody,
          }),
          request({
            port: cluster.httpsPort,
            path: "/rum/v1/traces",
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: Buffer.alloc(64 * 1024 + 1, "a"),
          }),
          request({ port: cluster.httpsPort, path: "/rum/other" }),
        ])
        assertOwnResponse(at(invalid, 0), 400, "bad_request")
        assertOwnResponse(at(invalid, 1), 405, "bad_request")
        assertOwnResponse(at(invalid, 2), 415, "unsupported_media_type")
        assertOwnResponse(at(invalid, 3), 403, "origin_not_allowed")
        assertOwnResponse(at(invalid, 4), 403, "origin_not_allowed")
        assertOwnResponse(at(invalid, 5), 413, "payload_too_large")
        assertOwnResponse(at(invalid, 6), 404, "not_found")

        const contactBurst = await Promise.all(
          Array.from({ length: 10 }, () =>
            request({
              port: cluster.httpsPort,
              path: "/v1/contact-messages",
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: "{}",
            })
          )
        )
        const contactLimited = contactBurst.find((response) => response.status === 429)
        assert.ok(contactLimited, `${config}: contact burst did not rate limit`)
        assertOwnResponse(contactLimited, 429, "rate_limited")
        assert.ok(Number(contactLimited.headers["retry-after"]) > 0)

        const rumBurst = await Promise.all(
          Array.from({ length: 26 }, () =>
            request({
              port: cluster.httpsPort,
              path: "/rum/v1/traces",
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Origin: "https://alfredopetri.dev.br",
              },
              body: rumBody,
            })
          )
        )
        const rumLimited = rumBurst.find((response) => response.status === 429)
        assert.ok(rumLimited, `${config}: RUM burst did not rate limit`)
        assertOwnResponse(rumLimited, 429, "rate_limited")
        assert.ok(Number(rumLimited.headers["retry-after"]) > 0)
        assert.equal(cluster.requests.external.length, externalBefore)
      } finally {
        await cluster.stop()
      }
    }
  })

  it("hostile pass attempts every location with methods, bodies, duplicate headers and traversal", async () => {
    const attempted: string[] = []
    for (const config of ["edge", "contingency", "interim"] as const) {
      const cluster = await startCluster({ config, withSanitizer: false })
      try {
        const externalBefore = cluster.requests.external.length
        const sentinels = {
          Cookie: "HOSTILE_COOKIE_SENTINEL",
          Authorization: "Bearer HOSTILE_AUTH_SENTINEL",
          "X-Forwarded-For": "203.0.113.200",
          "X-Forwarded-Custom": "HOSTILE_XFF_SENTINEL",
          Forwarded: "for=203.0.113.200",
          "X-Real-IP": "203.0.113.200",
          "X-Internal": "HOSTILE_INTERNAL_SENTINEL",
        }
        attempted.push(`${config} GET / and /pt-br and /assets/app.js with sentinels`)
        for (const path of ["/", "/pt-br", "/assets/app.js"]) {
          const response = await request({
            port: cluster.httpsPort,
            path,
            headers: sentinels,
            localAddress: "127.0.0.81",
          })
          assert.equal(response.status, 200, `${config} ${path}`)
        }

        attempted.push(`${config} API /v1/contact-messages POST with duplicate X-Forwarded-For`)
        const apiBefore = cluster.requests.api.length
        const raw = await sendRawTls(
          cluster.httpsPort,
          [
            "POST /v1/contact-messages HTTP/1.1",
            "Host: alfredopetri.dev.br",
            "Content-Type: application/json",
            "Content-Length: 2",
            "X-Forwarded-For: 203.0.113.1",
            "X-Forwarded-For: 198.51.100.2",
            "Cookie: session=LOCAL_SESSION_SENTINEL",
            "Connection: close",
            "",
            "",
            "{}",
          ].join("\r\n")
        )
        assert.equal(raw.status, 200)
        const apiRequest = at(cluster.requests.api, apiBefore)
        const forwarded = String(apiRequest.headers["x-forwarded-for"])
        assert.equal(forwarded.includes("203.0.113.1"), false)
        assert.equal(forwarded.includes("198.51.100.2"), false)
        assert.equal(apiRequest.headers.cookie, "session=LOCAL_SESSION_SENTINEL")

        attempted.push(`${config} /auth/session local and /rum/v1/traces valid/invalid`)
        const auth = await request({ port: cluster.httpsPort, path: "/Auth/session" })
        assert.equal(auth.status, 200)
        const rum = await request({
          port: cluster.httpsPort,
          path: "/rum/v1/traces",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://alfredopetri.dev.br",
            ...sentinels,
          },
          body: JSON.stringify({ resourceSpans: [] }),
          localAddress: "127.0.0.82",
        })
        assert.equal(rum.status, 200)
        const rumCaptured = at(cluster.requests.rum, -1)
        assert.equal(JSON.stringify(rumCaptured.headers).includes("HOSTILE_"), false)

        attempted.push(`${config} /rum/other, /health/ready, /mcp/anything local 404`)
        for (const path of ["/rum/other", "/health/ready", "/mcp/anything"]) {
          const response = await request({ port: cluster.httpsPort, path })
          assertOwnResponse(response, 404, "not_found")
        }
        attempted.push(`${config} traversal /v1/%2e%2e/contact-messages and /%2e%2e/etc/passwd`)
        for (const path of ["/v1/%2e%2e/contact-messages", "/%2e%2e/etc/passwd"]) {
          const response = await request({ port: cluster.httpsPort, path })
          assertOwnResponse(response, 400, "bad_request")
        }

        if (config !== "edge") {
          attempted.push(`${config} external methods POST/PUT/DELETE/OPTIONS and bodies`)
          for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "TRACE"]) {
            const response = await request({
              port: cluster.httpsPort,
              path: "/",
              method,
              headers: { "Content-Type": "application/json" },
              body: method === "OPTIONS" || method === "TRACE" ? undefined : "{}",
            })
            assertOwnResponse(response, 405, "bad_request")
          }
          const bodyGet = await request({
            port: cluster.httpsPort,
            path: "/",
            method: "GET",
            body: "payload",
          })
          assertOwnResponse(bodyGet, 400, "bad_request")
          const oversized = await request({
            port: cluster.httpsPort,
            path: "/",
            method: "GET",
            body: Buffer.alloc(64 * 1024 + 1, "x"),
          })
          assert.ok([400, 413].includes(oversized.status))
          assert.equal(oversized.headers["cache-control"], "no-store", "oversized own response")
          assert.equal(cluster.requests.external.length, externalBefore + 3)
          for (const request of cluster.requests.external.slice(externalBefore)) {
            assert.equal(request.method, "GET")
            assert.equal(request.body, "")
            assert.equal(JSON.stringify(request.headers).includes("HOSTILE_"), false)
            assert.equal(request.headers.cookie, undefined)
            assert.equal(JSON.stringify(request.headers).includes("203.0.113.200"), false)
          }
        } else {
          assert.equal(cluster.requests.external.length, 0)
        }
        const forbiddenExternal = cluster.requests.external
          .slice(externalBefore)
          .filter((request) => /^\/(?:v1|auth|rum|health|mcp)(?:\/|$)/i.test(request.url))
        assert.deepEqual(forbiddenExternal, [], `${config}: protected path reached external`)
        assert.ok(attempted.length > 0)
      } finally {
        await cluster.stop()
      }
    }
  })
})
