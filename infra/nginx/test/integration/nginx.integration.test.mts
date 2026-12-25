const at = <T,>(values: readonly T[], index: number): T => {
  const value = values.at(index)
  if (value === undefined) throw new Error(`missing item ${index}`)
  return value
}

import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"

import {
  EXPECTED_CHAINS,
  type ExpectedHop,
} from "../../../../apps/web/src/i18n/legacy-redirect-chains.ts"
import { findDuplicateConflicts } from "../../validate.mts"
import {
  directoryStamp,
  filesContaining,
  request,
  requestUnix,
  startCluster,
  type NginxCluster,
} from "../helpers/nginx.mts"
import { waitFor } from "../helpers/sanitizer.mts"

const RUM_BODY = Buffer.from(
  JSON.stringify({ resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [] }] })
)

const followChain = async (port: number, path: string): Promise<readonly ExpectedHop[]> => {
  const hops: ExpectedHop[] = []
  let current = path
  for (let index = 0; index < 5; index++) {
    const response = await request({ port, path: current, method: "GET" })
    const location = response.headers.location
    if (!location || response.status < 300 || response.status >= 400) return hops
    const target = new URL(location, "https://alfredopetri.dev.br")
    const sameOrigin = target.origin === "https://alfredopetri.dev.br"
    const locationPath = sameOrigin ? `${target.pathname}${target.search}` : target.href
    hops.push({ status: response.status, location: locationPath })
    if (!sameOrigin) return hops
    current = locationPath
  }
  throw new Error(`chain for ${path} exceeded five hops`)
}

