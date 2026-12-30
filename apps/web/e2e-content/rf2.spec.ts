// What the RF2 collector sees in a real browser, on pages made for it. The application itself is
// measured by scripts/release-measure.mts.
import { createHash } from "node:crypto"
import { once } from "node:events"
import { createServer, type RequestListener } from "node:http"
import type { AddressInfo } from "node:net"

import { expect, test } from "../e2e/playwright-test"
import { collectRf2 } from "../measure/collect-rf2"
import { currentPlan } from "../measure/current-plan"
import { problemsOf } from "../measure/judge"
import { runsAs } from "../measure/scripts"

const HTML = { "content-type": "text/html" }
const JS = { "content-type": "text/javascript" }

const serve = async (listener: RequestListener) => {
  const server = createServer(listener).listen(0, "127.0.0.1")
  await once(server, "listening")
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}
const page = (body: string) =>
  `<!doctype html><html lang="en"><body><main><h1>Page</h1></main>${body}</body></html>`

test("runs exactly the inline scripts that the budget counts", async ({ browser }) => {
  const types = [
    ...[null, "", " ", "module", "MODULE", " module ", "text/javascript", "application/javascript"],
    ...["application/ecmascript", "application/x-ecmascript", "application/x-javascript"],
    ...["text/ecmascript", "text/jscript", "text/livescript", "text/x-ecmascript"],
    ...["text/x-javascript", "text/javascript1.0", "text/javascript1.5", "text/javascript1.6"],
    ...["text/javascript; charset=utf-8", "application/ld+json", "application/json"],
    ...["importmap", "speculationrules", "text/plain", "javascript"],
  ]
  const tags = [
    ...types.map((type) => ({ type, language: null, nomodule: false })),
    { type: null, language: "JavaScript1.5", nomodule: false },
    { type: null, language: "vbscript", nomodule: false },
    { type: null, language: null, nomodule: true },
    { type: "module", language: null, nomodule: true },
  ]
  const attributes = ({ type, language, nomodule }: (typeof tags)[number]) =>
    [
      type === null ? "" : `type="${type}"`,
      language === null ? "" : `language="${language}"`,
      nomodule ? "nomodule" : "",
    ].join(" ")
  const { origin, close } = await serve((_, response) =>
    response
      .writeHead(200, HTML)
      .end(
        page(
          `<script>window.ran = []</script>` +
            tags
              .map((tag, index) => `<script ${attributes(tag)}>window.ran.push(${index})</script>`)
              .join("") +
            `<noscript><script>window.ran.push("noscript")</script></noscript>` +
            `<template><script>window.ran.push("template")</script></template>`
        )
      )
  )
  try {
    const context = await browser.newContext()
    const probe = await context.newPage()
    await probe.goto(origin)
    const ran = await probe.evaluate(() => (window as unknown as { ran: number[] }).ran)
    await context.close()
    const counted = tags.flatMap((tag, index) => (runsAs(tag) === null ? [] : [index]))
    expect(ran.toSorted((left, right) => left - right)).toEqual(counted)
    expect(counted.length).toBeGreaterThan(15)

    const { inline, inert } = await collectRf2(browser, "types", `${origin}/`, "light", [])
    // The first script only makes the list.
    expect(inline.map(({ position }) => position - 1)).toEqual([-1, ...counted])
    expect(inline.length + inert.length).toBe(tags.length + 1)
  } finally {
    close()
  }
})

