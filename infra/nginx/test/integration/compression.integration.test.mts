import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import { describe, it } from "node:test"

import { NginxEdgeOrchestrator, type NginxEdgeOptions } from "../../../deploy/nginx.mts"
import { DockerNginxController } from "../../../deploy/runtime.mts"
import { request, startCluster, type NginxCluster } from "../helpers/nginx.mts"

const LARGE = "public compression payload ".repeat(140)
const HTML_BODY = `<!doctype html><html><body><h1>Home</h1><p>${LARGE}</p></body></html>`
const CSS_BODY = `body{color:#111}\n/* ${LARGE} */\n`
const TEXT_BODY = `public text ${LARGE}\n`
const JS_BODY = `export const message = "${LARGE}";\n`
const SVG_BODY = `<svg xmlns="http://www.w3.org/2000/svg"><text>${LARGE}</text></svg>`
const JSON_BODY = JSON.stringify({ data: LARGE })
const XML_BODY = `<?xml version="1.0"?><root>${LARGE}</root>`
const MANIFEST_BODY = JSON.stringify({ name: "Portfolio", description: LARGE })
const SMALL_HTML = "<!doctype html><html><body>small</body></html>"
const WOFF2_BODY = Buffer.alloc(4096, 0x77)
const PNG_BODY = Buffer.alloc(4096, 0x89)

const ASSETS: Record<
  string,
  { body: Buffer | string; contentType: string; cacheControl?: string; etag?: string }
> = {
  "/": {
    body: HTML_BODY,
    contentType: "text/html; charset=utf-8",
    cacheControl: "public, max-age=60",
    etag: '"home-etag"',
  },
  "/app.css": { body: CSS_BODY, contentType: "text/css; charset=utf-8" },
  "/notes.txt": { body: TEXT_BODY, contentType: "text/plain; charset=utf-8" },
  "/app.js": { body: JS_BODY, contentType: "text/javascript; charset=utf-8" },
  "/icon.svg": { body: SVG_BODY, contentType: "image/svg+xml" },
  "/data.json": { body: JSON_BODY, contentType: "application/json; charset=utf-8" },
  "/sitemap.xml": { body: XML_BODY, contentType: "application/xml; charset=utf-8" },
  "/manifest.webmanifest": {
    body: MANIFEST_BODY,
    contentType: "application/manifest+json",
  },
  "/small.html": { body: SMALL_HTML, contentType: "text/html; charset=utf-8" },
  "/font.woff2": { body: WOFF2_BODY, contentType: "font/woff2" },
  "/image.png": { body: PNG_BODY, contentType: "image/png" },
}

const COMPRESSIBLE_PATHS = [
  "/",
  "/app.css",
  "/notes.txt",
  "/app.js",
  "/icon.svg",
  "/data.json",
  "/sitemap.xml",
  "/manifest.webmanifest",
]

const UNCOMPRESSED_PATHS = ["/small.html", "/font.woff2", "/image.png"]

const privateJson = JSON.stringify({ private: LARGE })
const privateText = `private ${LARGE}`
const PRECOMPRESSED_HTML = Buffer.from(
  gzipSync(Buffer.from(`<!doctype html><html><body>${LARGE}</body></html>`))
)
const PRECOMPRESSED_TEXT = gunzipSync(PRECOMPRESSED_HTML)
const BR_BODY = Buffer.from("pre-compressed-brotli-bytes")

const assetHandler = (requestPath: string, acceptRange: boolean, extraHeaders = {}) => {
  const asset = ASSETS[requestPath]
  if (!asset) return undefined
  const payload = Buffer.isBuffer(asset.body) ? asset.body : Buffer.from(asset.body)
  return {
    status: 200,
    headers: {
      "content-type": asset.contentType,
      ...(asset.cacheControl ? { "cache-control": asset.cacheControl } : {}),
      ...(asset.etag ? { etag: asset.etag } : {}),
      ...(requestPath === "/" ? { "x-robots-tag": "noindex" } : {}),
      ...extraHeaders,
    },
    body: payload,
    acceptRange,
  }
}