describe("real Nginx edge and contingency (P3n)", () => {
  let cluster: NginxCluster

  before(async () => {
    cluster = await startCluster({ config: "edge", includeOtherSite: true })
  })

  after(async () => {
    await cluster?.stop()
  })

  it("passes nginx -t, preserves another vhost on the same listen and has no duplicate conflicts", async () => {
    assert.match(cluster.nginxConfigTest(), /syntax is ok/)
    assert.match(cluster.nginxConfigTest(), /test is successful/)
    const other = await request({
      port: cluster.httpsPort,
      hostHeader: "other.example",
      servername: "other.example",
      path: "/",
    })
    assert.equal(other.status, 200)
    assert.equal(other.body, "other-site")
    assert.deepEqual(findDuplicateConflicts(cluster.nginxDumpConfiguration()), [])
  })

  it("routes /, /pt-br, /v1/, /auth/ and /rum/v1/traces to their slot sockets and never exposes health, mcp or other RUM paths", async () => {
    const home = await request({ port: cluster.httpsPort, path: "/" })
    assert.equal(home.status, 200)
    assert.match(home.body, /^web \/$/)
    const pt = await request({ port: cluster.httpsPort, path: "/pt-br" })
    assert.equal(pt.status, 200)
    assert.match(pt.body, /^web \/pt-br$/)

    const apiBefore = cluster.requests.api.length
    const contact = await request({
      port: cluster.httpsPort,
      path: "/v1/contact-messages",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      localAddress: "127.0.0.2",
    })
    assert.equal(contact.status, 200)
    assert.equal(contact.body, '{"submission":"ok"}')

    const auth = await request({ port: cluster.httpsPort, path: "/auth/session" })
    assert.equal(auth.status, 200)
    assert.equal(auth.body, "auth")
    assert.deepEqual(auth.headers["set-cookie"], [
      "session=local-session; Secure; HttpOnly; SameSite=Lax; Path=/",
    ])

    const rum = await request({
      port: cluster.httpsPort,
      path: "/rum/v1/traces",
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://alfredopetri.dev.br" },
      body: RUM_BODY,
      localAddress: "127.0.0.3",
    })
    assert.equal(rum.status, 200)
    assert.equal(rum.body, "{}")
    assert.equal(rum.headers["access-control-allow-origin"], undefined)
    assert.equal(rum.headers["set-cookie"], undefined)

    assert.equal(cluster.requests.api.length, apiBefore + 2)
    for (const secretPath of ["/health/ready", "/health/live", "/mcp/anything", "/rum/other"]) {
      const response = await request({ port: cluster.httpsPort, path: secretPath })
      assert.equal(response.status, 404, secretPath)
    }
    assert.ok(firstRequestTo(cluster, "/health/ready") === undefined)
    assert.ok(firstRequestTo(cluster, "/mcp/anything") === undefined)
    assert.ok(firstRequestTo(cluster, "/rum/other") === undefined)
  })

  it("redirects www and HTTP to the apex with exact path/query and serves every declared chain with 307/308", async () => {
    const www = await request({
      port: cluster.httpsPort,
      hostHeader: "www.alfredopetri.dev.br",
      servername: "www.alfredopetri.dev.br",
      path: "/pt-BR/?ref=cv",
    })
    assert.equal(www.status, 301)
    assert.equal(www.headers.location, "https://alfredopetri.dev.br/pt-BR/?ref=cv")

    const plain = await request({
      port: cluster.httpPort,
      protocol: "http",
      path: "/foo?bar=1",
    })
    assert.equal(plain.status, 301)
    assert.equal(plain.headers.location, "https://alfredopetri.dev.br/foo?bar=1")

    const acme = await request({
      port: cluster.httpPort,
      protocol: "http",
      path: "/.well-known/acme-challenge/token-test",
    })
    assert.equal(acme.status, 200)
    assert.equal(acme.body, "acme-token")

    for (const [path, expected] of EXPECTED_CHAINS) {
      assert.deepEqual(await followChain(cluster.httpsPort, path), expected, path)
    }
  })

  it("overwrites X-Forwarded-For for the API instead of appending the client value", async () => {
    const apiCount = cluster.requests.api.length
    const response = await request({
      port: cluster.httpsPort,
      path: "/v1/contact-messages",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.9, 198.51.100.1",
        "X-Forwarded-Host": "evil.example",
        "X-Forwarded-Proto": "http",
        "X-Forwarded-Port": "1234",
        "X-Forwarded-Prefix": "/evil",
        "X-Forwarded-Ssl": "off",
        "X-Real-IP": "198.51.100.1",
        Forwarded: "for=198.51.100.1;proto=http",
        Cookie: "session=SESSION_SENTINEL",
        Authorization: "Bearer AUTH_SENTINEL",
      },
      body: "{}",
      localAddress: "127.0.0.4",
    })
    assert.equal(response.status, 200)
    const received = at(cluster.requests.api, apiCount)
    const forwardedFor = String(received.headers["x-forwarded-for"])
    assert.match(forwardedFor, /^\d{1,3}(?:\.\d{1,3}){3}$/)
    assert.equal(forwardedFor.includes("203.0.113.9"), false)
    assert.equal(forwardedFor.includes("198.51.100.1"), false)
    assert.equal(received.headers["x-real-ip"], forwardedFor)
    assert.equal(received.headers["x-forwarded-proto"], "https")
    assert.equal(received.headers["x-forwarded-host"], "alfredopetri.dev.br")
    assert.equal(received.headers["x-forwarded-port"], "443")
    assert.equal(received.headers["x-forwarded-prefix"] ?? "", "")
    assert.equal(received.headers["x-forwarded-ssl"] ?? "", "")
    assert.equal(received.headers.forwarded ?? "", "")
    assert.equal(received.headers["x-api-key"], undefined)
    assert.equal(received.headers.cookie, "session=SESSION_SENTINEL")
    assert.equal(received.headers.authorization, "Bearer AUTH_SENTINEL")
  })

  it("enforces the RUM contract at the edge and strips transport headers before the gateway", async () => {
    const before = cluster.requests.rum.length
    const response = await request({
      port: cluster.httpsPort,
      path: "/rum/v1/traces?query=QUERY_SENTINEL",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: RUM_BODY,
      localAddress: "127.0.0.30",
    })
    assert.equal(response.status, 400)

    const wrongMethod = await request({
      port: cluster.httpsPort,
      path: "/rum/v1/traces",
      method: "GET",
      localAddress: "127.0.0.30",
    })
    assert.equal(wrongMethod.status, 405)

    const wrongType = await request({
      port: cluster.httpsPort,
      path: "/rum/v1/traces",
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: RUM_BODY,
      localAddress: "127.0.0.30",
    })
    assert.equal(wrongType.status, 415)

    for (const origin of ["https://evil.example", "null"]) {
      const rejected = await request({
        port: cluster.httpsPort,
        path: "/rum/v1/traces",
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: RUM_BODY,
        localAddress: "127.0.0.30",
      })
      assert.equal(rejected.status, 403, origin)
    }
    assert.equal(cluster.requests.rum.length, before)

    const valid = await request({
      port: cluster.httpsPort,
      path: "/rum/v1/traces",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://alfredopetri.dev.br",
        Cookie: "rum_cookie=COOKIE_SENTINEL",
        Authorization: "Bearer AUTH_SENTINEL",
        "Proxy-Authorization": "Basic PROXY_AUTH_SENTINEL",
        "X-Api-Key": "API_KEY_SENTINEL",
        "X-Forwarded-For": "203.0.113.44",
        "X-Forwarded-Host": "evil.example",
        "X-Forwarded-Custom": "XFF_SENTINEL",
        Forwarded: "for=203.0.113.44",
        "X-Real-IP": "203.0.113.44",
        Referer: "https://ref.example/REFERER_SENTINEL",
        "User-Agent": "UA_SENTINEL",
      },
      body: RUM_BODY,
      localAddress: "127.0.0.30",
    })
    assert.equal(valid.status, 200)
    assert.equal(cluster.requests.rum.length, before + 1)
    const received = at(cluster.requests.rum, -1)
    assert.equal(received.body, RUM_BODY.toString("utf8"))
    assert.equal(received.headers.origin, "https://alfredopetri.dev.br")
    assert.equal(received.headers["content-type"], "application/json")
    const serialized = JSON.stringify(received.headers)
    for (const sentinel of [
      "COOKIE_SENTINEL",
      "AUTH_SENTINEL",
      "PROXY_AUTH_SENTINEL",
      "API_KEY_SENTINEL",
      "XFF_SENTINEL",
      "203.0.113.44",
      "REFERER_SENTINEL",
      "UA_SENTINEL",
    ]) {
      assert.equal(serialized.includes(sentinel), false, `${sentinel} reached the RUM gateway`)
    }
    assert.equal(received.headers.cookie, undefined)
    assert.equal(received.headers.authorization, undefined)
    assert.equal(received.headers.forwarded, undefined)
    assert.equal(received.headers.referer, undefined)
    assert.equal(received.headers["user-agent"], undefined)
  })

  it("returns the 413 contract through Nginx for contact and erasure without intercepting Fastify bodies", async () => {
    const body16k = "a".repeat(16 * 1024)
    const body16kPlus = "a".repeat(16 * 1024 + 1)
    const body64kPlus = "b".repeat(64 * 1024 + 1)

    const contactOkCount = cluster.requests.api.length
    const ok = await request({
      port: cluster.httpsPort,
      path: "/v1/contact-messages",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body16k,
      localAddress: "127.0.0.20",
    })
    assert.equal(ok.status, 200)
    assert.equal(cluster.requests.api.length, contactOkCount + 1)

    const fastifyRejected = await request({
      port: cluster.httpsPort,
      path: "/v1/contact-messages",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body16kPlus,
      localAddress: "127.0.0.20",
    })
    assert.equal(fastifyRejected.status, 413)
    assert.equal(fastifyRejected.body, '{"error":{"code":"payload_too_large"}}')
    assert.equal(cluster.requests.api.length, contactOkCount + 2)

    const edgeRejected = await request({
      port: cluster.httpsPort,
      path: "/v1/contact-messages",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body64kPlus,
      localAddress: "127.0.0.20",
    })
    assert.equal(edgeRejected.status, 413)
    assert.equal(edgeRejected.body, '{"error":{"code":"payload_too_large"}}')
    assert.equal(edgeRejected.headers["content-type"], "application/json")
    assert.equal(edgeRejected.headers["cache-control"], "no-store")
    assert.equal(cluster.requests.api.length, contactOkCount + 2)

    const erasurePath = "/v1/admin/contact-messages/00000000-0000-0000-0000-000000000000/erasure"
    const erasureFastify = await request({
      port: cluster.httpsPort,
      path: erasurePath,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body16kPlus,
      localAddress: "127.0.0.21",
    })
    assert.equal(erasureFastify.status, 413)
    assert.equal(erasureFastify.body, '{"error":{"code":"payload_too_large"}}')
    assert.equal(erasureFastify.headers["cache-control"], "no-store")

    const beforeEraseEdge = cluster.requests.api.length
    const erasureEdge = await request({
      port: cluster.httpsPort,
      path: erasurePath,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body64kPlus,
      localAddress: "127.0.0.21",
    })
    assert.equal(erasureEdge.status, 413)
    assert.equal(erasureEdge.body, '{"error":{"code":"payload_too_large"}}')
    assert.equal(erasureEdge.headers["content-type"], "application/json")
    assert.equal(erasureEdge.headers["cache-control"], "no-store")
    assert.equal(cluster.requests.api.length, beforeEraseEdge)
  })

  it("buffers /rum/ and /v1/ bodies in memory without writing client_body_temp_path files", async () => {
    const identifier = "BODY_BUFFER_IDENTIFIER_7f3a"
    const body = Buffer.from(`{"marker":"${identifier}","padding":"${"x".repeat(55 * 1024)}"}`)
    const tooBig = Buffer.from(`{"marker":"${identifier}","padding":"${"y".repeat(64 * 1024)}"}`)

    const bodyStamp = directoryStamp(cluster.bodyDir)

    const rum = await request({
      port: cluster.httpsPort,
      path: "/rum/v1/traces",
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://alfredopetri.dev.br" },
      body,
      localAddress: "127.0.0.31",
    })
    assert.equal(rum.status, 200)
    assert.ok(at(cluster.requests.rum, -1).body.includes(identifier))

    const api = await request({
      port: cluster.httpsPort,
      path: "/v1/admin/contact-messages/00000000-0000-0000-0000-000000000000/erasure",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      localAddress: "127.0.0.32",
    })
    assert.equal(api.status, 413)
    assert.ok(at(cluster.requests.api, -1).body.includes(identifier))

    const rumTooBig = await request({
      port: cluster.httpsPort,
      path: "/rum/v1/traces",
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://alfredopetri.dev.br" },
      body: tooBig,
      localAddress: "127.0.0.33",
    })
    assert.equal(rumTooBig.status, 413)
    assert.equal(rumTooBig.body, '{"error":{"code":"payload_too_large"}}')
    assert.equal(rumTooBig.headers["cache-control"], "no-store")

    const apiTooBig = await request({
      port: cluster.httpsPort,
      path: "/v1/contact-messages",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: tooBig,
      localAddress: "127.0.0.34",
    })
    assert.equal(apiTooBig.status, 413)
    assert.equal(apiTooBig.headers["cache-control"], "no-store")

    assert.equal(directoryStamp(cluster.bodyDir), bodyStamp)
    assert.deepEqual(filesContaining(cluster.bodyDir, identifier), [])
    assert.deepEqual(filesContaining(cluster.runDir, identifier), [])
  })

  it("sanitizes vhost errors and discards them without raw files when the sanitizer is unavailable", async () => {
    const querySentinel = "ERROR_QUERY_SENTINEL"
    const cookieSentinel = "ERROR_COOKIE_SENTINEL"
    const authSentinel = "ERROR_AUTH_SENTINEL"
    const failure = await request({
      port: cluster.httpsPort,
      path: `/v1/trigger-error?secret=${querySentinel}`,
      headers: {
        Cookie: `session=${cookieSentinel}`,
        Authorization: `Bearer ${authSentinel}`,
        "X-Forwarded-For": "FORWARDED_SENTINEL",
      },
      localAddress: "127.0.0.50",
    })
    assert.equal(failure.status, 503)
    const failedApiRequest = at(cluster.requests.api, -1)
    const receivedClient = String(failedApiRequest.headers["x-forwarded-for"])
    assert.match(receivedClient, /^\d{1,3}(?:\.\d{1,3}){3}$/)

    await request({
      port: cluster.httpsPort,
      path: `/v1/contact-messages?secret=${querySentinel}`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "x".repeat(64 * 1024 + 1),
      localAddress: "127.0.0.51",
    })

    const sanitized = await waitFor(
      () => {
        if (!existsSync(cluster.sanitizedPath)) return undefined
        const content = readFileSync(cluster.sanitizedPath, "utf8")
        return /upstream|body|connect/i.test(content) ? content : undefined
      },
      { timeoutMs: 10_000, message: "sanitized Nginx error log" }
    )
    for (const forbidden of [
      querySentinel,
      cookieSentinel,
      authSentinel,
      "FORWARDED_SENTINEL",
      receivedClient,
      "/v1/trigger-error",
      "secret=",
      "cookie",
      "authorization",
    ]) {
      assert.equal(sanitized.includes(forbidden), false, `${forbidden} leaked in sanitized log`)
    }
    assert.match(sanitized, /\[error\]|upstream|failed/)
    const auditText = await waitFor(
      () => {
        if (!existsSync(cluster.auditPath)) return undefined
        const content = readFileSync(cluster.auditPath, "utf8")
        return content.trim() !== "" ? content : undefined
      },
      { timeoutMs: 2_000, message: "sanitizer audit" }
    )
    for (const forbidden of [querySentinel, cookieSentinel, authSentinel, receivedClient]) {
      assert.equal(auditText.includes(forbidden), false, `${forbidden} leaked into audit`)
    }

    await cluster.stopSanitizer()
    const afterDrop = "AFTER_DROP_SENTINEL"
    const stillServing = await request({
      port: cluster.httpsPort,
      path: `/v1/trigger-error?secret=${afterDrop}`,
      headers: { Cookie: `session=${afterDrop}` },
      localAddress: "127.0.0.52",
    })
    assert.equal(stillServing.status, 503)
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.deepEqual(filesContaining(cluster.root, afterDrop), [])
    const home = await request({ port: cluster.httpsPort, path: "/" })
    assert.equal(home.status, 200)
  })
})