test("refuses a script that runs only in one of the images, whatever its type", async ({
  browser,
}) => {
  // Not compressible, so that it also passes the budget.
  const extra = Array.from({ length: 9_000 }, (_, index) =>
    createHash("sha256").update(String(index)).digest("hex")
  ).join("")
  const document = (inline: string) =>
    page(`<script type="module" src="/_astro/rum-client.0123456789.js"></script>${inline}`)
  const image = async (surface: "real" | "test", inline: string) => {
    const { origin, close } = await serve((request, response) => {
      if (request.url === "/") response.writeHead(200, HTML).end(document(inline))
      else response.writeHead(200, JS).end("export {}")
    })
    try {
      const sample = await collectRf2(
        browser,
        `${surface} home en light`,
        `${origin}/`,
        "light",
        []
      )
      return { origin, sample }
    } finally {
      close()
    }
  }
  const [scenario] = currentPlan().rf2
  if (!scenario) throw new Error("no scenario")
  const rf2 = (["real", "test"] as const).map((surface) => ({
    ...scenario,
    surface,
    id: `${surface} home en light`,
  }))
  const problemsWith = async (inline: string) => {
    const [real, test] = [await image("real", inline), await image("test", "")]
    return problemsOf({
      plan: { rf1: [], rf2, absences: [] },
      bases: { static: "", real: real.origin, test: test.origin },
      rf1: [],
      rf2: [real.sample, test.sample],
    }).filter((problem) => /only in|budget/.test(problem))
  }
  for (const type of ["application/ecmascript", "text/x-javascript", "module"]) {
    const problems = await problemsWith(`<script type="${type}">window.extra = "${extra}"</script>`)
    expect(problems, type).toHaveLength(2)
    expect(problems[0], type).toMatch(/above the budget of 105624/)
    expect(problems[1], type).toMatch(/inline script 1 .* only in the real image/)
  }
  // The same bytes as data neither run nor count.
  expect(
    await problemsWith(`<script type="application/ld+json">{"extra":"${extra}"}</script>`)
  ).toEqual([])
})

/** An island as Astro leaves it: it loses `ssr` when its component has started. */
const island = `<astro-island component-export="Late" component-url="/late.js" ssr></astro-island>`

test("waits for a script that is only asked for after the network is idle", async ({ browser }) => {
  const { origin, close } = await serve((request, response) => {
    if (request.url === "/late.js") {
      response.writeHead(200, JS).end('import "./dependency.js"; window.started()')
    } else if (request.url === "/dependency.js" || request.url === "/after.js") {
      response.writeHead(200, JS).end("export {}")
    } else {
      response.writeHead(200, HTML).end(
        page(`${island}<script>
          const element = document.querySelector("astro-island")
          window.started = () => {
            element.removeAttribute("ssr")
            // The component asks for another one as soon as it is on the page.
            requestAnimationFrame(() => import("/after.js"))
          }
          window.addEventListener("go", () => import("/late.js"))
        </script>`)
      )
    }
  })
  // The page starts the island only when it is told, and it is told only after the idle network.
  const release = (async () => {
    const context = await new Promise<import("@playwright/test").BrowserContext>((resolve) =>
      browser.once("context", resolve)
    )
    const opened = context.pages()[0] ?? (await context.waitForEvent("page"))
    await opened.waitForURL(`${origin}/`)
    await opened.waitForLoadState("networkidle")
    const before = await opened.evaluate(() => performance.getEntriesByType("resource").length)
    await opened.evaluate(() => window.dispatchEvent(new Event("go")))
    return before
  })()
  try {
    const sample = await collectRf2(browser, "late", `${origin}/`, "light", ["Late"])
    expect(await release, "nothing had been asked for when the network was idle").toBe(0)
    expect(sample.external.map(({ name }) => name)).toEqual([
      "/after.js",
      "/dependency.js",
      "/late.js",
    ])
    expect(sample.missing).toEqual([])
    expect(sample.page?.islands).toEqual([{ name: "Late", hydrated: true }])
  } finally {
    close()
  }
})

test("says what did not load when the application does not start", async ({ browser }) => {
  const { origin, close } = await serve((request, response) => {
    if (request.url === "/late.js") {
      response.writeHead(200, JS).end('import "./dependency.js"')
    } else if (request.url === "/dependency.js") {
      response.writeHead(404, JS).end("")
    } else {
      response.writeHead(200, HTML).end(
        page(`${island}<script type="module" src="/_astro/rum-client.0123456789.js"></script>
          <script>import("/late.js").catch(() => {})</script>`)
      )
    }
  })
  try {
    const sample = await collectRf2(browser, "broken", `${origin}/`, "light", ["Late"], 2_000)
    expect(sample.missing).toEqual(["/_astro/rum-client.0123456789.js", "/dependency.js"])
    expect(sample.page?.islands).toEqual([{ name: "Late", hydrated: false }])
    expect(sample.external.map(({ name }) => name)).toEqual(["/late.js"])
  } finally {
    close()
  }
})