const createHandlers = () => {
  const assetResponse = (
    req: { url: string; headers: Record<string, unknown> },
    res: import("node:http").ServerResponse,
    extraHeaders = {}
  ): boolean => {
    const url = req.url.split("?")[0] ?? "/"
    if (url === "/conditional") {
      if (req.headers["if-none-match"] === '"cond-etag"') {
        res.writeHead(304, {
          etag: '"cond-etag"',
          "cache-control": "public, max-age=60",
          "x-robots-tag": "noindex",
        })
        res.end()
        return true
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=60",
        "x-robots-tag": "noindex",
        etag: '"cond-etag"',
      })
      res.end(HTML_BODY)
      return true
    }
    if (url === "/range") {
      const source = Buffer.from(HTML_BODY)
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ""))
      if (match) {
        const start = Number(match[1])
        const end = Math.min(Number(match[2]), source.length - 1)
        const slice = source.subarray(start, end + 1)
        res.writeHead(206, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=60",
          "content-range": `bytes ${start}-${end}/${source.length}`,
          "content-length": String(slice.length),
        })
        res.end(slice)
        return true
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(source)
      return true
    }
    const asset = assetHandler(url, true, extraHeaders)
    if (!asset) return false
    res.writeHead(asset.status, { ...asset.headers, "content-length": String(asset.body.length) })
    res.end(asset.body)
    return true
  }

  const web = (
    req: { url: string; method: string; headers: Record<string, unknown> },
    res: import("node:http").ServerResponse
  ) => {
    if (!assetResponse(req, res)) {
      res.writeHead(404, { "content-type": "text/plain" })
      res.end("missing")
    }
  }
  const external = (
    req: { url: string; headers: Record<string, unknown> },
    res: import("node:http").ServerResponse
  ) => {
    const url = req.url.split("?")[0] ?? "/"
    if (url === "/already.gz") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-encoding": "gzip",
        "content-length": String(PRECOMPRESSED_HTML.length),
        etag: '"already-gzip"',
        vary: "Accept-Encoding",
        "set-cookie": "external=hidden; HttpOnly",
        "strict-transport-security": "max-age=60; preload",
      })
      res.end(PRECOMPRESSED_HTML)
      return
    }
    if (url === "/already.br") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-encoding": "br",
        "content-length": String(BR_BODY.length),
      })
      res.end(BR_BODY)
      return
    }
    if (!assetResponse(req, res, { "set-cookie": "external=hidden; HttpOnly" })) {
      res.writeHead(404, { "content-type": "text/plain" })
      res.end("missing")
    }
  }
  const api = (req: { url: string }, res: import("node:http").ServerResponse) => {
    if (req.url.startsWith("/auth/")) {
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "set-cookie": "session=private; Secure; HttpOnly; Path=/",
        "cache-control": "no-store",
      })
      res.end(privateText)
      return
    }
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    })
    res.end(privateJson)
  }
  const rum = (_req: { url: string }, res: import("node:http").ServerResponse) => {
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "set-cookie": "rum=hidden; HttpOnly",
    })
    res.end(privateJson)
  }
  return { web, external, api, rum }
}

const clusterFor = (config: "edge" | "contingency" | "interim", overrides = {}) =>
  startCluster({
    config,
    withSanitizer: false,
    handlers: createHandlers(),
    overrides,
  })