const firstRequestTo = (cluster: NginxCluster, path: string) =>
  [...cluster.requests.api, ...cluster.requests.web, ...cluster.requests.rum].find((request) =>
    request.url.startsWith(path)
  )

describe("real Nginx rate-limit bursts (production client key)", () => {
  let cluster: NginxCluster

  before(async () => {
    cluster = await startCluster({ config: "edge", withSanitizer: false })
  })

  after(async () => {
    await cluster?.stop()
  })

  it("limits /v1/contact-messages and /rum/v1/traces bursts with 429 while readiness and the site stay available", async () => {
    {
      const readinessDuringBurst = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return requestUnix(join(cluster.runDir, "api", "a.sock"), "/health/ready")
      })()
      const burst = await Promise.all(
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
      assert.ok(burst.some(({ status }) => status === 200))
      assert.ok(burst.some(({ status }) => status === 429))
      const readiness = await readinessDuringBurst
      assert.equal(readiness.status, 200)
      assert.equal(readiness.body, '{"status":"ready"}')
      assert.equal((await request({ port: cluster.httpsPort, path: "/" })).status, 200)

      const rumBurst = []
      for (let index = 0; index < 26; index++) {
        rumBurst.push(
          await request({
            port: cluster.httpsPort,
            path: "/rum/v1/traces",
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "https://alfredopetri.dev.br",
            },
            body: RUM_BODY,
          })
        )
      }
      assert.ok(rumBurst.some(({ status }) => status === 200))
      assert.ok(rumBurst.some(({ status }) => status === 429))
      assert.equal((await request({ port: cluster.httpsPort, path: "/" })).status, 200)
    }
  })
})

