// The RF1 collector on a page made for it: Lighthouse measures, and the page is read in that same
// navigation. The limits are judged apart, without a browser.
import { once } from "node:events"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import { expect, test } from "../e2e/playwright-test"
import { collectRf1 } from "../measure/collect-rf1"
import { BROWSER, LIGHTHOUSE_VERSION } from "../measure/judge"

test("measures a page and says which one it was, even when it is only a fast error", async () => {
  test.setTimeout(120_000)
  let asked = 0
  const server = createServer((request, response) => {
    if (request.url === "/") asked += 1
    const status = request.url === "/gone" ? 404 : 200
    response
      .writeHead(status, { "content-type": "text/html" })
      .end(
        '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Error</title></head><body><main><h1>Something went wrong</h1></main></body></html>'
      )
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const fast = await collectRf1("fast", 1, `${origin}/`)
    expect(fast).toMatchObject({
      lighthouse: LIGHTHOUSE_VERSION,
      formFactor: "mobile",
      finalUrl: `${origin}/`,
      error: null,
      cls: 0,
    })
    expect(fast.browser).toContain(BROWSER)
    // The numbers are good, and only the page tells that it is not the planned one.
    expect(fast.performance).toBeGreaterThanOrEqual(0.95)
    expect(fast.page).toMatchObject({
      status: 200,
      title: "Error",
      headings: ["Something went wrong"],
      islands: [],
      rum: 0,
    })
    expect(asked, "one navigation, and none only to read the page").toBe(1)

    const gone = await collectRf1("gone", 1, `${origin}/gone`)
    expect(gone.error).toBe("ERRORED_DOCUMENT_REQUEST")
    expect(gone.performance).toBeNull()
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