const expectGzipIdentical = async (cluster: NginxCluster, path: string): Promise<void> => {
  const identity = await request({ port: cluster.httpsPort, path })
  const compressed = await request({
    port: cluster.httpsPort,
    path,
    headers: { "Accept-Encoding": "gzip" },
  })
  assert.equal(compressed.status, 200, path)
  assert.equal(compressed.headers["content-encoding"], "gzip", `${path} must be compressed`)
  assert.deepEqual(
    gunzipSync(compressed.bodyBytes),
    identity.bodyBytes,
    `${path} decompressed bytes must match`
  )
  assert.ok(
    compressed.bodyBytes.length < identity.bodyBytes.length,
    `${path} must transfer fewer bytes`
  )
  assert.match(String(compressed.headers.vary ?? ""), /accept-encoding/i, `${path} compressed Vary`)
  assert.match(String(identity.headers.vary ?? ""), /accept-encoding/i, `${path} identity Vary`)
  assert.equal(compressed.headers["content-type"], identity.headers["content-type"], path)
  assert.equal(compressed.headers["cache-control"], identity.headers["cache-control"], path)
  assert.equal(compressed.headers["x-robots-tag"], identity.headers["x-robots-tag"], path)
  assert.equal(
    compressed.headers["strict-transport-security"],
    identity.headers["strict-transport-security"],
    path
  )
  assert.equal(identity.headers["content-encoding"], undefined, `${path} identity encoding`)
  assert.deepEqual(identity.bodyBytes, Buffer.from(identity.body), `${path} identity body`)
}

const expectNoCompression = async (
  cluster: NginxCluster,
  path: string,
  init: {
    method?: string
    headers?: Record<string, string>
    body?: string
    localAddress?: string
  } = {}
) => {
  const response = await request({
    port: cluster.httpsPort,
    path,
    headers: { "Accept-Encoding": "gzip", ...(init.headers ?? {}) },
    method: init.method,
    body: init.body,
    localAddress: init.localAddress,
  })
  assert.equal(response.headers["content-encoding"], undefined, `${path} must not be compressed`)
  assert.ok(response.bodyBytes.length > 1024, `${path} body must exceed gzip_min_length`)
  return response
}

