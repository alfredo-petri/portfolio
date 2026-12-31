// The RF1 collector on a page made for it: Lighthouse measures, and the page is read in that same
// navigation. The limits are judged apart, without a browser.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { expect, test } from "../e2e/playwright-test"
import { collectRf1 } from "../measure/collect-rf1"
import { BROWSER, LIGHTHOUSE_VERSION } from "../measure/judge"
import { reachesFloor } from "../measure/scores"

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
    const told: object[] = []
    const tell = (metrics: object) => void told.push(metrics)
    const fast = await collectRf1("fast", 1, `${origin}/`, undefined, tell)
    // The real report has the five metrics, with what the score of this same navigation is made of.
    const metric = (weight: number) => ({ value: expect.any(Number), weight })
    expect(told).toHaveLength(1)
    expect(told[0]).toMatchObject({
      ...{ FCP: metric(10), LCP: metric(25), TBT: metric(30), SI: metric(10) },
      CLS: { value: 0, score: 1, weight: 25, points: 2_500 },
      total: fast.performance?.points,
    })
    expect(fast).not.toHaveProperty("metrics")
    expect(fast).toMatchObject({
      lighthouse: LIGHTHOUSE_VERSION,
      formFactor: "mobile",
      finalUrl: `${origin}/`,
      error: null,
      cls: 0,
    })
    expect(fast.browser).toContain(BROWSER)
    // The numbers are good, and only the page tells that it is not the planned one.
    expect(fast.performance).toMatchObject({ weight: 100 })
    expect(fast.performance && reachesFloor(fast.performance)).toBe(true)
    expect(fast.accessibility?.points).toBe(100 * (fast.accessibility?.weight ?? 0))
    expect(fast.page).toMatchObject({
      status: 200,
      title: "Error",
      headings: ["Something went wrong"],
      islands: [],
      build: null,
      rum: 0,
    })
    expect(asked, "one navigation, and none only to read the page").toBe(1)

    const gone = await collectRf1("gone", 1, `${origin}/gone`, undefined, tell)
    expect(gone.error).toBe("ERRORED_DOCUMENT_REQUEST")
    expect(gone.performance).toBeNull()
    expect(told).toHaveLength(2)
    expect(told[1]).toMatchObject({ total: null })
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

// In a process of its own, as the command of the CI: what is left of Lighthouse must not end it before
// the cleanup. Only its own controller interrupts it, and no signal is sent.
const STOPPED = `
  import { collectRf1 } from ${JSON.stringify(resolve(import.meta.dirname, "../measure/collect-rf1.ts"))}
  import { readdirSync } from "node:fs"
  import { tmpdir } from "node:os"
  const control = new AbortController()
  process.stdin.once("data", () => control.abort("SIGTERM"))
  const error = await collectRf1("stopped", 1, process.argv[1], control.signal).catch((e) => e)
  await new Promise((resolve) => setTimeout(resolve, 500))
  const profiles = readdirSync(tmpdir()).filter((name) => name.startsWith("portfolio-measure-"))
  process.stdout.write(JSON.stringify([error.message, profiles]), () => process.exit())
`

test("stops in the middle of a run, and cleans up before it ends", async () => {
  test.setTimeout(60_000)
  const profiles = mkdtempSync(join(tmpdir(), "portfolio-stopped-"))
  let interrupt = () => {}
  let left = 0
  const server = createServer((_, response) => {
    // The page never ends, so only the interruption does.
    response.on("close", () => (left += 1))
    interrupt()
    response
      .writeHead(200, { "content-type": "text/html" })
      .write("<!doctype html><title>x</title>")
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const child = spawn(process.execPath, ["--input-type=module", "-e", STOPPED, `${origin}/`], {
    env: { ...process.env, TMPDIR: profiles },
    stdio: ["pipe", "pipe", "pipe"],
  })
  interrupt = () => child.stdin.write("now")
  let output = ""
  let errors = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk))
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (errors += chunk))
  try {
    const [code] = (await once(child, "close")) as [number | null]
    expect(code, errors).toBe(0)
    // The profile of its browser is gone too.
    expect(JSON.parse(output)).toEqual(["the measurement was interrupted", []])
    expect(left, "the browser let the request go").toBeGreaterThan(0)
  } finally {
    server.closeAllConnections()
    server.close()
    rmSync(profiles, { recursive: true, force: true })
  }
})