describe("real Nginx IPv6 /64 rate-limit key map", () => {
  let cluster: NginxCluster

  before(async () => {
    const snippet = readFileSync(
      new URL("../../snippets/client-key.conf", import.meta.url),
      "utf8"
    ).replace(/\$remote_addr/g, "$http_x_test_client")
    assert.notEqual(snippet, "")
    cluster = await startCluster({
      config: "edge",
      overrides: { "snippets/client-key.conf": snippet },
      withSanitizer: false,
    })
  })

  after(async () => {
    await cluster?.stop()
  })

  const postContact = (address: string) =>
    request({
      port: cluster.httpsPort,
      path: "/v1/contact-messages",
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-Client": address },
      body: "{}",
    })

  it("does not let a burst from one IPv4 client block another client or readiness", async () => {
    const post = (address: string) =>
      request({
        port: cluster.httpsPort,
        path: "/v1/contact-messages",
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Test-Client": address },
        body: "{}",
      })
    const burst = []
    for (let index = 0; index < 10; index++) burst.push(await post("192.0.2.10"))
    assert.ok(burst.some(({ status }) => status === 200))
    assert.ok(burst.some(({ status }) => status === 429))
    assert.equal((await post("192.0.2.11")).status, 200)
    const readiness = await requestUnix(join(cluster.runDir, "api", "a.sock"), "/health/ready")
    assert.equal(readiness.status, 200)

    const rum = (address: string) =>
      request({
        port: cluster.httpsPort,
        path: "/rum/v1/traces",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://alfredopetri.dev.br",
          "X-Test-Client": address,
        },
        body: RUM_BODY,
      })
    const rumBurst = []
    for (let index = 0; index < 26; index++) rumBurst.push(await rum("192.0.2.20"))
    assert.ok(rumBurst.some(({ status }) => status === 200))
    assert.ok(rumBurst.some(({ status }) => status === 429))
    assert.equal((await rum("192.0.2.21")).status, 200)
  })

  it("keeps distinct compressed /64 networks apart after :: expansion", async () => {
    const first = "2600::5:a:b:c:d"
    const second = "2600::6:a:b:c:d"
    const statuses: number[] = []
    for (let index = 0; index < 8; index++) statuses.push((await postContact(first)).status)
    assert.ok(statuses.some((status) => status === 200))
    assert.ok(statuses.some((status) => status === 429))
    assert.equal((await postContact(first)).status, 429)
    assert.equal((await postContact(second)).status, 200)
    const sameSecond = []
    for (let index = 0; index < 8; index++) sameSecond.push((await postContact(second)).status)
    assert.ok(sameSecond.some((status) => status === 429))
    assert.equal((await postContact("2600::5:ffff:1:2:3")).status, 429)
  })

  it("groups IPv6 clients by /64 while keeping /64 networks apart", async () => {
    const samePrefix = ["2001:db8:abcd:12::1", "2001:db8:abcd:12::2", "2001:db8:abcd:12:ffff::3"]
    const statuses: number[] = []
    for (let index = 0; index < 8; index++) {
      statuses.push((await postContact(at(samePrefix, index % samePrefix.length))).status)
    }
    assert.ok(statuses.some((status) => status === 200))
    assert.ok(statuses.some((status) => status === 429))

    const sameGroupAgain = await postContact("2001:db8:abcd:12:0:0:0:99")
    assert.equal(sameGroupAgain.status, 429)

    const otherNetwork = await postContact("2001:db8:abcd:13::1")
    assert.equal(otherNetwork.status, 200)

    const compressed = await postContact("2001:db8::1")
    assert.equal(compressed.status, 200)
    const compressedExhausted = []
    for (let index = 0; index < 8; index++)
      compressedExhausted.push(await postContact("2001:db8::2"))
    assert.ok(compressedExhausted.some(({ status }) => status === 429))
    const expandedSame = await postContact("2001:db8:0:0:ffff::1")
    assert.equal(expandedSame.status, 429)
    const expandedOther = await postContact("2001:db8:0:1::1")
    assert.equal(expandedOther.status, 200)
  })
})

