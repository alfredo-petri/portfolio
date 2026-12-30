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
    const common = { id: "page", sent: 1, build }
    expect(await prove("/")).toEqual({ ...common, requestedUrl: `${origin}/`, route: "home_en" })
    expect(await prove("/pt-br")).toEqual({
      ...common,
      requestedUrl: `${origin}/pt-br`,
      route: "home_pt_br",
    })
    for (const other of ["1.2.3+local", "1.2.3+a9ec26f", "1.2.3", ""]) {
      build = other
      expect(await prove("/"), other).toMatchObject({ sent: 0, build: "+", route: "" })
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
