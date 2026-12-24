import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import tls from "node:tls"
import { describe, it } from "node:test"

import { request, startCluster } from "../helpers/nginx.mts"
import { assertOwnResponse } from "./helpers.mts"

const ORIGIN = "https://alfredopetri.dev.br"
const CONFIGS = ["edge", "contingency", "interim"] as const
const CONCURRENCY = 24

const PREFIXES = ["", "/en", "/pt-BR", "/x"]
const SEPARATORS = [
  "/",
  "//",
  "///",
  "/////",
  "\\",
  "/\\",
  "\\/",
  "/\\/",
  "//\\",
  "/\\\\",
  "/%2f",
  "/%2F",
  "/%2f/",
  "//%2F",
  "/%5c",
  "/%5C",
  "/%5c/",
  "/%252f",
  "/%255C",
  "/.//",
  "/..//",
  "/%2e%2E//",
  "/.%2f/",
  "/..%5c",
  "/%09/",
  "/%0d%0a/",
  "/%0D/",
  "/%0A//",
  "/%20//",
  "/@",
  "//@",
  "/user:pass@",
  "/https://",
  "/https:/",
  "//https:",
  "/javascript:",
  "/;//",
  "/#//",
]
const SUFFIXES = [
  "",
  "/",
  "evil.example",
  "evil.example/",
  "evil.example/login",
  "evil.example/login/",
  "evil.example//",
  "evil.example\\",
  "evil.example/?next=https://evil.example/",
  "evil.example/?next=//evil.example/%5c",
]

const paths = [
  ...new Set(
    PREFIXES.flatMap((prefix) =>
      SEPARATORS.flatMap((separator) => SUFFIXES.map((suffix) => `${prefix}${separator}${suffix}`))
    )
  ),
].filter((path) => path.startsWith("/"))

const mapConcurrently = async <T,>(
  values: readonly T[],
  run: (value: T) => Promise<void>
): Promise<void> => {
  const queue = values.values()
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (const value of queue) await run(value)
    })
  )
}

/** Returns why a Location could take the browser away from the origin, or undefined when it cannot. */
const escapeReason = (location: string, base: string): string | undefined => {
  if (/^[/\\]{2}/.test(location) || !location.startsWith("/")) return "not a plain absolute path"
  let target: URL
  try {
    target = new URL(location, base)
  } catch {
    return "unparseable"
  }
  if (target.origin !== ORIGIN) return `leaves the origin to ${target.origin}`
  return /^\/[/\\]/.test(target.pathname) ? "resolves to a path starting with //" : undefined
}

const sendAbsoluteForm = (port: number, target: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: "127.0.0.1",
      port,
      servername: "alfredopetri.dev.br",
      rejectUnauthorized: false,
    })
    let response = ""
    socket.setTimeout(5_000, () => socket.destroy(new Error("absolute-form request timed out")))
    socket.once("error", reject)
    socket.on("data", (chunk: Buffer) => {
      response += chunk.toString("latin1")
    })
    socket.on("end", () => resolve(response))
    socket.once("secureConnect", () =>
      socket.write(
        `GET ${target} HTTP/1.1\r\nHost: alfredopetri.dev.br\r\nConnection: close\r\n\r\n`
      )
    )
  })