describe("Nginx response compression for public web content only", () => {
  for (const config of ["edge", "contingency", "interim"] as const) {
    it(`${config}: compresses public HTML, CSS, JS, SVG, JSON, XML, manifest and plain text bytes identically`, async () => {
      const cluster = await clusterFor(config)
      try {
        for (const path of COMPRESSIBLE_PATHS) await expectGzipIdentical(cluster, path)
        for (const path of UNCOMPRESSED_PATHS) {
          const identity = await request({ port: cluster.httpsPort, path })
          const response = await request({
            port: cluster.httpsPort,
            path,
            headers: { "Accept-Encoding": "gzip" },
          })
          assert.equal(response.headers["content-encoding"], undefined, `${config} ${path}`)
          assert.deepEqual(response.bodyBytes, identity.bodyBytes, `${config} ${path}`)
        }
      } finally {
        await cluster.stop()
      }
    })
  }

  it("preserves ETag, conditional 304, Range, cache and security headers under gzip", async () => {
    const cluster = await clusterFor("edge")
    try {
      const identity = await request({ port: cluster.httpsPort, path: "/" })
      const compressed = await request({
        port: cluster.httpsPort,
        path: "/",
        headers: { "Accept-Encoding": "gzip" },
      })
      assert.equal(identity.headers.etag, '"home-etag"')
      assert.match(String(compressed.headers.etag ?? ""), /^W\/"home-etag"$/)
      assert.equal(compressed.headers["last-modified"], identity.headers["last-modified"])

      const notModified = await request({
        port: cluster.httpsPort,
        path: "/conditional",
        headers: { "Accept-Encoding": "gzip", "If-None-Match": '"cond-etag"' },
      })
      assert.equal(notModified.status, 304)
      assert.equal(notModified.headers["content-encoding"], undefined)
      assert.equal(notModified.headers.etag, '"cond-etag"')
      assert.equal(notModified.headers["cache-control"], "public, max-age=60")
      assert.equal(notModified.headers["x-robots-tag"], "noindex")
      assert.equal(notModified.headers["strict-transport-security"], "max-age=31536000")
      assert.equal(notModified.bodyBytes.length, 0)

      const range = await request({
        port: cluster.httpsPort,
        path: "/range",
        headers: { "Accept-Encoding": "gzip", Range: "bytes=100-199" },
      })
      assert.equal(range.status, 206)
      assert.equal(range.headers["content-encoding"], undefined)
      assert.equal(range.headers["content-range"], `bytes 100-199/${Buffer.byteLength(HTML_BODY)}`)
      assert.deepEqual(range.bodyBytes, Buffer.from(HTML_BODY).subarray(100, 200))
    } finally {
      await cluster.stop()
    }
  })

  it("does not recompress an already compressed external response in contingency", async () => {
    for (const config of ["contingency", "interim"] as const) {
      const cluster = await clusterFor(config)
      try {
        const gz = await request({
          port: cluster.httpsPort,
          path: "/already.gz",
          headers: { "Accept-Encoding": "gzip" },
        })
        assert.equal(gz.status, 200)
        assert.equal(gz.headers["content-encoding"], "gzip")
        assert.deepEqual(gz.bodyBytes, PRECOMPRESSED_HTML)
        assert.deepEqual(gunzipSync(gz.bodyBytes), PRECOMPRESSED_TEXT)
        assert.equal(gz.headers.etag, '"already-gzip"')
        assert.match(String(gz.headers.vary ?? ""), /accept-encoding/i)
        assert.equal(gz.headers["set-cookie"], undefined)
        assert.equal(gz.headers["strict-transport-security"], "max-age=31536000")

        const br = await request({
          port: cluster.httpsPort,
          path: "/already.br",
          headers: { "Accept-Encoding": "gzip, br" },
        })
        assert.equal(br.status, 200)
        assert.equal(br.headers["content-encoding"], "br")
        assert.deepEqual(br.bodyBytes, BR_BODY)
      } finally {
        await cluster.stop()
      }
    }
  })

  it("never compresses /v1, /auth or /rum even for large JSON or cookie responses", async () => {
    for (const config of ["edge", "contingency", "interim"] as const) {
      const cluster = await clusterFor(config)
      try {
        await expectNoCompression(cluster, "/v1/private/payload")
        const auth = await expectNoCompression(cluster, "/auth/session")
        assert.match(String(auth.headers["content-type"]), /^text\/plain\b/)
        await expectNoCompression(cluster, "/rum/v1/traces", {
          method: "POST",
          body: "{}",
          headers: { "Content-Type": "application/json", Origin: "https://alfredopetri.dev.br" },
        })
      } finally {
        await cluster.stop()
      }
    }
  })

  it("fails if public text/plain compression is disabled (mutation removes text/plain)", async () => {
    const normal = await clusterFor("edge")
    try {
      await expectGzipIdentical(normal, "/notes.txt")
    } finally {
      await normal.stop()
    }
    const apex = readFileSync(new URL("../../snippets/apex-common.conf", import.meta.url), "utf8")
    assert.match(apex, /gzip_types[^;]*\btext\/plain\b/)
    const mutated = await clusterFor("edge", {
      "snippets/apex-common.conf": apex.replace(" text/plain;", ";"),
    })
    try {
      await assert.rejects(
        expectGzipIdentical(mutated, "/notes.txt"),
        /\/notes\.txt must be compressed/
      )
    } finally {
      await mutated.stop()
    }
  })

  it("fails if /v1 compression is enabled (mutation removes the explicit gzip off)", async () => {
    const normal = await clusterFor("edge")
    try {
      await expectNoCompression(normal, "/v1/private/payload")
    } finally {
      await normal.stop()
    }
    const apiProxy = readFileSync(new URL("../../snippets/api-proxy.conf", import.meta.url), "utf8")
    assert.match(apiProxy, /gzip off;/)
    const mutated = await clusterFor("edge", {
      "snippets/api-proxy.conf": apiProxy.replace("gzip off;", ""),
    })
    try {
      await assert.rejects(
        expectNoCompression(mutated, "/v1/private/payload"),
        /\/v1\/private\/payload must not be compressed/
      )
    } finally {
      await mutated.stop()
    }
  })
})