describe("real Nginx contingency and interim external branches", () => {
  it("contingency sends web traffic to the frozen external target without credentials and keeps API routes local", async () => {
    const cluster = await startCluster({ config: "contingency", withSanitizer: false })
    try {
      const sentinels = {
        Cookie: "CONTINGENCY_COOKIE_SENTINEL",
        Authorization: "Bearer CONTINGENCY_AUTH_SENTINEL",
        "Proxy-Authorization": "Basic CONTINGENCY_PROXY_SENTINEL",
        "X-Api-Key": "CONTINGENCY_APIKEY_SENTINEL",
        "X-Forwarded-For": "CONTINGENCY_XFF_SENTINEL",
        "X-Forwarded-Host": "CONTINGENCY_XFH_SENTINEL",
        "X-Forwarded-Proto": "http",
        "X-Forwarded-Port": "1234",
        "X-Forwarded-Custom": "CONTINGENCY_XFC_SENTINEL",
        Forwarded: "for=CONTINGENCY_FORWARDED_SENTINEL",
        "X-Real-IP": "CONTINGENCY_REALIP_SENTINEL",
        "X-Portfolio-Internal": "CONTINGENCY_INTERNAL_SENTINEL",
        "User-Agent": "portfolio-test-agent",
      }
      const home = await request({
        port: cluster.httpsPort,
        path: "/?lang=SENTINEL",
        headers: sentinels,
        localAddress: "127.0.0.60",
      })
      assert.equal(home.status, 200)
      assert.match(home.body, /^external \/\?lang=SENTINEL$/)
      assert.equal(home.headers["set-cookie"], undefined)
      assert.equal(home.headers["strict-transport-security"], "max-age=31536000")

      const asset = await request({
        port: cluster.httpsPort,
        path: "/assets/app.js",
        headers: sentinels,
        localAddress: "127.0.0.60",
      })
      assert.equal(asset.status, 200)
      assert.equal(asset.headers["set-cookie"], undefined)

      assert.equal(cluster.requests.external.length, 2)
      for (const received of cluster.requests.external) {
        assert.equal(received.headers.host, "portfolio-gules-omega-42.vercel.app")
        assert.equal(received.headers["user-agent"], "portfolio-test-agent")
        const serialized = JSON.stringify(received.headers)
        for (const [name, value] of Object.entries(sentinels)) {
          if (name === "User-Agent") continue
          assert.equal(
            serialized.includes(value) ||
              received.headers[name.toLowerCase()] === value ||
              received.headers[name.toLowerCase()] !== undefined,
            false,
            `${name} reached the external upstream: ${JSON.stringify(received.headers)}`
          )
        }
        for (const name of [
          "cookie",
          "authorization",
          "proxy-authorization",
          "x-api-key",
          "x-forwarded-for",
          "x-forwarded-host",
          "x-forwarded-proto",
          "x-forwarded-port",
          "x-forwarded-custom",
          "forwarded",
          "x-real-ip",
          "x-portfolio-internal",
          "referer",
        ]) {
          assert.equal(received.headers[name], undefined, `${name} reached external upstream`)
        }
      }

      const localApiBefore = cluster.requests.api.length
      const contact = await request({
        port: cluster.httpsPort,
        path: "/v1/contact-messages",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.70",
          Cookie: "session=LOCAL_SESSION_SENTINEL",
        },
        body: "{}",
        localAddress: "127.0.0.61",
      })
      assert.equal(contact.status, 200)
      const auth = await request({
        port: cluster.httpsPort,
        path: "/auth/session",
        headers: { Cookie: "session=LOCAL_AUTH_COOKIE_SENTINEL" },
        localAddress: "127.0.0.61",
      })
      assert.equal(auth.status, 200)
      assert.equal(auth.body, "auth")
      const rum = await request({
        port: cluster.httpsPort,
        path: "/rum/v1/traces",
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://alfredopetri.dev.br" },
        body: RUM_BODY,
        localAddress: "127.0.0.61",
      })
      assert.equal(rum.status, 200)
      assert.equal(cluster.requests.api.length, localApiBefore + 2)
      const localApi = at(cluster.requests.api, -2)
      const localForwardedFor = String(localApi.headers["x-forwarded-for"])
      assert.match(localForwardedFor, /^\d{1,3}(?:\.\d{1,3}){3}$/)
      assert.equal(localForwardedFor.includes("203.0.113.70"), false)
      assert.equal(localApi.headers["x-real-ip"], localForwardedFor)
      assert.equal(localApi.headers.cookie, "session=LOCAL_SESSION_SENTINEL")
      assert.equal(
        cluster.requests.external.some(({ url }) => /^(\/v1\/|\/auth\/|\/rum\/)/.test(url)),
        false
      )

      assert.deepEqual(await followChain(cluster.httpsPort, "/en/x/"), [
        { status: 307, location: "/x" },
      ])
      const www = await request({
        port: cluster.httpsPort,
        hostHeader: "www.alfredopetri.dev.br",
        servername: "www.alfredopetri.dev.br",
        path: "/pt-br",
      })
      assert.equal(www.status, 301)
      assert.equal(www.headers.location, "https://alfredopetri.dev.br/pt-br")
      const pt = await request({
        port: cluster.httpsPort,
        path: "/pt-br",
        localAddress: "127.0.0.62",
      })
      assert.equal(pt.status, 200)
      assert.match(pt.body, /^external \/pt-br$/)
    } finally {
      await cluster.stop()
    }
  })

  it("interim proxy branch strips the closed credential list and hides upstream Set-Cookie", async () => {
    const cluster = await startCluster({ config: "interim", withSanitizer: false })
    try {
      const response = await request({
        port: cluster.httpsPort,
        path: "/",
        headers: {
          Cookie: "session=INTERIM_COOKIE_SENTINEL",
          Authorization: "Bearer INTERIM_AUTH_SENTINEL",
          "Proxy-Authorization": "Basic INTERIM_PROXY_SENTINEL",
          "X-Api-Key": "INTERIM_APIKEY_SENTINEL",
          "X-Forwarded-For": "INTERIM_XFF_SENTINEL",
          "X-Forwarded-Custom": "INTERIM_XFC_SENTINEL",
          Forwarded: "for=INTERIM_FORWARDED_SENTINEL",
          "X-Real-IP": "INTERIM_REALIP_SENTINEL",
          "X-Internal": "INTERIM_INTERNAL_SENTINEL",
        },
        localAddress: "127.0.0.63",
      })
      assert.equal(response.status, 200)
      assert.equal(response.headers["set-cookie"], undefined)
      assert.equal(response.headers["strict-transport-security"], "max-age=31536000")
      assert.equal(cluster.requests.external.length, 1)
      const received = at(cluster.requests.external, 0)
      const serialized = JSON.stringify(received.headers)
      for (const sentinel of [
        "INTERIM_COOKIE_SENTINEL",
        "INTERIM_AUTH_SENTINEL",
        "INTERIM_PROXY_SENTINEL",
        "INTERIM_APIKEY_SENTINEL",
        "INTERIM_XFF_SENTINEL",
        "INTERIM_XFC_SENTINEL",
        "INTERIM_FORWARDED_SENTINEL",
        "INTERIM_REALIP_SENTINEL",
        "INTERIM_INTERNAL_SENTINEL",
      ]) {
        assert.equal(serialized.includes(sentinel), false, `${sentinel} reached external upstream`)
      }
    } finally {
      await cluster.stop()
    }
  })
})