describe("redirects and dot segments stay on the origin", () => {
  for (const config of CONFIGS) {
    it(`${config}: every hop of the hostile table resolves to the same origin`, async () => {
      const cluster = await startCluster({ config, withSanitizer: false })
      const escapes: string[] = []
      let redirects = 0
      try {
        await mapConcurrently(paths, async (path) => {
          let current = path
          for (let hop = 0; hop < 8; hop++) {
            const response = await request({ port: cluster.httpsPort, path: current })
            const { location } = response.headers
            if (location === undefined) {
              assert.ok(response.status < 300 || response.status >= 400, `${path}: no Location`)
              return
            }
            redirects++
            const reason = escapeReason(location, `${ORIGIN}${current}`)
            if (reason !== undefined) {
              escapes.push(`${JSON.stringify(current)} -> ${JSON.stringify(location)}: ${reason}`)
              return
            }
            const target = new URL(location, `${ORIGIN}${current}`)
            current = `${target.pathname}${target.search}`
          }
          escapes.push(`${JSON.stringify(path)}: more than eight hops`)
        })
        for (const path of ["//evil.example/", "/en//evil.example/", "/en/\\evil.example/"]) {
          const raw = await sendAbsoluteForm(cluster.httpsPort, `${ORIGIN}${path}`)
          const location = /^location: (.*)\r$/im.exec(raw)?.[1]
          const reason = location === undefined ? undefined : escapeReason(location, ORIGIN)
          if (reason !== undefined) escapes.push(`absolute-form ${path} -> ${location}: ${reason}`)
        }
      } finally {
        await cluster.stop()
      }
      assert.ok(redirects > 200, `only ${redirects} redirects exercised`)
      assert.deepEqual(
        escapes.slice(0, 12),
        [],
        `${escapes.length} escapes in ${paths.length} paths`
      )
    })
  }

  it("collapses leading slashes like Vercel, keeps the body on the origin and refuses backslashes", async () => {
    // Observed on the Vercel alias: a repeated slash is collapsed by its own 308 first.
    const parity: Array<[string, number, string]> = [
      ["//example.com/", 308, "/example.com/"],
      ["///", 308, "/"],
      ["//v1/contact-messages/", 308, "/v1/contact-messages/"],
      ["/en//evil.example/login", 308, "/en/evil.example/login"],
      ["/en//x/", 308, "/en/x/"],
      ["/pt-BR//x", 308, "/pt-BR/x"],
      ["/pt-BR///x/?a=//b", 308, "/pt-BR/x/?a=//b"],
      ["/%2fevil.example/", 308, "/%2fevil.example"],
      ["/%5cevil.example/", 308, "/%5cevil.example"],
      ["/en/%2fevil.example", 307, "/%2fevil.example"],
      ["/en/%09/evil.example", 307, "/%09/evil.example"],
      ["/en/@evil.example", 307, "/@evil.example"],
    ]
    for (const config of CONFIGS) {
      const cluster = await startCluster({ config, withSanitizer: false })
      try {
        for (const [path, status, location] of parity) {
          const response = await request({ port: cluster.httpsPort, path })
          assert.deepEqual(
            [path, response.status, response.headers.location],
            [path, status, location],
            config
          )
        }
        for (const path of ["/en/\\evil.example", "/\\evil.example/", "/en//\\evil.example/"]) {
          assertOwnResponse(await request({ port: cluster.httpsPort, path }), 400, "bad_request")
        }
        const before = cluster.requests.external.length
        const post = await request({
          port: cluster.httpsPort,
          path: "//v1/contact-messages/",
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"email":"BODY_SENTINEL"}',
        })
        assert.equal(post.status, 308)
        assert.equal(
          new URL(post.headers.location ?? "", ORIGIN).href,
          `${ORIGIN}/v1/contact-messages/`
        )
        assert.equal(cluster.requests.external.length, before)
      } finally {
        await cluster.stop()
      }
    }
  })

  it("refuses every encoding of dot segments locally, before any upstream", async () => {
    const dots = [".", "..", "%2e", "%2E", "%2e%2e", ".%2E", "%2e.", "%252e%252e", "%25252e."]
    const separators = ["/", "%2f", "%2F", "\\", "%5c", "%5C", "%252f", "%255c"]
    const refused = ["/v1", "/auth", "/rum", "/x", "/pt-BR", "/en"].flatMap((prefix) =>
      dots.flatMap((dot) =>
        separators.flatMap((before) =>
          separators.flatMap((after) => [
            `${prefix}${before}${dot}${after}x`,
            `${prefix}/a${before}${dot}`,
          ])
        )
      )
    )
    const allowed = [
      "/auth/callback?next=/../x&code=a/..%2fb",
      "/auth/..x",
      "/auth/x..",
      "/auth/...",
      "/auth/.x/y",
    ]
    const mixedDoubleEncoded = [
      "/v1/%25%32%65%25%32%65/x",
      "/v1/%25%32%66..%25%32%66x",
      "/foo/%25%32%65%25%32%65/bar",
      "/pt-BR/%25%32%65%25%32%65/",
      "/foo/%25%32%66%25%32%65%25%32%65/x",
    ]
    const allRefused = [...new Set([...refused, ...mixedDoubleEncoded])]
    for (const config of CONFIGS) {
      const cluster = await startCluster({ config, withSanitizer: false })
      try {
        const wrong: string[] = []
        const upstreams = () =>
          Object.values(cluster.requests).reduce((total, list) => total + list.length, 0)
        const before = upstreams()
        await mapConcurrently(allRefused, async (path) => {
          const response = await request({ port: cluster.httpsPort, path })
          if (response.status !== 400) wrong.push(`${path} -> ${response.status}`)
        })
        assert.deepEqual(wrong.slice(0, 12), [], `${config}: ${wrong.length} not refused`)
        assert.equal(upstreams(), before, `${config}: a dot segment reached an upstream`)
        for (const path of ["/v1/..%2fx", "/auth/%2e%2e%2fx", "/v1/%25%32%65%25%32%65/x"]) {
          assertOwnResponse(await request({ port: cluster.httpsPort, path }), 400, "bad_request")
        }
        for (const path of allowed) {
          const response = await request({ port: cluster.httpsPort, path })
          assert.equal(response.status, 200, `${config} ${path}`)
        }
      } finally {
        await cluster.stop()
      }
    }
  })

  it("needs the decoded $uri guard to refuse mixed double-encoded dot segments", async () => {
    const snippet = readFileSync(
      new URL("../../snippets/reject-dot-segments.conf", import.meta.url),
      "utf8"
    )
    const guard = /if \(\$uri ~\*[^\n]*\) \{\n {4}rewrite \^ \/__bad_request last;\n\}\n/
    assert.match(snippet, guard)
    const mutation = snippet.replace(guard, "")
    assert.notEqual(mutation, snippet)
    const cluster = await startCluster({
      config: "contingency",
      withSanitizer: false,
      overrides: { "snippets/reject-dot-segments.conf": mutation },
    })
    try {
      const response = await request({
        port: cluster.httpsPort,
        path: "/foo/%25%32%65%25%32%65/bar",
      })
      assert.equal(response.status, 200)
      assert.equal(
        cluster.requests.external.some((entry) => entry.url === "/foo/%25%32%65%25%32%65/bar"),
        true
      )
    } finally {
      await cluster.stop()
    }
  })

  it("www and port 80 redirect any target only to the canonical origin", async () => {
    const cluster = await startCluster({ config: "edge", withSanitizer: false })
    try {
      for (const path of [
        "//evil.example/",
        "/\\evil.example",
        "/@evil.example",
        "/.evil.example",
      ]) {
        const plain = await request({ port: cluster.httpPort, protocol: "http", path })
        const www = await request({
          port: cluster.httpsPort,
          path,
          hostHeader: "www.alfredopetri.dev.br",
          servername: "www.alfredopetri.dev.br",
        })
        for (const response of [plain, www]) {
          assert.equal(response.status, 301)
          assert.equal(new URL(response.headers.location ?? "").origin, ORIGIN, path)
        }
      }
    } finally {
      await cluster.stop()
    }
  })
})