const hostClusterFor = (
  config: "edge" | "contingency" | "interim",
  hostInstance: { gzip: boolean; portfolio?: boolean }
) =>
  startCluster({
    config,
    withSanitizer: false,
    includeOtherSite: true,
    handlers: createHandlers(),
    hostInstance,
  })

describe("Ubuntu host instance with global gzip on (Nginx 1.28.3 fixture)", () => {
  for (const config of ["edge", "contingency", "interim"] as const) {
    it(`${config}: passes nginx -t with host gzip on and the real deployment candidate`, async () => {
      const cluster = await hostClusterFor(config, { gzip: true })
      try {
        assert.match(cluster.nginxConfigTest(), /syntax is ok/)
        assert.match(cluster.nginxConfigTest(), /test is successful/)
        for (const path of ["/", "/app.css", "/app.js"]) {
          await expectGzipIdentical(cluster, path)
        }
        const orchestrator = new NginxEdgeOrchestrator({
          paths: {
            portfolioDir: cluster.confDir,
            portfolioVirtualDir: "/etc/nginx/portfolio",
            activeIncludeName: "upstreams.conf",
            mainConfigPath: join(cluster.root, "nginx.conf"),
            candidateDir: cluster.candidateDir,
            candidateVirtualDir: "/etc/nginx/candidate",
          },
        } as unknown as NginxEdgeOptions)
        const staged = (
          orchestrator as unknown as { stageCandidate(content: string): string }
        ).stageCandidate(readFileSync(join(cluster.confDir, "upstreams.conf"), "utf8"))
        const controller = new DockerNginxController({
          context: process.env.PORTFOLIO_DOCKER_CONTEXT ?? "",
          container: cluster.containerName,
        })
        const tested = await controller.testCandidate(staged)
        assert.equal(tested.ok, true, tested.output)
        assert.match(tested.output, /syntax is ok/)
      } finally {
        await cluster.stop()
      }
    })

    it(`${config}: still passes nginx -t without global gzip on`, async () => {
      const cluster = await hostClusterFor(config, { gzip: false })
      try {
        assert.match(cluster.nginxConfigTest(), /syntax is ok/)
        await expectGzipIdentical(cluster, "/")
      } finally {
        await cluster.stop()
      }
    })
  }

  it("leaves a second site on the same instance byte- and header-identical to the baseline with JSON uncompressed", async () => {
    const baseline = await hostClusterFor("edge", { gzip: true, portfolio: false })
    const instance = await hostClusterFor("edge", { gzip: true })
    try {
      const normalize = (headers: Record<string, string | string[] | undefined>) =>
        Object.fromEntries(
          Object.entries(headers)
            .filter(([name]) => name !== "date")
            .map(([name, value]) => [name, value])
        )
      for (const path of ["/large.html", "/data.json"]) {
        const expected = await request({
          port: baseline.httpsPort,
          path,
          hostHeader: "other.example",
          servername: "other.example",
          headers: { "Accept-Encoding": "gzip" },
        })
        const actual = await request({
          port: instance.httpsPort,
          path,
          hostHeader: "other.example",
          servername: "other.example",
          headers: { "Accept-Encoding": "gzip" },
        })
        assert.equal(actual.status, expected.status, path)
        assert.deepEqual(actual.bodyBytes, expected.bodyBytes, path)
        assert.deepEqual(normalize(actual.headers), normalize(expected.headers), path)
        if (path === "/large.html") {
          assert.equal(actual.headers["content-encoding"], "gzip")
          assert.equal(expected.headers["content-encoding"], "gzip")
        }
        if (path === "/data.json") {
          assert.equal(actual.headers["content-encoding"], undefined)
          assert.equal(actual.headers.vary, undefined)
          assert.ok(actual.bodyBytes.length > 1024)
        }
      }
    } finally {
      await baseline.stop()
      await instance.stop()
    }
  })
})
