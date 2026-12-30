// The proof that the RUM started, with the real client on pages made for it: the tag alone, or a build
// without a whole commit, sends nothing.
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { resolve } from "node:path"

import ts from "typescript"

import { expect, test } from "../e2e/playwright-test"
import { collectRum } from "../measure/collect-rum"

const COMMIT = "a".repeat(40)
const compiled = (name: string) =>
  ts.transpileModule(readFileSync(resolve(import.meta.dirname, `../src/rum/${name}`), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText

test("tells a RUM that started from one that is only in the page", async ({ browser }) => {
  let build = ""
  let client = true
  const received: string[] = []
  const server = createServer((request, response) => {
    received.push(`${request.method} ${request.url}`)
    if (request.url?.endsWith(".ts")) {
      response
        .writeHead(client ? 200 : 404, { "content-type": "text/javascript" })
        .end(client ? compiled(request.url.slice(1)) : "")
      return
    }
    response
      .writeHead(200, { "content-type": "text/html" })
      .end(
        `<!doctype html><title>x</title><meta name="version" content="${build}"><script type="module" src="/rum-client.ts"></script><img src="http://example.com/x.png"><h1>Page</h1>`
      )
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const prove = (path: string) => collectRum(browser, "page", origin + path, undefined, 1_500)
  try {
    build = `1.2.3+${COMMIT}`
    const common = { id: "page", sent: 1, refused: 0, build }
    expect(await prove("/")).toEqual({ ...common, requestedUrl: `${origin}/`, route: "home_en" })
    expect(await prove("/pt-br")).toEqual({
      ...common,
      requestedUrl: `${origin}/pt-br`,
      route: "home_pt_br",
    })
    for (const other of ["1.2.3+local", "1.2.3+a9ec26f", "1.2.3", ""]) {
      build = other
      expect(await prove("/"), other).toMatchObject({ sent: 0, refused: 0, build: "", route: "" })
    }
    build = `1.2.3+${COMMIT}`
    client = false
    expect((await prove("/")).sent, "the tag of a file that does not exist").toBe(0)
    expect(received.filter((entry) => entry.includes("/rum/v1/traces"))).toEqual([])
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test("takes only the messages that the endpoint of the RUM accepts", async ({ browser }) => {
  test.slow()
  const build = `1.2.3+${COMMIT}`
  let script = ""
  const received: string[] = []
  const server = createServer((request, response) => {
    received.push(`${request.method} ${request.url}`)
    if (request.url?.endsWith(".ts")) {
      response
        .writeHead(200, { "content-type": "text/javascript" })
        .end(compiled(request.url.slice(1)))
      return
    }
    response.writeHead(200, { "content-type": "text/html" }).end(
      `<!doctype html><title>x</title><meta name="version" content="${build}"><script type="module" src="/rum-client.ts"></script><h1>Page</h1><script type="module">
        import { buildOtlpPayload } from "/contract.ts"
        // The page that sends has not been left yet, so the client of the RUM comes after it.
        const own = { serviceVersion: "1.2.3", vcsRevision: "${COMMIT}", instanceId: "b".repeat(32) }
        const span = (route) => ({ kind: "js_error", route, errorType: "error", startMs: Date.now(), endMs: Date.now() })
        const payload = (routes = ["home_en"], resource = own) => buildOtlpPayload(resource, routes.map(span))
        const send = (body, address = "/rum/v1/traces", type = "application/json") =>
          fetch(address, { method: "POST", headers: { "content-type": type }, body: typeof body === "string" ? body : JSON.stringify(body) })
        ${script}
      </script>`
    )
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    for (const [name, code, sent, refused] of [
      ["the client alone", "", 1, 0],
      ["a valid one before it", "await send(payload())", 2, 0],
      ["a question before it", 'await fetch("/rum/v1/traces")', 1, 0],
      ["a query", 'await send(payload(), "/rum/v1/traces?key=SENTINEL-7c1e90")', 1, 1],
      ["an empty query", 'await send(payload(), "/rum/v1/traces?")', 1, 1],
      ["another type", 'await send(payload(), undefined, "text/plain")', 1, 1],
      ["what is not JSON", 'await send("SENTINEL-7c1e90")', 1, 1],
      ["one field more", "await send({ ...payload(), more: 1 })", 1, 1],
      ["no span", "await send(payload([]))", 1, 1],
      ["two routes", 'await send(payload(["home_en", "home_pt_br"]))', 1, 1],
      [
        "another build",
        'await send(payload(undefined, { ...own, vcsRevision: "c".repeat(40) }))',
        1,
        1,
      ],
      ["one that is too large", 'await send(JSON.stringify(payload()) + " ".repeat(65_536))', 1, 1],
      // After the good one, which does not end the visit at once.
      [
        "one right after it",
        'addEventListener("pagehide", () => setTimeout(() => send("x"), 100))',
        1,
        1,
      ],
    ] as const) {
      script = code
      const proof = await collectRum(browser, "page", `${origin}/`, undefined, 3_000)
      expect(proof, name).toEqual({
        ...{ id: "page", requestedUrl: `${origin}/`, build, route: "home_en" },
        ...{ sent, refused },
      })
    }
    // Neither what is accepted nor what is refused leaves the browser.
    expect(received.filter((entry) => entry.includes("/rum/v1/traces"))).toEqual([])
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
