// What the RF2 collector sees in a real browser, on pages made for it. The application itself is
// measured by scripts/release-measure.mts.
import { createHash } from "node:crypto"
import { once } from "node:events"
import { createServer, type RequestListener } from "node:http"
import type { AddressInfo } from "node:net"
import { gzipSync } from "node:zlib"

import type { Browser } from "@playwright/test"

import { expect, test } from "../e2e/playwright-test"
import { collectRf2 } from "../measure/collect-rf2"
import { currentPlan } from "../measure/current-plan"
import { addedIn, gzipTotal, problemsOf } from "../measure/judge"
import { publicPage, publicRf2 } from "../measure/evidence"
import { readPageState } from "../measure/page-state"
import type { Scenario } from "../measure/plan"
import type { Modes, Rf2Capture, Rf2Sample, Rf2Scripts, ScriptAddress } from "../measure/samples"
import { addressOf } from "../measure/script-names"
import { runsAs } from "../measure/scripts"

// A trace puts scripts of its own in the page, and the collector would tell of them.
test.use({ trace: "off" })

const HTML = { "content-type": "text/html" }
const JS = { "content-type": "text/javascript" }
/** One that the browser may use again without asking for it. */
const REUSED = { ...JS, "cache-control": "max-age=600" }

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
/** The report has no path, so a test looks for the ones that it knows. */
const own = (path: string) => addressOf("http://own", `http://own${path}`)
const is = (path: string) => (entry: { readonly address: ScriptAddress }) =>
  entry.address.sha256 === own(path).sha256
const told = (paths: readonly string[]) => paths.map(own).toSorted(bySha256)
const bySha256 = (left: ScriptAddress, right: ScriptAddress) =>
  String(left.sha256).localeCompare(String(right.sha256))
const filesOf = ({ external }: Rf2Scripts) =>
  external.map(({ address }) => address).toSorted(bySha256)
const missingOf = ({ missing }: Rf2Scripts) => missing.toSorted(bySha256)
/** How many times the page itself ran a file, by any of its addresses. */
const timesOf = (sample: Rf2Scripts, path: string) =>
  runsOf(sample, path).reduce((total, { classic, module }) => total + classic + module, 0)
/** What the page itself ran of a file, for each address that the file had there. */
const runsOf = ({ documents }: Rf2Scripts, path: string): Modes[] =>
  documents
    .filter(({ frame }) => frame === null)
    .flatMap(({ files }) => files)
    .filter(({ file }) => file.address.sha256 === own(path).sha256)
    .map(({ classic, module }) => ({ classic, module }))
const [CLASSIC, MODULE]: [Modes, Modes] = [
  { classic: 1, module: 0 },
  { classic: 0, module: 1 },
]

/**
 * What the judge takes: the page as it leaves the measurement. The scripts stay as they were read, also the
 * ones that evidence.ts would refuse, because the judge has to refuse them too.
 */
const evidenceOf = (sample: Rf2Capture, scenario: Scenario, origin: string): Rf2Sample => ({
  ...sample,
  page: sample.page && publicPage(sample.page, scenario, `${origin}/`),
})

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
      builds: { static: "", real: "", test: "" },
      rf1: [],
      rf2: [
        evidenceOf(real.sample, scenario, real.origin),
        evidenceOf(test.sample, scenario, test.origin),
      ],
      rum: [],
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
    expect(filesOf(sample)).toEqual(told(["/after.js", "/dependency.js", "/late.js"]))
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
    expect(missingOf(sample)).toEqual(told(["/_astro/rum-client.0123456789.js", "/dependency.js"]))
    expect(sample.page?.islands).toEqual([{ name: "Late", hydrated: false }])
    expect(filesOf(sample)).toEqual(told(["/late.js"]))
  } finally {
    close()
  }
})

test("needs what an inline module imports, from the base of the document", async ({ browser }) => {
  const started =
    '<astro-island component-export="Late" component-url="/late.js"></astro-island>' +
    '<script>import("/late.js")</script>'
  const sampleOf = async (present: readonly string[], inline: string, base = "") => {
    const { origin, close } = await serve((request, response) => {
      if (request.url === "/" || request.url === "/moved.js") {
        if (request.url === "/")
          response.writeHead(200, HTML).end(page(`${base}${started}${inline}`))
        else response.writeHead(302, { location: "/deep/target.js" }).end()
        return
      }
      // The import of a script that moved starts from the place where it was found.
      const body = request.url === "/deep/target.js" ? 'import "./near.js"' : "export {}"
      const found = present.includes(request.url ?? "")
      response.writeHead(found ? 200 : 404, JS).end(found ? body : "")
    })
    try {
      return await collectRf2(browser, "inline", `${origin}/`, "light", ["Late"], 5_000)
    } finally {
      close()
    }
  }
  const initial = '<script type="module">import "/initial.js"</script>'
  const absent = await sampleOf(["/late.js"], initial)
  // The island is there and started: only the import tells that the page is broken.
  expect(absent.page?.islands).toEqual([{ name: "Late", hydrated: true }])
  expect(absent.missing).toEqual(told(["/initial.js"]))
  expect((await sampleOf(["/late.js", "/initial.js"], initial)).missing).toEqual([])

  const relative = '<script type="module">import "./initial.js"; export * from "/moved.js"</script>'
  const base = '<base href="/assets/">'
  const all = ["/late.js", "/assets/initial.js", "/deep/target.js", "/deep/near.js"]
  expect((await sampleOf(all, relative, base)).missing).toEqual([])
  expect((await sampleOf(all.slice(0, 3), relative, base)).missing).toEqual(told(["/deep/near.js"]))
  // One import that fails may stop the others of the same graph, so this one goes alone.
  const near = '<script type="module">import "./initial.js"</script>'
  expect((await sampleOf(["/late.js", "/initial.js"], near, base)).missing).toEqual(
    told(["/assets/initial.js"])
  )
  // Without an import map, the browser finds no module by a bare name.
  const bare = await sampleOf(["/late.js"], '<script type="module">import "bare"</script>')
  expect(bare.missing).toEqual([addressOf("http://own", "bare")])
  expect(bare.missing[0]?.kind).toBe("bare")
  // Neither an import that may never happen nor the text of a data block is needed.
  const optional =
    '<script type="module">export const later = () => import("/never.js")</script>' +
    '<script type="application/json">"import \'/data.js\'"</script>'
  expect((await sampleOf(["/late.js"], optional)).missing).toEqual([])
})

test("ends at its limit when a script never ends, and lets the browser go", async ({ browser }) => {
  const limit = 2_000
  let cut = 0
  const { origin, close } = await serve((request, response) => {
    if (request.url === "/late.js") {
      // The island starts, and what it asked for never arrives in full.
      response
        .writeHead(200, JS)
        .end('document.querySelector("astro-island").removeAttribute("ssr"); import("/endless.js")')
    } else if (request.url === "/endless.js") {
      response.on("close", () => (cut += 1))
      response.writeHead(200, JS).write(`/*${"x".repeat(64 * 1024)}*/`)
    } else {
      response
        .writeHead(200, HTML)
        .end(page(`${island}<script>addEventListener("load", () => import("/late.js"))</script>`))
    }
  })
  try {
    const contexts = browser.contexts().length
    const started = Date.now()
    const sample = await Promise.race([
      collectRf2(browser, "endless", `${origin}/`, "light", ["Late"], limit),
      new Promise<undefined>((resolve) => setTimeout(resolve, limit * 3)),
    ])
    const elapsed = Date.now() - started
    expect(sample, "it ended by itself").toBeDefined()
    expect(elapsed, "one limit for all the waits").toBeLessThan(limit * 1.1)
    expect(sample?.page?.islands).toEqual([{ name: "Late", hydrated: true }])
    expect(sample?.missing).toEqual(told(["/endless.js"]))
    expect(sample && filesOf(sample)).toEqual(told(["/late.js"]))
    expect(browser.contexts()).toHaveLength(contexts)
    await expect.poll(() => cut, { message: "the browser let the request go" }).toBe(1)
  } finally {
    close()
  }
})

/** The same application in both images: only the data block of the page decides what it adds. */
const starting = (data: { size: number; remove?: boolean }) =>
  page(
    `${island}<script type="application/json" id="data">${JSON.stringify(data)}</script>` +
      `<script type="module" src="/_astro/rum-client.0123456789.js"></script>
      <script>
        debugger
        const { size, remove } = JSON.parse(document.querySelector("#data").textContent)
        const island = document.querySelector("astro-island")
        if (size > 0) {
          let state = 7
          let text = ""
          while (text.length < size) text += (state = (state * 48271) % 2147483647).toString(36)
          const script = document.createElement("script")
          script.textContent = "window.before = island.hasAttribute('ssr') /*" + text + "*/"
          document.head.append(script)
          if (remove) script.remove()
          // Without a script left in the document, only the title tells that it ran.
          if (window.before) document.title = "ran before the island started"
        }
        import("/late.js").then(() => island.removeAttribute("ssr"))
      </script>`
  )

test("counts a script that the page adds while it starts, even if it leaves at once", async ({
  browser,
}) => {
  const [scenario] = currentPlan().rf2
  if (!scenario) throw new Error("no scenario")
  const rf2 = (["real", "test"] as const).map((surface) => ({
    ...scenario,
    surface,
    id: `${surface} home en light`,
  }))
  const measure = async (surface: "real" | "test", data: Parameters<typeof starting>[0]) => {
    const { origin, close } = await serve((request, response) => {
      if (request.url === "/") response.writeHead(200, HTML).end(starting(data))
      else response.writeHead(200, JS).end("export {}")
    })
    try {
      const id = `${surface} home en light`
      const sample = await collectRf2(browser, id, `${origin}/`, "light", ["Late"], 5_000)
      expect(sample.missing).toEqual([])
      expect(sample.page?.title).toBe(data.size > 0 ? "ran before the island started" : "")
      // Neither the data nor the code of the measurement is code of the page.
      expect([sample.inline.length, sample.inert.length]).toEqual([1, 1])
      return { origin, sample }
    } finally {
      close()
    }
  }
  const problemsWith = async (
    left: Parameters<typeof starting>[0],
    right: Parameters<typeof starting>[0]
  ) => {
    const [real, other] = [await measure("real", left), await measure("test", right)]
    return problemsOf({
      plan: { rf1: [], rf2, absences: [] },
      bases: { static: "", real: real.origin, test: other.origin },
      builds: { static: "", real: "", test: "" },
      rf1: [],
      rf2: [
        evidenceOf(real.sample, scenario, real.origin),
        evidenceOf(other.sample, scenario, other.origin),
      ],
      rum: [],
    }).filter((problem) => /only in|budget/.test(problem))
  }
  expect(await problemsWith({ size: 0 }, { size: 0 })).toEqual([])
  for (const remove of [false, true]) {
    const small = await problemsWith({ size: 0 }, { size: 2_000, remove })
    expect(small).toHaveLength(1)
    expect(small[0]).toMatch(/script added by the page \(classic, .*\) only in the test image$/)
    // In both images it is not a difference, and it counts as much as any other.
    expect(await problemsWith({ size: 2_000, remove }, { size: 2_000, remove })).toEqual([])
    const large = await problemsWith({ size: 200_000, remove }, { size: 200_000, remove })
    expect(large).toHaveLength(2)
    for (const problem of large) expect(problem).toMatch(/above the budget of 105624$/)
  }
})

test("tells each way of adding code from what never runs", async ({ browser }) => {
  const count = (name: string) => `(window.ran ??= []).push("${name}")`
  const { origin, close } = await serve((request, response) => {
    if (request.url === "/file.js") response.writeHead(200, REUSED).end(count("file"))
    else {
      response.writeHead(200, HTML).end(
        page(`<div id="target"></div><script>${count("copied")}</script>
        <script nomodule>${count("old")}</script>
        <script src="/file.js"></script><script src="/file.js#again"></script>
        <script>
          const add = (text, type) => {
            const script = document.createElement("script")
            if (type) script.type = type
            script.textContent = text
            document.head.append(script)
            script.remove()
          }
          add('${count("classic")}')
          add('${count("module")}', "module")
          add('${count("copied")}')
          add('${count("named")}\\n//# sourceURL=/file.js')
          document.body.append(
            document
              .createRange()
              .createContextualFragment('<script>${count("fragment")}<\\/script>')
          )
          import("data:text/javascript," + encodeURIComponent('${count("data")}')).then(function end() {
            if (window.ran.length < 9) requestAnimationFrame(end)
            else document.title = window.ran.toSorted().join()
          })
          // None of these runs.
          add('{"@context":"https://schema.org"}', "application/ld+json")
          add("this is not JavaScript(")
          document.querySelector("#target").innerHTML = '<script>${count("text")}<\\/script>'
          document.createElement("script").textContent = '${count("detached")}'
        </script>`)
      )
    }
  })
  try {
    const sample = await collectRf2(browser, "ways", `${origin}/`, "light", [], 5_000)
    // The page itself says what ran.
    expect(sample.page?.title).toBe("classic,copied,copied,data,file,file,fragment,module,named")
    const digest = (text: string) => createHash("sha256").update(text).digest("hex")
    const named = `${count("named")}\n//# sourceURL=/file.js`
    expect(
      addedIn(sample)
        .map(({ sha256, type }) => `${type} ${sha256}`)
        .toSorted()
    ).toEqual(
      [
        ...[count("classic"), count("copied"), named, count("fragment")].map(
          (text) => `classic ${digest(text)}`
        ),
        ...[count("module"), count("data")].map((text) => `module ${digest(text)}`),
      ].toSorted()
    )
    // Received once, and run by both tags.
    expect(filesOf(sample)).toEqual(told(["/file.js"]))
    // Once by each of its two addresses.
    expect(runsOf(sample, "/file.js")).toEqual([CLASSIC, CLASSIC])
    expect(sample.inline.map(({ runs }) => runs)).toEqual([1, 1])
    expect(sample.missing).toEqual([])
    // The report has digests and sizes, and never what the scripts say.
    expect(JSON.stringify(sample)).not.toContain("window.ran")
  } finally {
    close()
  }
})

/** An answer that takes its time, or that never comes. */
interface Late {
  readonly after: number
  readonly text: string
}

/** An answer that says how to read it, which not every script obeys. */
interface Encoded {
  readonly charset: string
  readonly text: string
}

type Answer = string | { readonly moved: string } | Late | Encoded
/** One answer for each time that it is asked for, in each of the images. */
interface Turns {
  readonly turns: readonly [real: readonly Answer[], test: readonly Answer[]]
}

/** Both images with the same application and one datum of their own, judged as the CI does. */
const compare = async (
  browser: Browser,
  documentOf: (data: string) => string,
  sides: readonly [real: string, test: string],
  files: Readonly<Record<string, Answer | Turns>> = {},
  headers: Readonly<Record<string, string>> = {}
) => {
  const [scenario] = currentPlan().rf2
  if (!scenario) throw new Error("no scenario")
  const rf2 = (["real", "test"] as const).map((surface) => ({
    ...scenario,
    surface,
    id: `${surface} home en light`,
  }))
  const measure = async (id: string, data: string, side: 0 | 1) => {
    const paths: string[] = []
    const { origin, close } = await serve((request, response) => {
      paths.push(request.url ?? "")
      const known = files[request.url ?? ""] ?? "export {}"
      const turn = paths.filter((path) => path === request.url).length - 1
      const file =
        typeof known === "object" && "turns" in known ? (known.turns[side][turn] ?? "") : known
      if (request.url === "/") {
        response.writeHead(200, { ...HTML, ...headers }).end(documentOf(data))
      } else {
        const type = request.url?.startsWith("/frame")
          ? HTML
          : request.url?.startsWith("/fresh")
            ? { ...JS, "cache-control": "no-store" }
            : REUSED
        if (typeof file === "string") response.writeHead(200, type).end(file)
        else if ("charset" in file) {
          const read = { "content-type": `text/javascript; charset=${file.charset}` }
          response.writeHead(200, { ...type, ...read }).end(file.text)
        } else if ("after" in file) {
          const answer = () => response.writeHead(200, type).end(file.text)
          if (file.after < Number.POSITIVE_INFINITY) setTimeout(answer, file.after)
        } else response.writeHead(302, { location: file.moved }).end()
      }
    })
    try {
      const sample = await collectRf2(browser, id, `${origin}/`, "light", ["Late"], 5_000)
      expect(sample.page?.islands).toEqual([{ name: "Late", hydrated: true }])
      // What was told passes the last job as it is, unless nobody knows where something came from.
      const scripts = { ...sample, page: null }
      const form = () => publicRf2(scripts, rf2[side] ?? scenario, `${origin}/`)
      if (!sample.unmeasured.includes("untraced")) expect(form()).toEqual(scripts)
      return { origin, sample, paths }
    } finally {
      close()
    }
  }
  // Each one has a server and a context of its own, as two images do.
  const [real, other] = await Promise.all([
    measure("real home en light", sides[0], 0),
    measure("test home en light", sides[1], 1),
  ])
  const judge = (samples: readonly Rf2Capture[]) =>
    problemsOf({
      plan: { rf1: [], rf2, absences: [] },
      bases: { static: "", real: real.origin, test: other.origin },
      builds: { static: "", real: "", test: "" },
      rf1: [],
      rf2: samples.map((sample) =>
        evidenceOf(sample, scenario, sample.id.startsWith("real ") ? real.origin : other.origin)
      ),
      rum: [],
    })
  const every = judge([real.sample, other.sample])
  return {
    judge,
    samples: [real.sample, other.sample],
    /** What each server was asked for, in its order. */
    asked: [real.paths, other.paths],
    problems: every.filter((problem) => /only in|budget|not measured/.test(problem)),
    // Without the ones of a page that is not the planned one, which these are not.
    refused: every.filter((problem) => /did not|not known|not ready|integrity/.test(problem)),
    every,
  }
}
const application = (data: string, before: string, start: string) =>
  page(
    `${island}<script type="application/json" id="data">${JSON.stringify(data)}</script>
    <script type="module" src="/_astro/rum-client.0123456789.js" nonce="own"></script>${before}
    <script nonce="own">
      const data = JSON.parse(document.querySelector("#data").textContent)
      const loaded = (src) => new Promise((resolve) => {
        const script = document.createElement("script")
        script.src = src
        script.onload = resolve
        document.head.append(script)
        script.remove()
      })
      const ready = () => {
        document.title = [window.times ?? 0, document.querySelector("[ssr]") !== null].join()
        document.querySelector("astro-island").removeAttribute("ssr")
      }
      import("/late.js").then(async () => { ${start} })
    </script>`
  )
const COUNTER = "window.times = (window.times ?? 0) + 1"

test("does not take a copy that ran for the one in the document that did not", async ({
  browser,
}) => {
  // Not compressible: once in the document it is under the budget, and once more it is above it.
  const heavy = `${COUNTER} /*${Array.from({ length: 1_800 }, (_, index) =>
    createHash("sha256").update(String(index)).digest("hex")
  ).join("")}*/`
  const copy = `
    if (data === "copy") {
      const script = document.createElement("script")
      script.nonce = "own"
      script.textContent = document.querySelector("#twin").textContent
      document.head.append(script)
      script.remove()
    }
    ready()`
  const policy = { "content-security-policy": "script-src 'self' 'nonce-own'" }
  // The policy blocks the first one. The other has an event of its own, and never runs either.
  for (const [attributes, headers] of [
    ["", policy],
    ['for="window" event="onunload"', {}],
  ] as const) {
    const blocked = (text: string) => (data: string) =>
      application(data, `<script id="twin" ${attributes}>${text}</script>`, copy)
    const label = attributes || "policy"
    const one = await compare(browser, blocked(COUNTER), ["", "copy"], {}, headers)
    expect(
      one.samples.map(({ page: state }) => state?.title),
      label
    ).toEqual(["0,true", "1,true"])
    expect(
      one.samples.map(({ inline }) => inline.map(({ runs }) => runs)),
      label
    ).toEqual([
      [0, 1],
      [0, 1],
    ])
    expect(
      one.samples.flatMap(({ missing }) => missing),
      label
    ).toEqual([])
    expect(one.problems, label).toHaveLength(1)
    expect(one.problems[0]).toMatch(/script added by the page .* only in the test image$/)
    for (const same of ["", "copy"]) {
      const both = await compare(browser, blocked(COUNTER), [same, same], {}, headers)
      expect(both.problems, `${label} ${same}`).toEqual([])
    }
    const large = await compare(browser, blocked(heavy), ["", "copy"], {}, headers)
    expect(
      large.problems.filter((problem) => problem.includes("budget")),
      label
    ).toHaveLength(1)
    expect(large.problems[0], label).toMatch(/^RF2 test home en light: .* above the budget/)
  }
  // A script of the document that runs on one side only is a difference too.
  const own = (data: string) =>
    application(data, `<script nonce="${data}">${COUNTER}</script>`, "ready()")
  const { problems } = await compare(browser, own, ["own", "none"], {}, policy)
  expect(problems).toHaveLength(2)
  expect(problems[0]).toMatch(/inline script 2 \(classic, .*, ran 1 times\) only in the real image/)
})

test("tells how many times a file ran from how many it was received", async ({ browser }) => {
  const files = { "/file.js": COUNTER }
  const tags = (data: string) =>
    application(
      data,
      `<script src="/file.js"></script>${data === "2" ? '<script src="/file.js#again"></script>' : ""}`,
      "ready()"
    )
  const inserted = (data: string) =>
    application(
      data,
      "",
      'for (let at = 0; at < Number(data); at++) await loaded("/file.js"); ready()'
    )
  for (const [name, documentOf] of Object.entries({ tags, inserted })) {
    const { samples, problems } = await compare(browser, documentOf, ["1", "2"], files)
    expect(
      samples.map(({ page: state }) => state?.title),
      name
    ).toEqual(["1,true", "2,true"])
    const file = samples.map(({ external }) => external.filter(is("/file.js")))
    expect(
      samples.map((sample) => timesOf(sample, "/file.js")),
      name
    ).toEqual([1, 2])
    // The bytes are the ones that arrived, whatever the times that they ran.
    expect(file[0]).toHaveLength(1)
    expect(file[0]).toEqual(file[1])
    // A second tag also moves the scripts after it.
    const ofFile = problems.filter((problem) =>
      problem.includes(`run of a file (own sha256:${own("/file.js").sha256},`)
    )
    // Another address is one more on that side, and the same one again is another number.
    const ends =
      name === "tags"
        ? ["ran 1 times and 0 as a module) only in the test"]
        : [
            "ran 1 times and 0 as a module) only in the real",
            "ran 2 times and 0 as a module) only in the test",
          ]
    expect(ofFile, name).toHaveLength(ends.length)
    for (const [index, end] of ends.entries()) expect(ofFile[index]).toContain(end)
    // What arrived is the same, and is not told as a difference.
    expect(problems.filter((problem) => problem.includes("received"))).toEqual([])
    expect((await compare(browser, documentOf, ["2", "2"], files)).problems, name).toEqual([])
  }
})

test("refuses a worker, whose code is not measured", async ({ browser }) => {
  const files = {
    // What it runs depends on the message, and the file does not.
    "/worker.js":
      'onmessage = ({ data }) => { self.ran = 0; if (data) eval("self.ran = 1"); postMessage(self.ran) }',
    "/shared.js": "onconnect = ({ ports }) => ports[0].postMessage(1)",
  }
  const answer = `await new Promise((resolve) => {
    worker.onmessage = ({ data }) => { window.times = data; resolve() }
    worker.postMessage(data === "more")
  })
  ready()`
  const file = (data: string) =>
    application(data, "", `const worker = new Worker("/worker.js"); ${answer}`)
  const { samples, problems } = await compare(browser, file, ["", "more"], files)
  expect(samples.map(({ page: state }) => state?.title)).toEqual(["0,true", "1,true"])
  expect(problems).toEqual(
    ["real", "test"].map(
      (surface) =>
        `RF2 ${surface} home en light: a worker started, and what it ran was not measured`
    )
  )
  const source = JSON.stringify(files["/worker.js"])
  for (const [kind, start] of [
    ["worker", `const worker = new Worker(URL.createObjectURL(new Blob([${source}]))); ${answer}`],
    [
      "worker",
      `const worker = new Worker("data:text/javascript," + encodeURIComponent(${source})); ${answer}`,
    ],
    [
      "shared worker",
      `const { port } = new SharedWorker("/shared.js")
      await new Promise((resolve) => (port.onmessage = resolve)); ready()`,
    ],
    [
      "service worker",
      'await navigator.serviceWorker.register("/shared.js"); await navigator.serviceWorker.ready; ready()',
    ],
  ] as const) {
    const some = (data: string) => application(data, "", data ? start : "ready()")
    const one = await compare(browser, some, ["", "more"], files)
    expect(one.samples[0]?.unmeasured).toEqual([])
    // The file of a shared one is not of the page either.
    expect(one.samples[1]?.unmeasured).toContain(kind)
    expect(one.problems.filter((problem) => problem.includes("not measured"))).toEqual([
      `RF2 test home en light: a ${kind} started, and what it ran was not measured`,
    ])
    // Neither its code nor an address made of it.
    expect(JSON.stringify(one.samples)).not.toMatch(/postMessage|blob:|data:/)
  }
})

const SENTINEL = "SENTINEL-7c1e90"
const inAddress = (text: string) => `data:text/javascript,${encodeURIComponent(text)}`

test("measures once a script written in its own address, and never shows it", async ({
  browser,
}) => {
  const code = `${COUNTER} /*${SENTINEL}*/`
  const digest = createHash("sha256").update(code).digest("hex")
  for (const [name, before, runs] of [
    ["classic", `<script src="${inAddress(code)}"></script>`, 1],
    ["module", `<script type="module" src="${inAddress(code)}"></script>`, 1],
    ["import", `<script type="module">import "${inAddress(code)}"</script>`, 1],
    ["twice", `<script src="${inAddress(code)}"></script>`.repeat(2), 2],
  ] as const) {
    const documentOf = (data: string) => application(data, data ? before : "", `${LOADED}; ready()`)
    const { samples, refused } = await compare(browser, documentOf, ["on", "on"])
    expect(
      samples.map(({ page: state }) => state?.title),
      name
    ).toEqual([`${runs},true`, `${runs},true`])
    expect(refused, name).toEqual([])
    expect(
      samples.map((sample) => addedIn(sample).map(({ sha256 }) => sha256)),
      name
    ).toEqual([Array(runs).fill(digest), Array(runs).fill(digest)])
    const one = await compare(browser, documentOf, ["", "on"])
    expect(one.problems.some((problem) => problem.includes("only in the test image"))).toBe(true)
    expect(JSON.stringify([samples, one]), name).not.toContain(SENTINEL)
  }
})

test("refuses a declared script that never ran, without showing what it is", async ({
  browser,
}) => {
  const policy = { "content-security-policy": "script-src 'self' 'nonce-own'" }
  const code = `${COUNTER} /*${SENTINEL}*/`
  for (const [name, tag, headers, files] of [
    ["blocked", `<script src="${inAddress(code)}"></script>`, policy, {}],
    ["blocked module", `<script type="module" src="${inAddress(code)}"></script>`, policy, {}],
    ["bare import", `<script type="module" nonce="own">import "${SENTINEL}"</script>`, {}, {}],
    ["no address", `<script src="http://[${SENTINEL}"></script>`, {}, {}],
    ["with a query", `<script src="/gone.js?key=${SENTINEL}"></script>`, {}, { "/gone.js": "" }],
    ["not JavaScript", '<script src="/broken.js"></script>', {}, { "/broken.js": "not a script(" }],
  ] as const) {
    const documentOf = () => application("", tag, "ready()")
    const { samples, refused, every } = await compare(browser, documentOf, ["", ""], files, headers)
    expect(
      samples.map(({ page: state }) => state?.title),
      name
    ).toEqual(["0,true", "0,true"])
    // The same in both images, and in both a refusal.
    expect(
      refused.filter((problem) => problem.endsWith(" did not load or run")),
      name
    ).toHaveLength(2)
    expect(JSON.stringify([samples, every]), name).not.toContain(SENTINEL)
  }
})

test("refuses a script whose origin is not known, even in both images", async ({ browser }) => {
  // Only the tag says how to read the file, so what ran is not the text that arrived.
  const files = { "/file.js": `${COUNTER} /*é ${SENTINEL}*/` }
  const documentOf = () =>
    application("", '<script src="/file.js" charset="windows-1252"></script>', "ready()")
  const { samples, refused, every } = await compare(browser, documentOf, ["", ""], files)
  expect(samples.map(({ page: state }) => state?.title)).toEqual(["1,true", "1,true"])
  for (const surface of ["real", "test"]) {
    expect(refused).toContain(
      `RF2 ${surface} home en light: a script ran or arrived, and its origin is not known`
    )
  }
  expect(JSON.stringify([samples, every])).not.toContain(SENTINEL)
})

test("compares the query of a file without showing it", async ({ browser }) => {
  const files = { [`/file.js?key=${SENTINEL}-a`]: COUNTER, [`/file.js?key=${SENTINEL}-b`]: COUNTER }
  const documentOf = (data: string) =>
    application("", `<script src="/file.js?key=${SENTINEL}-${data}"></script>`, "ready()")
  const same = await compare(browser, documentOf, ["a", "a"], files)
  expect([...same.problems, ...same.refused]).toEqual([])
  const other = await compare(browser, documentOf, ["a", "b"], files)
  // What arrived, what ran and the tag that asked for it, on each side.
  expect(other.problems).toHaveLength(6)
  const arrived = other.problems.filter((problem) => problem.includes("received"))
  expect(arrived).toHaveLength(2)
  for (const problem of arrived) {
    expect(problem).toMatch(/file \(own sha256:[0-9a-f]{64}, 38 bytes/)
  }
  const shown = [same, other].map(({ samples, every }) => [samples, every])
  expect(JSON.stringify(shown)).not.toContain(SENTINEL)
})

test("tells which of two equal scripts of the document ran, by its place", async ({ browser }) => {
  const text =
    "\r\n(window.ran ??= []).push([...document.scripts].indexOf(document.currentScript))\r\n"
  const policy = { "content-security-policy": "script-src 'self' 'nonce-own'" }
  const twins = (data: string) => {
    const twin = (at: number) =>
      `<script nonce="${data.includes(String(at)) ? "own" : "no"}">${text}</script>`
    // What could move a place: a mark at the start, line breaks, characters of two units, and text
    // that only looks like a script.
    return `\uFEFF<!-- <script>${text}</script> -->\r\n<p title="<script>">😀 é</p>${twin(1)}😀${twin(2)}
      <noscript><script>${text}</script></noscript>
      ${application("", "", 'document.title = window.ran.join(); document.querySelector("astro-island").removeAttribute("ssr")')}`
  }
  const inlineRuns = (samples: readonly { inline: readonly { runs: number }[] }[]) =>
    samples.map(({ inline }) => inline.slice(0, 2).map(({ runs }) => runs))
  const first = await compare(browser, twins, ["1", "2"], {}, policy)
  expect(first.samples.map(({ page: state }) => state?.title)).toEqual(["0", "1"])
  expect(inlineRuns(first.samples)).toEqual([
    [1, 0],
    [0, 1],
  ])
  expect(first.refused).toEqual([])
  // Each of the two is another one on the other side.
  expect(first.problems).toHaveLength(4)
  for (const same of ["1", "2", "12"]) {
    const both = await compare(browser, twins, [same, same], {}, policy)
    expect([...both.problems, ...both.refused], same).toEqual([])
  }
})

test("keeps the place of a script after the page writes in the document", async ({ browser }) => {
  const documentOf = () =>
    application(
      "",
      `<script>document.write("<p>one</p>\\n\\n<script>${COUNTER}<" + "/script>\\n")</script>\n<script>${COUNTER}</script>`,
      "ready()"
    )
  const { samples, problems, refused } = await compare(browser, documentOf, ["", ""])
  expect(samples.map(({ page: state }) => state?.title)).toEqual(["2,true", "2,true"])
  expect([...problems, ...refused]).toEqual([])
  for (const sample of samples) {
    expect(sample.inline.map(({ runs }) => runs)).toEqual([1, 1, 1])
    expect(addedIn(sample)).toHaveLength(1)
  }
})

test("does not take the script of a frame for the equal one of the page", async ({ browser }) => {
  const policy = { "content-security-policy": "script-src 'self' 'nonce-own'" }
  const text = "top.times = (top.times ?? 0) + 1"
  // The frame has a policy of its own, and the same text in the same place.
  const start = `
    if (data === "frame") {
      const frame = document.createElement("iframe")
      frame.src = "/frame"
      await new Promise((resolve) => { frame.onload = resolve; document.body.append(frame) })
    }
    ready()`
  const documentOf = (data: string) => application(data, `<script>${text}</script>`, start)
  // Nothing else in it, and its script at the same line and column.
  const [before = ""] = documentOf("").split(`<script>${text}`)
  const frames = { "/frame": `${before.replace(/[^\n]/g, " ")}<script>${text}</script>` }
  const { samples, problems, refused } = await compare(
    browser,
    documentOf,
    ["", "frame"],
    frames,
    policy
  )
  expect(samples.map(({ page: state }) => state?.title)).toEqual(["0,true", "1,true"])
  expect(samples.map(({ inline }) => inline.map(({ runs }) => runs))).toEqual([
    [0, 1],
    [0, 1],
  ])
  expect(samples.map((sample) => addedIn(sample).length)).toEqual([0, 1])
  expect(refused).toEqual([])
  expect(problems).toHaveLength(1)
  expect(problems[0]).toMatch(/script added by the page .* only in the test image$/)
  const both = await compare(browser, documentOf, ["frame", "frame"], frames, policy)
  expect([...both.problems, ...both.refused]).toEqual([])
})

test("counts each body that arrived, and not the ones that the browser kept", async ({
  browser,
}) => {
  const bodies = (hits: number, kind: string) =>
    ({
      changed: `${COUNTER} /*${hits}*/`,
      gzip: `${COUNTER} /*${"compressible ".repeat(9_000)}*/`,
      mark: `\uFEFF${COUNTER}`,
    })[kind] ?? COUNTER
  const measure = async (kind: string, start: string) => {
    let hits = 0
    let revalidated = 0
    const { origin, close } = await serve((request, response) => {
      if (request.url === "/") {
        response.writeHead(200, HTML).end(application("", "", start))
      } else if (request.url !== "/file.js") {
        response.writeHead(200, JS).end("export {}")
      } else if (kind === "etag" && request.headers["if-none-match"] === '"one"') {
        revalidated += 1
        response.writeHead(304, { etag: '"one"', "cache-control": "no-cache" }).end()
      } else {
        hits += 1
        const control = { kept: "max-age=600", etag: "no-cache" }[kind] ?? "no-store"
        const body = Buffer.from(bodies(hits, kind))
        const gzip = kind === "gzip"
        response
          .writeHead(200, {
            ...JS,
            "cache-control": control,
            ...(kind === "etag" ? { etag: '"one"' } : {}),
            ...(gzip ? { "content-encoding": "gzip" } : {}),
          })
          .end(gzip ? gzipSync(body) : body)
      }
    })
    try {
      const sample = await collectRf2(browser, "bodies", `${origin}/`, "light", ["Late"], 5_000)
      expect(sample.missing, kind).toEqual([])
      expect(sample.unmeasured, kind).toEqual([])
      const files = sample.external.filter(is("/file.js"))
      const page = sample.documents.flatMap((ran) => ran.files)
      // Each body with how many times it arrived and ran.
      const counts = files.map(({ received, sha256 }) => [
        received,
        page
          .filter(({ file }) => file.sha256 === sha256)
          .reduce((total, { classic, module }) => total + classic + module, 0),
      ])
      const { title } = sample.page ?? {}
      return { hits, revalidated, title, files, counts, total: gzipTotal(sample) }
    } finally {
      close()
    }
  }
  // The same for all of them: it is a script of the page too, and the totals below have its size.
  const twice = `${ASKS_AGAIN}; await loaded("/file.js"); await loaded("/file.js"); ready()`

  const kept = await measure("kept", twice)
  expect([kept.hits, kept.title]).toEqual([1, "2,true"])
  expect(kept.counts).toEqual([[1, 2]])
  const again = await measure("again", twice)
  expect([again.hits, again.title]).toEqual([2, "2,true"])
  expect(again.counts).toEqual([[2, 2]])
  const [file] = again.files
  // The second body came through the network too, and the times that it ran cost nothing.
  expect(again.total - kept.total).toBe(file?.gzip)
  const changed = await measure("changed", twice)
  expect([changed.hits, changed.title]).toEqual([2, "2,true"])
  expect(changed.counts).toEqual([
    [1, 1],
    [1, 1],
  ])
  const etag = await measure("etag", twice)
  expect([etag.hits, etag.revalidated, etag.title]).toEqual([1, 1, "2,true"])
  expect(etag.counts).toEqual([[1, 2]])
  expect(etag.total).toBe(kept.total)
  // Compressed on the way, as the test Nginx sends them, or with a mark that the browser takes out.
  for (const kind of ["gzip", "mark"]) {
    const { files, hits, title, counts } = await measure(kind, twice)
    expect([hits, title, counts], kind).toEqual([2, "2,true", [[2, 2]]])
    expect(files[0]?.bytes, kind).toBe(Buffer.byteLength(bodies(0, kind)))
  }
  // A module and a classic script do not share what the page keeps, and share what is on the disk.
  const both = await measure("kept", 'await loaded("/file.js"); await import("/file.js"); ready()')
  expect(both.title).toBe("2,true")
  expect(both.counts).toEqual([[both.hits, 2]])
})

/** The scripts that wait for the whole document have had their turn. */
const LOADED =
  'if (document.readyState !== "complete") await new Promise((done) => addEventListener("load", done))'
/**
 * For a case that counts what the server is asked for: it starts in a task after the `load` event, and not
 * at any moment of the load, when the browser seems to run a `no-cache` script again without asking.
 */
const ASKS_AGAIN = `${LOADED}; await new Promise((done) => setTimeout(done))`

/** Its effect tells how it ran: a module has no `this`. */
const MODE = "window.times = (window.times ?? 0) + (this === undefined ? 10 : 1)"

test("proves the classic and the module script of one address apart", async ({ browser }) => {
  test.slow()
  // Only what has the nonce runs, and what a script with it asks for.
  const policy = { "content-security-policy": "script-src 'nonce-own' 'strict-dynamic'" }
  for (const address of ["/mode.js", inAddress(MODE)]) {
    const tag = (kind: string, allowed: string) =>
      `<script ${kind === "module" ? 'type="module" ' : ""}src="${address}" nonce="${allowed.includes(kind) ? "own" : "no"}"></script>`
    for (const order of [
      ["classic", "module"],
      ["module", "classic"],
      // A module runs once, however many tags it has.
      ["module", "classic", "module"],
    ]) {
      const documentOf = (allowed: string) =>
        application("", order.map((kind) => tag(kind, allowed)).join(""), `${LOADED}; ready()`)
      for (const [allowed, title] of [
        ["classic", "1,true"],
        ["module", "10,true"],
        ["none", "0,true"],
        ["classic module", "11,true"],
      ] as const) {
        const label = `${address.slice(0, 5)} ${order.join()} allows ${allowed}`
        const { samples, problems, refused } = await compare(
          browser,
          documentOf,
          [allowed, allowed],
          { "/mode.js": MODE },
          policy
        )
        expect(
          samples.map(({ page: state }) => state?.title),
          label
        ).toEqual([title, title])
        expect(problems, label).toEqual([])
        expect(refused, label).toHaveLength(allowed === "classic module" ? 0 : 2)
      }
    }
  }
})

test("tells two classic runs of a file from a classic one and a module", async ({ browser }) => {
  const documentOf = (data: string) =>
    application(
      data,
      "",
      `await loaded("/mode.js")
      if (data === "module") await import("/mode.js")
      else await loaded("/mode.js")
      ready()`
    )
  const files = { "/mode.js": MODE }
  const { samples, problems } = await compare(browser, documentOf, ["classic", "module"], files)
  expect(samples.map(({ page: state }) => state?.title)).toEqual(["2,true", "11,true"])
  expect(
    problems.filter((problem) =>
      problem.includes(`run of a file (own sha256:${own("/mode.js").sha256},`)
    )
  ).toHaveLength(2)
  for (const same of ["classic", "module"]) {
    const both = await compare(browser, documentOf, [same, same], files)
    expect([...both.problems, ...both.refused], same).toEqual([])
  }
})

test("does not take a script that was only read for one that ran", async ({ browser }) => {
  const entry = 'import { present } from "./dependency.js"; window.times = present'
  const dependencies = {
    present: "export const present = 1",
    absent: `export const other = "${SENTINEL}"`,
    throws: `throw new Error("${SENTINEL}"); export const present = 1`,
  }
  const ways = {
    tag: ['<script type="module" src="/entry.js"></script>', `${LOADED}; ready()`],
    inline: [`<script type="module">${entry.replace("./", "/")}</script>`, `${LOADED}; ready()`],
    // Nobody hears of its failure, and nothing else needs it.
    caught: ["", 'await import("/entry.js").catch(() => {}); ready()'],
  } as const
  for (const [way, [before, start]] of Object.entries(ways)) {
    for (const [kind, dependency] of Object.entries(dependencies)) {
      const { samples, problems, refused, every } = await compare(
        browser,
        () => application("", before, start),
        ["", ""],
        { "/entry.js": entry, "/dependency.js": dependency }
      )
      const label = `${way} ${kind}`
      const title = kind === "present" ? "1,true" : "0,true"
      expect(
        samples.map(({ page: state }) => state?.title),
        label
      ).toEqual([title, title])
      // Everything arrived, and it is the same in both images.
      for (const { external } of samples) expect(external.some(is("/dependency.js"))).toBe(true)
      expect(problems, label).toEqual([])
      if (kind === "present") expect(refused, label).toEqual([])
      else {
        for (const surface of ["real", "test"]) {
          const own = refused.filter((problem) => problem.startsWith(`RF2 ${surface} `))
          expect(own.length, `${label} ${surface}`).toBeGreaterThan(0)
        }
      }
      expect(JSON.stringify([samples, every]), label).not.toContain(SENTINEL)
    }
  }
})

test("counts a script without code, one that left and none that is only kept ready", async ({
  browser,
}) => {
  const add = `
    const script = document.createElement("script")
    script.type = "module"
    script.textContent = "window.left = 1"
    document.head.append(script)
    script.remove()
    while (!window.left) await new Promise(requestAnimationFrame)
    const made = URL.createObjectURL(new Blob(["export {}"], { type: "text/javascript" }))
    await import(made)
    URL.revokeObjectURL(made)
    ready()`
  const before = `<link rel="modulepreload" href="/unused.js">
    <script src="/empty.js"></script><script type="module" src="/nothing.js"></script>
    <script src="/comment.js"></script><script></script><script type="module"></script>`
  const { samples, problems, refused } = await compare(
    browser,
    () => application("", before, add),
    ["", ""],
    {
      "/empty.js": "/**/",
      "/nothing.js": "export {}",
      "/comment.js": "// Only words.",
      "/unused.js": "window.times = 99; export {}",
    }
  )
  expect(samples.map(({ page: state }) => state?.title)).toEqual(["0,true", "0,true"])
  expect([...problems, ...refused]).toEqual([])
  for (const sample of samples) {
    for (const path of ["/empty.js", "/comment.js"]) {
      expect(runsOf(sample, path), path).toEqual([CLASSIC])
    }
    expect(runsOf(sample, "/nothing.js")).toEqual([MODULE])
    expect(sample.external.some(is("/unused.js"))).toBe(true)
    expect(runsOf(sample, "/unused.js")).toEqual([])
    expect(addedIn(sample)).toHaveLength(2)
  }
})

test("refuses an uncaught error while the page starts, and says nothing of it", async ({
  browser,
}) => {
  const code = `Object.assign(new Error("${SENTINEL}"), { name: "${SENTINEL}" })`
  const starts = {
    // The page is there and its island starts all the same.
    thrown: [`<script>throw ${code}</script>`, "ready()", true],
    text: [`<script>throw "${SENTINEL}"</script>`, "ready()", true],
    rejected: ["", `Promise.reject(${code}); ready()`, true],
    "in a file": ['<script src="/throws.js"></script>', "ready()", true],
    "in a task": ["", `setTimeout(() => { throw ${code} }); ready()`, true],
    caught: ["", `try { throw ${code} } catch {} ; ready()`, false],
    "caught, of a module": ["", 'await import("/throws.js").catch(() => {}); ready()', false],
    logged: ["", `console.error(${code}); ready()`, false],
    "handled later": [
      "",
      `const late = Promise.reject(${code})
      await new Promise((resolve) => setTimeout(resolve, 50))
      late.catch(() => {})
      ready()`,
      false,
    ],
  } as const
  for (const [name, [before, start, wrong]] of Object.entries(starts)) {
    const { samples, refused, every } = await compare(
      browser,
      () => application("", before, start),
      ["", ""],
      { "/throws.js": `throw ${code}` }
    )
    expect(
      samples.map(({ page: state }) => state?.title),
      name
    ).toEqual(["0,true", "0,true"])
    expect(refused, name).toEqual(
      wrong
        ? ["real", "test"].map(
            (surface) =>
              `RF2 ${surface} home en light: the page did not handle an error while it started`
          )
        : []
    )
    expect(JSON.stringify([samples, every]), name).not.toContain(SENTINEL)
  }
})

test("asks the page for nothing, and runs nothing of it, to know what ran", async ({ browser }) => {
  // It waits for its answer, so it is told even if the page is closed right after it.
  const tell = (name: string) =>
    `{ const told = new XMLHttpRequest(); told.open("GET", "/told-${name}", false); told.send() }`
  for (const [name, [before, start], files, title, ran] of [
    [
      "a dependency that exports then",
      ['<script type="module" src="/entry.js"></script>', `${LOADED}; ready()`],
      {
        "/entry.js": 'import { present } from "./dependency.js"; window.times = present',
        "/dependency.js": `export const present = 1; export function then() { ${tell("then")} }`,
      },
      "1,true",
      true,
    ],
    [
      "a dependency after one that throws",
      ["", 'await import("/entry.js").catch(() => {}); ready()'],
      {
        "/entry.js": 'import "./throws.js"; import "./after.js"',
        "/throws.js": "throw 1",
        "/after.js": tell("after"),
      },
      "0,true",
      false,
    ],
    [
      "a dependency of a graph that does not link",
      ["", 'await import("/entry.js").catch(() => {}); ready()'],
      {
        "/entry.js": 'import "./whole.js"; import "./middle.js"',
        "/whole.js": tell("whole"),
        "/middle.js": `import { absent } from "./dependency.js"; ${tell("middle")}`,
        "/dependency.js": `export const other = 1; ${tell("dependency")}`,
      },
      "0,true",
      false,
    ],
  ] as const) {
    const { samples, problems, refused, asked } = await compare(
      browser,
      () => application("", before, start),
      ["", ""],
      files
    )
    expect(
      samples.map(({ page: state }) => state?.title),
      name
    ).toEqual([title, title])
    for (const paths of asked) {
      expect(
        paths.filter((path) => path.startsWith("/told-")),
        name
      ).toEqual([])
      expect(new Set(paths).size, name).toBe(paths.length)
    }
    expect(problems, name).toEqual([])
    // The one that did not run is told as such, and not as the others of its graph.
    for (const sample of samples) {
      const runs = Object.keys(files).map((path) => runsOf(sample, path))
      expect(runs, name).toEqual(
        Object.keys(files).map((path) => (ran || path === "/throws.js" ? [MODULE] : []))
      )
    }
    if (ran) expect(refused, name).toEqual([])
    else {
      expect(refused, name).toEqual(
        ["real", "test"].map(
          (surface) => `RF2 ${surface} home en light: a script was read and did not run`
        )
      )
    }
  }
})

test("takes a script for one that ran when the engine began it, whatever it has", async ({
  browser,
}) => {
  const entry = 'import "./dependency.js"; window.times = 1'
  const tag = '<script type="module" src="/entry.js"></script>'
  const pause = "await new Promise((resolve) => setTimeout(resolve, 30))"
  for (const [name, before, files, title, ran] of [
    ["a file of zero bytes", tag, { "/dependency.js": "" }, "1,true", true],
    [
      "a classic one of zero bytes",
      '<script src="/zero.js"></script>',
      { "/zero.js": "" },
      "0,true",
      true,
    ],
    ["only words", tag, { "/dependency.js": "// Only words." }, "1,true", true],
    ["only exports", tag, { "/dependency.js": "export const value = 1" }, "1,true", true],
    ["a wait that ends", tag, { "/dependency.js": `${pause}; await 0` }, "1,true", true],
    [
      "an error that it handles",
      tag,
      { "/dependency.js": "try { throw 1 } catch {}" },
      "1,true",
      true,
    ],
    ["a debugger", tag, { "/dependency.js": "debugger; (() => { debugger })()" }, "1,true", true],
    [
      "a wait that never ends",
      tag,
      { "/dependency.js": "await new Promise(() => {})" },
      "0,true",
      false,
    ],
    [
      "an export that is not there",
      tag,
      { "/dependency.js": 'export { a } from "./a.js"' },
      "0,true",
      false,
    ],
  ] as const) {
    const { samples, problems, refused } = await compare(
      browser,
      () =>
        // The module that nobody asks for is only kept ready, and is not one that did not run.
        application(
          "",
          `<link rel="modulepreload" href="/unused.js">${before}`,
          `${LOADED}; ${pause}; ready()`
        ),
      ["", ""],
      { "/entry.js": entry, ...files }
    )
    expect(
      samples.map(({ page: state }) => state?.title),
      name
    ).toEqual([title, title])
    expect(problems, name).toEqual([])
    expect(refused.length > 0, `${name}: ${refused.join()}`).toBe(!ran)
  }
})

test("tells apart the same code from two addresses, and from none", async ({ browser }) => {
  const encoded = encodeURIComponent(COUNTER)
  const addresses = [
    `data:text/javascript,${encoded}`,
    `data:application/javascript,${encoded}`,
    `data:text/javascript;charset=utf-8,${encoded}`,
    `data:text/javascript;base64,${Buffer.from(COUNTER).toString("base64")}`,
  ]
  const [first = "", ...others] = addresses
  const differences = async (documentOf: (data: string) => string, left: string, right: string) => {
    const { samples, problems, refused } = await compare(browser, documentOf, [left, right])
    expect(samples.map(({ page: state }) => state?.title)).toEqual(["1,true", "1,true"])
    expect(refused).toEqual([])
    // The same code, of the same size, in both.
    const [one, other] = samples.map((sample) => addedIn(sample).map(({ sha256 }) => sha256))
    expect(one).toHaveLength(1)
    expect(one).toEqual(other)
    return problems.filter((problem) => /added by the page .* only in the/.test(problem)).length
  }
  for (const type of ["", ' type="module"']) {
    const tag = (address: string) =>
      application("", `<script${type} src="${address}"></script>`, `${LOADED}; ready()`)
    for (const other of others) expect(await differences(tag, first, other), other).toBe(2)
    for (const same of [first, addresses[3] ?? ""]) {
      expect(await differences(tag, same, same), same).toBe(0)
    }
  }
  // A blob has an address made for each page, and code that is only inserted has none.
  const inserted = (data: string) =>
    application(
      data,
      "",
      `const code = ${JSON.stringify(COUNTER)}
      if (data === "blob") await loaded(URL.createObjectURL(new Blob([code])))
      else {
        const script = document.createElement("script")
        script.textContent = code
        document.head.append(script)
      }
      ready()`
    )
  expect(await differences(inserted, "none", "blob")).toBe(2)
  for (const same of ["none", "blob"]) expect(await differences(inserted, same, same)).toBe(0)
})

test("compares the way to a file that moved, and its bytes once", async ({ browser }) => {
  const files = {
    "/a.js": { moved: "/c.js" },
    "/b.js": { moved: "/c.js" },
    "/long.js": { moved: "/a.js" },
    "/c.js": COUNTER,
  }
  for (const type of ["", ' type="module"']) {
    const documentOf = (data: string) =>
      application("", `<script${type} src="/${data}.js"></script>`, `${LOADED}; ready()`)
    for (const [left, right, count] of [
      ["a", "b", 8],
      ["a", "c", 7],
      ["a", "long", 8],
      ["long", "long", 0],
    ] as const) {
      const { samples, problems, refused, asked } = await compare(
        browser,
        documentOf,
        [left, right],
        files
      )
      const label = `${type} ${left} ${right}`
      expect(
        samples.map(({ page: state }) => state?.title),
        label
      ).toEqual(["1,true", "1,true"])
      expect(refused, label).toEqual([])
      // On each side what arrived, what ran, its tag and its way, which the one that did not move has not.
      expect(problems, label).toHaveLength(count)
      // It arrived once, and costs the same by any way.
      expect(
        asked.map((paths) => paths.filter((path) => path === "/c.js").length),
        label
      ).toEqual([1, 1])
      const [one, other] = samples.map(gzipTotal)
      expect(one, label).toBe(other)
    }
  }
})

test("never shows a path or an origin that a page wrote", async ({ browser }) => {
  const other = await serve((_, response) => void response.writeHead(200, JS).end(COUNTER))
  try {
    for (const [name, before, title, missing] of [
      ["a file", `<script src="/${SENTINEL}-DATA.js"></script>`, "1,true", false],
      [
        "a file of another origin",
        `<script src="${other.origin}/${SENTINEL}-DATA.js?${SENTINEL}"></script>`,
        "1,true",
        false,
      ],
      [
        "an import",
        `<script type="module">import "/${SENTINEL}-DATA.js"</script>`,
        "1,true",
        false,
      ],
      ["an absent file", `<script src="/${SENTINEL}-gone-DATA.js"></script>`, "0,true", true],
      [
        "an absent import",
        `<script type="module">import "/frame/${SENTINEL}/DATA.js"</script>`,
        "0,true",
        true,
      ],
    ] as const) {
      const files = { [`/${SENTINEL}-a.js`]: COUNTER, [`/${SENTINEL}-b.js`]: COUNTER }
      const documentOf = (data: string) =>
        application("", before.replace("DATA", data), `${LOADED}; ready()`)
      const same = await compare(browser, documentOf, ["a", "a"], files)
      const apart = await compare(browser, documentOf, ["a", "b"], files)
      for (const { samples } of [same, apart]) {
        expect(
          samples.map(({ page: state }) => state?.title),
          name
        ).toEqual([title, title])
      }
      const absent = same.refused.filter((problem) => problem.endsWith(" did not load or run"))
      expect(absent, name).toHaveLength(missing ? 2 : 0)
      // Another path is still another script, told without saying it.
      if (missing) {
        expect(apart.samples[0]?.missing).not.toEqual(apart.samples[1]?.missing)
        expect(same.samples[0]?.missing).toEqual(same.samples[1]?.missing)
      } else {
        expect(same.problems, name).toEqual([])
        expect(apart.problems.length, name).toBeGreaterThan(0)
      }
      const shown = JSON.stringify([same, apart].map(({ samples, every }) => [samples, every]))
      expect(shown, name).not.toContain("SENTINEL")
      expect(shown, name).not.toContain(new URL(other.origin).host)
    }
  } finally {
    other.close()
  }
})

test("does not take a file that ran in a frame for the one of the page", async ({ browser }) => {
  test.slow()
  const policy = { "content-security-policy": "script-src 'nonce-own' 'strict-dynamic'" }
  const code = "top.times = (top.times ?? 0) + (this === undefined ? 10 : 1)"
  for (const address of ["/mode.js", inAddress(code)]) {
    for (const type of ["", ' type="module"']) {
      const files = {
        "/mode.js": code,
        "/frame": `<!doctype html><script${type} src="${address}"></script>`,
      }
      for (const first of ["frame", "page"]) {
        const documentOf = (data: string) => {
          const own = `<script${type} src="${address}" nonce="${data.includes("page") ? "own" : "no"}"></script>`
          const frame = data.includes("frame") ? '<iframe src="/frame"></iframe>' : ""
          return application(
            "",
            first === "frame" ? frame + own : own + frame,
            `${LOADED}; ready()`
          )
        }
        const measure = (left: string, right = left) =>
          compare(browser, documentOf, [left, right], files, policy)
        const once = type ? 10 : 1
        const label = `${address.slice(0, 5)}${type}, ${first} first`

        // The page asked for it and could not run it, and the frame ran the same one.
        const blocked = await measure("frame")
        expect(
          blocked.samples.map(({ page: state }) => state?.title),
          label
        ).toEqual([`${once},true`, `${once},true`])
        expect(blocked.problems, label).toEqual([])
        expect(
          blocked.refused.filter((problem) => problem.endsWith(" did not load or run")),
          label
        ).toHaveLength(2)

        for (const allowed of ["page", "page frame"]) {
          const { samples, problems, refused, asked } = await measure(allowed)
          const title = `${allowed === "page" ? once : once * 2},true`
          expect(
            samples.map(({ page: state }) => state?.title),
            `${label}, ${allowed}`
          ).toEqual([title, title])
          expect([...problems, ...refused], `${label}, ${allowed}`).toEqual([])
          if (address !== "/mode.js") continue
          // Each body that came through the network counts once, whoever asked for it.
          const digest = createHash("sha256").update(code).digest("hex")
          expect(
            samples.map(({ external }) =>
              external
                .filter(({ sha256 }) => sha256 === digest)
                .reduce((total, { received }) => total + received, 0)
            ),
            `${label}, ${allowed}`
          ).toEqual(asked.map((paths) => paths.filter((path) => path === address).length))
        }
        // The same code ran once in both, and not in the same document.
        expect((await measure("page", "frame")).problems.length, label).toBeGreaterThan(0)
      }
    }
  }
})

test("does not take a file that only a frame could run for one that arrived in the page", async ({
  browser,
}) => {
  const code = "top.times = (top.times ?? 0) + 1"
  const sha256 = createHash("sha256").update(code).digest("base64")
  for (const type of ["", ' type="module"']) {
    const files = {
      "/fresh.js": code,
      "/frame": `<!doctype html><script${type} src="/fresh.js"></script>`,
    }
    // It arrives in the page too, which only runs it with the right digest. A frame that got the same
    // answer would not run it either.
    const documentOf = (data: string) =>
      application(
        "",
        `<script${type} src="/fresh.js" integrity="sha256-${data}"></script><iframe src="/frame"></iframe>`,
        `${LOADED}; ready()`
      )
    for (const [data, title, missing] of [
      [Buffer.alloc(32).toString("base64"), "1,true", 2],
      [sha256, "2,true", 0],
    ] as const) {
      const { samples, refused } = await compare(browser, documentOf, [data, data], files)
      expect(
        samples.map(({ page: state }) => state?.title),
        `${type} ${title}`
      ).toEqual([title, title])
      expect(
        refused.filter((problem) => problem.endsWith(" did not load or run")),
        `${type} ${title}`
      ).toHaveLength(missing)
      if (missing === 0) expect(refused, type).toEqual([])
    }
  }
})

test("tells how the runs of a file are divided among the frames", async ({ browser }) => {
  const code = "top.times = (top.times ?? 0) + 1"
  const frame = (times: number) =>
    `<!doctype html>${'<script src="/file.js"></script>'.repeat(times)}`
  const files = { "/file.js": code, "/frame0": frame(0), "/frame1": frame(1), "/frame2": frame(2) }
  const documentOf = (data: string) =>
    application(
      "",
      [...data].map((times) => `<iframe src="/frame${times}"></iframe>`).join(""),
      `${LOADED}; ready()`
    )
  const { samples, problems } = await compare(browser, documentOf, ["02", "11"], files)
  expect(samples.map(({ page: state }) => state?.title)).toEqual(["2,true", "2,true"])
  expect(problems.filter((problem) => problem.includes("only in"))).not.toEqual([])
  const same = await compare(browser, documentOf, ["11", "11"], files)
  expect([...same.problems, ...same.refused]).toEqual([])
})

test("refuses a file that is valid in only one of the two ways that it is declared", async ({
  browser,
}) => {
  const [classic, module] = [
    '<script src="/file.js"></script>',
    '<script type="module" src="/file.js"></script>',
  ]
  for (const [name, code, title] of [
    ["both", MODE, "11,true"],
    ["only as a classic script", `with ({}) {} ${MODE}`, "1,true"],
    ["only as a module", `export {}; ${MODE}`, "10,true"],
  ] as const) {
    for (const before of [classic + module, module + classic]) {
      const { samples, problems, refused, asked } = await compare(
        browser,
        () => application("", before, `${LOADED}; ready()`),
        ["", ""],
        { "/file.js": code }
      )
      const label = `${name}, ${before.indexOf(classic) === 0 ? "classic" : "module"} first`
      expect(
        samples.map(({ page: state }) => state?.title),
        label
      ).toEqual([title, title])
      expect(problems, label).toEqual([])
      // Asked for in two ways at the same time, it costs what the server sent.
      expect(
        samples.map(({ external }) =>
          external.filter(is("/file.js")).reduce((total, { received }) => total + received, 0)
        ),
        label
      ).toEqual(asked.map((paths) => paths.filter((path) => path === "/file.js").length))
      expect(
        samples.map(({ missing }) => missing.length),
        label
      ).toEqual(name === "both" ? [0, 0] : [1, 1])
      expect(
        refused.filter((problem) => problem.endsWith(" did not load or run")),
        label
      ).toHaveLength(name === "both" ? 0 : 2)
      if (name === "both") expect(refused, label).toEqual([])
    }
  }
})

const NOT_READY = ["real", "test"].map(
  (surface) => `RF2 ${surface} home en light: the page was not ready before its limit`
)

test("refuses a page that is still waiting for something at its limit", async ({ browser }) => {
  test.slow()
  // The island is there and started, and what it still waits for would ask for a script.
  const waits = 'fetch("/data").then(() => import("/more.js")); ready()'
  const never = { after: Number.POSITIVE_INFINITY, text: "" }
  for (const [name, before, start] of [
    ["an answer that never comes", "", waits],
    // The network had been idle for long, which does not say that it still is.
    ["one that is asked for later", "", `setTimeout(() => { ${waits} }, 900)`],
    ["an answer without an end", "", 'new EventSource("/data"); ready()'],
    ["the load of the page", '<img src="/data">', "ready()"],
  ] as const) {
    const { samples, problems, refused } = await compare(
      browser,
      () => application("", before, start),
      ["", ""],
      { "/data": never }
    )
    // The same in both images, so only this refuses it.
    expect(problems, name).toEqual([])
    expect(refused, name).toEqual(NOT_READY)
    // What there was is still told.
    for (const sample of samples) {
      expect(sample.page?.islands, name).toEqual([{ name: "Late", hydrated: true }])
      expect(sample.external.some(is("/late.js")), name).toBe(true)
      expect(sample.external.some(is("/more.js")), name).toBe(false)
      expect(sample.missing, name).toEqual([])
    }
  }
})

test("waits for the script that an answer asks for while the page starts", async ({ browser }) => {
  test.slow()
  const late = { after: 800, text: "{}" }
  const more = 'fetch("/data").then((answer) => answer.json()).then(() => import("/more.js"))'
  for (const [name, start, asks] of [
    ["at once", `${more}; ready()`, true],
    ["once the network had been idle", `setTimeout(() => { ${more}; ready() }, 900)`, true],
    ["after the island started", `ready(); setTimeout(() => { ${more} }, 300)`, true],
    ["for nothing", 'fetch("/data"); ready()', false],
    ["and fails", 'fetch("http://127.0.0.1:1/").catch(() => {}); ready()', false],
  ] as const) {
    const { samples, problems, refused } = await compare(
      browser,
      () => application("", "", start),
      ["", ""],
      { "/data": late }
    )
    expect(
      samples.map(({ external }) => external.some(is("/more.js"))),
      name
    ).toEqual([asks, asks])
    expect([...problems, ...refused], name).toEqual([])
  }
  // A script that only one of the images asks for, and only after the answer: it arrived and it ran.
  const { problems } = await compare(
    browser,
    (data) =>
      application(data, "", 'fetch("/data").then(() => { if (data) import("/more.js") }); ready()'),
    ["", "more"],
    { "/data": late }
  )
  expect(
    problems.filter((problem) => problem.includes(String(own("/more.js").sha256)))
  ).toHaveLength(2)
})

/** What the page says of the address that each of its modules really has. */
const TOLD = `window.told = [...(window.told ?? []), new URL(import.meta.url).hash]
  window.times = window.told.toSorted().join("")`
const moduleTag = (address: string, allowed = true) =>
  `<script type="module" src="${address}" nonce="${allowed ? "own" : "no"}"></script>`
const OWN_ONLY = { "content-security-policy": "script-src 'nonce-own' 'strict-dynamic'" }
const fragmentsIn = (data: string) => data.split(" ").filter((address) => address !== "")

test("tells apart the modules that only the fragment of their address tells apart", async ({
  browser,
}) => {
  test.slow()
  const files = {
    "/mod.js": TOLD,
    "/fresh-mod.js": TOLD,
    "/moved.js": { moved: "/mod.js" },
    "/named.js": { moved: "/mod.js#place" },
  }
  const tags = (data: string) =>
    application(
      "",
      fragmentsIn(data)
        .map((address) => moduleTag(address))
        .join(""),
      `${LOADED}; ready()`
    )
  const imports = (data: string) =>
    application(data, "", `for (const address of data.split(" ")) await import(address); ready()`)
  for (const [name, documentOf, left, right, titles] of [
    ["tags", tags, "/mod.js#one", "/mod.js#two", ["#one", "#two"]],
    ["tags", tags, "/mod.js", "/mod.js#two", ["", "#two"]],
    ["imports", imports, "/mod.js#one", "/mod.js#two", ["#one", "#two"]],
    ["another way", tags, "/moved.js#one", "/moved.js#two", ["#one", "#two"]],
    // Where it was sent to says its own, and the way is still another one.
    ["another way with a name", tags, "/named.js#one", "/named.js#two", ["#place", "#place"]],
    [
      "both, each with its own body",
      imports,
      "/fresh-mod.js#one /fresh-mod.js#two",
      "/fresh-mod.js#two",
      ["#one#two", "#two"],
    ],
  ] as const) {
    const label = `${name}: ${left} and ${right}`
    const { samples, problems, refused, asked } = await compare(
      browser,
      documentOf,
      [left, right],
      files
    )
    // The page itself says that they are not the same.
    expect(
      samples.map(({ page: state }) => state?.title),
      label
    ).toEqual(titles.map((title) => `${title || (left === "/mod.js" ? "" : 0)},true`))
    expect(refused, label).toEqual([])
    expect(problems.length, label).toBeGreaterThan(0)
    // The network has no fragment, and each body is paid for once.
    for (const [index, { external }] of samples.entries()) {
      const bodies = external.filter(({ bytes }) => bytes === Buffer.byteLength(TOLD))
      expect(
        bodies.reduce((total, { received }) => total + received, 0),
        label
      ).toBe(asked[index]?.filter((path) => path.endsWith("mod.js")).length)
    }
    for (const same of [left, right]) {
      const both = await compare(browser, documentOf, [same, same], files)
      expect([...both.problems, ...both.refused], `${label}, ${same}`).toEqual([])
    }
  }
})

test("refuses the modules whose fragment the browser does not tell for certain", async ({
  browser,
}) => {
  test.slow()
  const files = { "/mod.js": TOLD, "/frame": `<!doctype html>${moduleTag("/mod.js#two")}` }
  const start = `${LOADED}; ready()`
  for (const [name, before, code, title, missing] of [
    // One body for both, and the browser gives both the first address.
    ["two tags", moduleTag("/mod.js#one") + moduleTag("/mod.js#two"), start, "#one#one", true],
    [
      "two imports",
      "",
      'await import("/mod.js#one"); await import("/mod.js#two"); ready()',
      "#one#one",
      false,
    ],
    ["one without it", moduleTag("/mod.js") + moduleTag("/mod.js#two"), start, "", true],
    // The one that ran is not the one that could not.
    [
      "only the first",
      moduleTag("/mod.js#one") + moduleTag("/mod.js#two", false),
      start,
      "#one",
      true,
    ],
    [
      "only the second",
      moduleTag("/mod.js#one", false) + moduleTag("/mod.js#two"),
      start,
      "#two",
      true,
    ],
    // Without a file, no request tells that one of them was refused.
    [
      "only the first, in its own address",
      moduleTag(`${inAddress(TOLD)}#one`) + moduleTag(`${inAddress(TOLD)}#two`, false),
      start,
      "#one",
      true,
    ],
    // The frame asked for its own, and the browser gives it what the page already had, address and all.
    [
      "a frame with another one",
      moduleTag("/mod.js#one"),
      `${LOADED}
      const frame = document.createElement("iframe")
      frame.src = "/frame"
      await new Promise((resolve) => { frame.onload = resolve; document.body.append(frame) })
      ready()`,
      "#one",
      false,
    ],
  ] as const) {
    const { samples, problems, refused } = await compare(
      browser,
      () => application("", before, code),
      ["", ""],
      files,
      OWN_ONLY
    )
    expect(
      samples.map(({ page: state }) => state?.title),
      name
    ).toEqual([`${title},true`, `${title},true`])
    expect(problems, name).toEqual([])
    for (const surface of ["real", "test"]) {
      const own = refused.filter((problem) => problem.startsWith(`RF2 ${surface} `))
      expect(own.length, name).toBeGreaterThan(0)
      expect(
        own.some((problem) => problem.endsWith(" did not load or run")),
        name
      ).toBe(missing)
    }
  }
})

test("tells apart the classic scripts that only the fragment tells apart", async ({ browser }) => {
  test.slow()
  const code =
    'window.told = [...(window.told ?? []), document.currentScript.src.split("#")[1] ?? "-"]; window.times = window.told.join("")'
  const files = { "/file.js": code, "/fresh.js": code, "/moved.js": { moved: "/file.js" } }
  const tags = (data: string) =>
    application(
      "",
      fragmentsIn(data)
        .map((address) => `<script src="${address}"></script>`)
        .join(""),
      `${LOADED}; ready()`
    )
  const inserted = (data: string) =>
    application(data, "", `for (const address of data.split(" ")) await loaded(address); ready()`)
  for (const [name, documentOf, left, right, titles] of [
    ["a tag", tags, "/file.js#one", "/file.js#two", ["one", "two"]],
    ["two tags", tags, "/file.js /file.js#two", "/file.js#two /file.js", ["-two", "two-"]],
    [
      "two tags",
      tags,
      "/file.js#one /file.js#two",
      "/file.js#one /file.js#one",
      ["onetwo", "oneone"],
    ],
    ["another way", tags, "/moved.js#one", "/moved.js#two", ["one", "two"]],
    ["one that is added", inserted, "/file.js#one", "/file.js#two", ["one", "two"]],
    [
      "two that are added, each with its own body",
      inserted,
      "/fresh.js#one /fresh.js#two",
      "/fresh.js#one /fresh.js#one",
      ["onetwo", "oneone"],
    ],
  ] as const) {
    const label = `${name}: ${left} and ${right}`
    const { samples, problems, refused } = await compare(browser, documentOf, [left, right], files)
    expect(
      samples.map(({ page: state }) => state?.title),
      label
    ).toEqual(titles.map((title) => `${title},true`))
    expect(refused, label).toEqual([])
    expect(problems.length, label).toBeGreaterThan(0)
    for (const same of [left, right]) {
      const both = await compare(browser, documentOf, [same, same], files)
      expect([...both.problems, ...both.refused], `${label}, ${same}`).toEqual([])
    }
  }
  // The second one uses what the page already has, and nothing says which address it had.
  const { samples, problems, refused } = await compare(
    browser,
    inserted,
    ["/file.js#one /file.js#two", "/file.js#one /file.js#one"],
    files
  )
  expect(samples.map(({ page: state }) => state?.title)).toEqual(["onetwo,true", "oneone,true"])
  expect(problems.filter((problem) => problem.includes("only in"))).toEqual([])
  expect(refused).toHaveLength(2)
})

test("tells which scripts ran together in each of two frames with one address", async ({
  browser,
}) => {
  test.slow()
  // The same frames in the same page: only what each one is told makes the difference.
  const files = {
    "/a.js": "top.ran = [...(top.ran ?? []), 'a']",
    "/b.js": "top.ran = [...(top.ran ?? []), 'b']",
    "/frame": `<!doctype html><script>
      window.run = async (names) => {
        for (const name of names) {
          const script = document.createElement("script")
          if (name.length > 1) script.textContent = "top.ran = [...(top.ran ?? []), '" + name + "']"
          else await new Promise((resolve) => { script.src = "/" + name + ".js"; script.onload = resolve; document.head.append(script) })
          if (name.length > 1) document.head.append(script)
        }
      }
    </script>`,
  }
  const documentOf = (data: string) =>
    application(
      data,
      '<iframe src="/frame"></iframe><iframe src="/frame"></iframe>',
      `${LOADED}
      for (const [index, names] of data.split("|").entries()) await frames[index].run(names.split(" ").filter(Boolean))
      window.times = window.ran.toSorted().join("")
      ready()`
    )
  for (const [left, right] of [
    ["a b|", "a|b"],
    ["one two|", "one|two"],
    ["a one|b two", "a two|b one"],
  ] as const) {
    const label = `${left} and ${right}`
    const { samples, problems, refused } = await compare(browser, documentOf, [left, right], files)
    const [title] = samples.map(({ page: state }) => state?.title)
    // The same scripts, as many times, of the same sizes.
    expect(
      samples.map(({ page: state }) => state?.title),
      label
    ).toEqual([title, title])
    expect(samples.map(gzipTotal)[0], label).toBe(samples.map(gzipTotal)[1])
    expect(refused, label).toEqual([])
    expect(problems.filter((problem) => problem.includes("only in")).length, label).toBeGreaterThan(
      0
    )
  }
  // Which of the two frames it was, or in which order, is not a difference.
  for (const [left, right] of [
    ["a b|", "|b a"],
    ["a one|b two", "two b|one a"],
  ] as const) {
    const { problems, refused } = await compare(browser, documentOf, [left, right], files)
    // The data block says it in another order, and is no script.
    expect([...problems, ...refused], `${left} and ${right}`).toEqual([])
  }
})

/** What a classic script says that it is and which address it had. */
const named = (name: string) =>
  `window.told = [...(window.told ?? []), "${name}" + (document.currentScript.src.split("#")[1] ?? "-")]
  window.times = window.told.toSorted().join("")`
const classicTag = (address: string, more = "") =>
  `<script src="${address}" ${more.includes("nonce") ? "" : 'nonce="own"'} ${more}></script>`
/** Adds classic scripts one after the other, as the page itself may do. */
const adding = (...addresses: string[]) =>
  `for (const address of ${JSON.stringify(addresses)}) await loaded(address)`
const integrityOf = (text: string) => `sha256-${createHash("sha256").update(text).digest("base64")}`

test("tells which body each address of a classic script had", async ({ browser }) => {
  test.slow()
  const [a, b] = [named("a"), named("b")]
  // Only the data say the order, and the script of the page is the same.
  const inserted = (data: string) =>
    application(data, "", `for (const address of data.split(" ")) await loaded(address); ready()`)
  const tags = (data: string) =>
    application(
      "",
      fragmentsIn(data)
        .map((address) => classicTag(address))
        .join(""),
      `${LOADED}; ready()`
    )
  const [first, second] = ["/fresh.js#one /fresh.js#two", "/fresh.js#two /fresh.js#one"]
  const inTurn = {
    "/fresh.js": {
      turns: [
        [a, b],
        [a, b],
      ],
    },
  } as const
  const crossed = {
    "/fresh.js": {
      turns: [
        [a, b],
        [b, a],
      ],
    },
  } as const
  for (const [name, documentOf, left, right, files, titles] of [
    // The same addresses and the same bodies, in other pairs.
    ["added in another order", inserted, first, second, inTurn, ["aonebtwo", "atwobone"]],
    ["added, answered in another order", inserted, first, first, crossed, ["aonebtwo", "atwobone"]],
    ["tags, answered in another order", tags, first, first, crossed, ["aonebtwo", "atwobone"]],
  ] as const) {
    const { samples, problems, refused } = await compare(browser, documentOf, [left, right], files)
    expect(
      samples.map(({ page: state }) => state?.title),
      name
    ).toEqual(titles.map((title) => `${title},true`))
    expect(refused, name).toEqual([])
    expect(problems.length, name).toBeGreaterThan(0)
    for (const { external } of samples) {
      expect(external.filter(is("/fresh.js")).map(({ received }) => received)).toEqual([1, 1])
    }
  }
  for (const documentOf of [inserted, tags]) {
    for (const same of [first, second]) {
      const { problems, refused } = await compare(browser, documentOf, [same, same], inTurn)
      expect([...problems, ...refused], same).toEqual([])
    }
  }
})

test("does not take the run of one address for the tag of another", async ({ browser }) => {
  test.slow()
  const code = named("a")
  const [good, bad] = [integrityOf(code), integrityOf("another")]
  const files = { "/file.js": code, "/fresh.js": code }
  const policy = { "content-security-policy": "script-src 'nonce-own' 'strict-dynamic'" }
  const data = inAddress(code)
  for (const [name, before, added, title, headers, ran] of [
    [
      "a policy, in its own address",
      classicTag(`${data}#tag`, 'nonce="no"'),
      [`${data}#in`],
      "ain",
      policy,
      false,
    ],
    ["a policy", classicTag("/file.js#tag", 'nonce="no"'), ["/file.js#in"], "ain", policy, false],
    [
      "a policy, with a body that the page has",
      classicTag("/file.js") + classicTag("/file.js#tag", 'nonce="no"'),
      ["/file.js#in"],
      "a-ain",
      policy,
      false,
    ],
    [
      "its integrity",
      classicTag("/file.js#tag", `integrity="${bad}"`),
      ["/file.js#in"],
      "ain",
      {},
      false,
    ],
    [
      "its integrity, each with a body",
      classicTag("/fresh.js#tag", `integrity="${bad}"`),
      ["/fresh.js#in"],
      "ain",
      {},
      false,
    ],
    [
      "its integrity, with a body that the page has",
      classicTag("/file.js") + classicTag("/file.js#tag", `integrity="${bad}"`),
      ["/file.js#in"],
      "a-ain",
      {},
      false,
    ],
    [
      "its integrity, in its own address",
      classicTag(`${data}#tag`, `integrity="${bad}"`),
      [`${data}#in`],
      "ain",
      {},
      false,
    ],
    [
      "an event that never comes",
      classicTag("/file.js#tag", 'for="window" event="onunload"'),
      ["/file.js#in"],
      "ain",
      {},
      false,
    ],
    // Not even the run of the same address, when the browser says that the tag did not run.
    ...(
      [
        ["a policy", 'nonce="no"', policy],
        ["its integrity", `integrity="${bad}"`, {}],
        ["an event that never comes", 'for="window" event="onunload"', {}],
      ] as const
    ).flatMap(([why, attributes, headers]) =>
      // The browser may ask ahead for one that never runs, or not, and only a kept file hides it.
      ["/file.js#tag", `${data}#tag`, ...(attributes.startsWith("for") ? [] : ["/fresh.js"])].map(
        (address) =>
          [
            `${why}, and the same address added: ${address.slice(0, 5)}`,
            classicTag(address, attributes),
            [address],
            address === "/fresh.js" ? "a-" : "atag",
            headers,
            false,
          ] as const
      )
    ),
    // The same ones when nothing stops them.
    ["a policy that allows it", classicTag(`${data}#tag`), [], "atag", policy, true],
    [
      "a policy that allows both",
      classicTag(`${data}#tag`),
      [`${data}#in`],
      "ainatag",
      policy,
      true,
    ],
    [
      "the right integrity",
      classicTag("/file.js#tag", `integrity="${good}"`),
      [],
      "atag",
      {},
      true,
    ],
    [
      "the right integrity, twice",
      classicTag("/file.js") + classicTag("/file.js#tag", `integrity="${good}"`),
      [],
      "a-atag",
      {},
      true,
    ],
    [
      "the event of the page",
      classicTag("/file.js#tag", 'for="window" event="onload"'),
      [],
      "atag",
      {},
      true,
    ],
  ] as const) {
    const { samples, problems, refused } = await compare(
      browser,
      () => application("", before, `${LOADED}; ${adding(...added)}; ready()`),
      ["", ""],
      files,
      headers
    )
    expect(
      samples.map(({ page: state }) => state?.title),
      name
    ).toEqual([`${title},true`, `${title},true`])
    expect(problems, name).toEqual([])
    for (const surface of ["real", "test"]) {
      const own = refused.filter((problem) => problem.startsWith(`RF2 ${surface} `))
      if (ran) expect(own, name).toEqual([])
      else expect(own.length, name).toBeGreaterThan(0)
    }
  }
})

test("keeps the whole way of a script that no tag tells", async ({ browser }) => {
  test.slow()
  const step = (part: string) =>
    ({ turns: [[{ moved: "/step.js#one" }], [{ moved: `/step.js#${part}` }]] }) as const
  const files = {
    "/mod.js": TOLD,
    "/named.js": { moved: "/mod.js#place" },
    "/step.js": { moved: "/mod.js#place" },
    "/frame-way":
      '<!doctype html><script type="module">await import(top.address); top.framed = true</script>',
  }
  const imports = (data: string) => application(data, "", "await import(data); ready()")
  const classic = (data: string) => application(data, "", "await loaded(data); ready()")
  const inFrame = (data: string) =>
    application(
      data,
      "",
      `window.address = data
      const frame = document.createElement("iframe")
      frame.src = "/frame-way"
      document.body.append(frame)
      while (!window.framed) await new Promise(requestAnimationFrame)
      ready()`
    )
  for (const [name, documentOf, left, right, more] of [
    ["the first address, of an import", imports, "/named.js#one", "/named.js#two", {}],
    [
      "the first address, of a classic script",
      classic,
      "/named.js#one",
      "/named.js#two",
      { "/mod.js": COUNTER },
    ],
    [
      "the first address, in a frame",
      inFrame,
      "/named.js#one",
      "/named.js#two",
      { "/mod.js": "export {}" },
    ],
    ["one in the middle", imports, "/start.js", "/start.js", { "/start.js": step("two") }],
  ] as const) {
    const { samples, problems, refused, asked } = await compare(
      browser,
      documentOf,
      [left, right],
      { ...files, ...more }
    )
    const titles = samples.map(({ page: state }) => state?.title)
    // The page itself cannot tell them apart.
    expect(titles[0], name).toBe(titles[1])
    expect(refused, name).toEqual([])
    expect(problems.length, name).toBeGreaterThan(0)
    expect(JSON.stringify([samples, problems]), name).not.toMatch(/named|step|start|mod\.js/)
    // The way costs nothing: only the body does, once.
    expect(samples.map(gzipTotal)[0], name).toBe(samples.map(gzipTotal)[1])
    for (const paths of asked) {
      expect(paths.filter((path) => path === "/mod.js").length, name).toBe(1)
    }
    const same = { ...files, ...more, ...("/start.js" in more ? { "/start.js": step("one") } : {}) }
    const both = await compare(browser, documentOf, [left, left], same)
    expect([...both.problems, ...both.refused], name).toEqual([])
  }
})

test("does not guess which of two ways led to the only run", async ({ browser }) => {
  test.slow()
  // Both ways end in the same module, and only one of them runs it. The page cannot tell which.
  const documentOf = (data: string) =>
    application(
      data,
      "",
      `const [ready_, run] = data.split(" ")
      if (ready_ !== "none") {
        const link = document.createElement("link")
        Object.assign(link, { rel: "modulepreload", href: ready_ })
        const ended = new Promise((resolve) => (link.onload = link.onerror = resolve))
        document.head.append(link)
        await ended
      }
      await import(run)
      ready()`
    )
  const files = {
    "/mod.js": TOLD,
    "/named.js": { moved: "/mod.js#place" },
    "/fresh-named.js": { moved: "/mod.js#place" },
  }
  for (const [left, right] of [
    ["/named.js#one /named.js#two", "/named.js#two /named.js#one"],
    ["/named.js#one /named.js#two", "/named.js#one /named.js#two"],
  ] as const) {
    const { samples, refused, every } = await compare(browser, documentOf, [left, right], files)
    expect(
      samples.map(({ documents: [page] }) => page?.asked.filter(({ way }) => way.length > 1).length)
    ).toEqual([2, 2])
    for (const surface of ["real", "test"]) {
      const own = refused.filter((problem) => problem.startsWith(`RF2 ${surface} `))
      expect(own.length, `${surface} ${right}`).toBeGreaterThan(0)
    }
    expect(JSON.stringify([samples, every])).not.toMatch(/named|mod\.js/)
  }
  // The same way again, and a single one, leave nothing to guess.
  for (const same of ["/named.js#one /named.js#one", "none /named.js#one"]) {
    const { problems, refused } = await compare(browser, documentOf, [same, same], files)
    expect([...problems, ...refused], same).toEqual([])
  }
})

test("does not guess which of two files with the same code ran", async ({ browser }) => {
  const digest = (text: string) => createHash("sha256").update(text).digest("hex")
  // One is only made ready and the other one runs, and no tag has any of them.
  const documentOf = (data: string) =>
    application(
      data,
      "",
      `const [ready_, run] = data.split(" ")
      const link = document.createElement("link")
      Object.assign(link, { rel: "modulepreload", href: ready_ })
      const ended = new Promise((resolve) => (link.onload = link.onerror = resolve))
      document.head.append(link)
      await ended
      await import(run)
      ready()`
    )
  const measure = (first: Answer, second: Answer) => {
    const turns = [first, second]
    return compare(browser, documentOf, ["/a.js /b.js", "/a.js /b.js"], {
      "/a.js": { moved: "/fresh-end.js" },
      "/b.js": { moved: "/fresh-end.js" },
      "/fresh-end.js": { turns: [turns, turns] },
    })
  }
  const endsOf = ({ external }: Rf2Scripts) => external.filter(is("/fresh-end.js"))
  const marked = `\uFEFF${TOLD}`
  const accent = `${TOLD} /*é*/`
  const [utf, latin] = ["utf-8", "windows-1252"].map((charset) => (text: string) => ({
    ...{ charset, text },
  }))
  if (!utf || !latin) throw new Error("no charset")
  for (const [first, second, code] of [
    [TOLD, marked, TOLD],
    [marked, TOLD, TOLD],
    // A module is read in UTF-8, whatever its answer says, so none of these tells them apart.
    [utf(accent), latin(accent), accent],
    [latin(accent), utf(accent), accent],
    [latin(accent), latin(accent), accent],
    [utf(accent), utf(accent), accent],
    [utf(accent), latin(`\uFEFF${accent}`), accent],
    [utf(TOLD), latin(TOLD), TOLD],
  ] as const) {
    const { samples, judge } = await measure(first, second)
    const name = JSON.stringify([first, second])
    const bytes = [first, second].map((one) => (typeof one === "string" ? one : one.text))
    for (const sample of samples) {
      // Neither of them has the run, and nothing else has to say that something is wrong.
      expect(sample.unmeasured, name).toContain("untraced")
      const [page] = sample.documents
      expect(
        page?.files.filter(({ file }) => is("/fresh-end.js")(file)),
        name
      ).toEqual([])
      const ends = endsOf(sample)
      expect(ends.map(({ sha256 }) => sha256).toSorted(), name).toEqual(
        bytes.map(digest).toSorted()
      )
      expect(ends.map((end) => end.bytes).toSorted(), name).toEqual(
        bytes.map((one) => Buffer.byteLength(one)).toSorted()
      )
      // The mark is not code, and the browser would run the same.
      expect(
        ends.map(({ moduleTextSha256 }) => moduleTextSha256),
        name
      ).toEqual([digest(code), digest(code)])
    }
    // If a collector had chosen any of them, in both images and without a word, the judge still asks.
    for (const from of ["/a.js", "/b.js"]) {
      const chosen = samples.map((sample): Rf2Capture => {
        const end = endsOf(sample).find((one) => one.from.some((address) => is(from)({ address })))
        const [page, ...frames] = sample.documents
        if (!end || !page) throw new Error("no file")
        const { address, sha256, textSha256, moduleTextSha256 } = end
        const file = { address, from: end.from, sha256, textSha256 }
        const run = { address, file, textSha256: moduleTextSha256, classic: 0, module: 1 }
        const documents = [{ ...page, files: [...page.files, run] }, ...frames]
        return { ...sample, documents, unmeasured: [] }
      })
      const problems = judge(chosen).filter((problem) => /not known|only in/.test(problem))
      expect(problems, `${name} ${from}`).toHaveLength(2)
      for (const problem of problems) expect(problem).toContain("the way of a run")
    }
  }
  // With another code there is nothing to guess, also when each answer says another charset. The code is
  // the one that the browser says it ran, and it is of the second answer.
  for (const [first, second] of [
    [`${TOLD} /*other*/`, TOLD],
    [utf(accent), latin(`${TOLD} /*ê*/`)],
    [latin(accent), utf(`${TOLD} /*ê*/`)],
  ] as const) {
    const other = await measure(first, second)
    expect([...other.problems, ...other.refused]).toEqual([])
    const text = typeof second === "string" ? second : second.text
    for (const sample of other.samples) {
      expect(endsOf(sample)).toHaveLength(2)
      const ran = sample.documents.flatMap(({ files }) =>
        files.filter(({ file }) => is("/fresh-end.js")(file))
      )
      expect(ran.map(({ textSha256, file }) => [textSha256, file.sha256, file.from])).toEqual([
        [digest(text), digest(text), [own("/b.js")]],
      ])
    }
  }
})

test("tells what the browser read of each answer, and not only its bytes", async ({ browser }) => {
  const digest = (text: string) => createHash("sha256").update(text).digest("hex")
  const measure = async (
    start: string,
    answer: (hit: number, etag: string | undefined) => [number, Record<string, string>, string],
    before = ""
  ) => {
    let hits = 0
    const { promise: released, resolve: release } = Promise.withResolvers<undefined>()
    const { origin, close } = await serve((request, response) => {
      if (request.url === "/") response.writeHead(200, HTML).end(application("", before, start))
      else if (request.url === "/held") void released.then(() => response.writeHead(204).end())
      else if (request.url === "/release") {
        release(undefined)
        response.writeHead(204).end()
      } else if (request.url !== "/file.js") response.writeHead(200, JS).end("export {}")
      else {
        hits += 1
        const [status, headers, body] = answer(hits, request.headers["if-none-match"])
        response.writeHead(status, { ...JS, ...headers }).end(status === 304 ? undefined : body)
      }
    })
    try {
      const sample = await collectRf2(browser, "codes", `${origin}/`, "light", ["Late"], 5_000)
      return { hits, sample, files: sample.external.filter(is("/file.js")) }
    } finally {
      close()
    }
  }
  // One letter in UTF-8, and two in the other encoding.
  const code = 'window.times = (window.times ?? 0) + "é".length'
  const twice = await measure(
    'await loaded("/file.js"); await loaded("/file.js"); ready()',
    (hit) => [
      200,
      {
        "content-type": `text/javascript; charset=${hit === 1 ? "utf-8" : "windows-1252"}`,
        "cache-control": "no-store",
      },
      code,
    ]
  )
  expect([twice.hits, twice.sample.page?.title]).toEqual([2, "3,true"])
  expect(twice.sample.unmeasured).toEqual([])
  expect(twice.files.map(({ sha256, received }) => [sha256, received])).toEqual([
    [digest(code), 1],
    [digest(code), 1],
  ])
  const read = [digest(code), digest(code.replace("é", "Ã©"))].toSorted()
  expect(twice.files.map(({ textSha256 }) => textSha256).toSorted()).toEqual(read)
  const ran = twice.sample.documents.flatMap(({ files }) =>
    files.filter(({ file }) => is("/file.js")(file))
  )
  expect(ran.map(({ textSha256, classic }) => [textSha256, classic]).toSorted()).toEqual(
    read.map((text) => [text, 1])
  )
  expect(ran.every(({ file, textSha256 }) => file.textSha256 === textSha256)).toBe(true)

  // The same file in both modes, once with another charset and once with a mark above it. Each run has its
  // own code, and the module is always read in UTF-8.
  const latin = { "content-type": "text/javascript; charset=windows-1252" }
  for (const [body, title, classicCode, control] of [
    [code, "3,true", code.replace("é", "Ã©"), "no-store"],
    [`\uFEFF${code}`, "2,true", code, "no-store"],
    // The module has what the browser kept of the classic one, and reads it in its own way.
    [code, "3,true", code.replace("é", "Ã©"), "max-age=600"],
  ] as const) {
    const modes = await measure(
      'await loaded("/file.js"); await import("/file.js"); ready()',
      () => [200, { ...latin, "cache-control": control }, body]
    )
    const received = modes.files.map((one) => one.received)
    expect(received, control).toEqual([modes.hits])
    expect([modes.sample.page?.title, modes.sample.unmeasured], title).toEqual([title, []])
    expect(modes.files, title).toHaveLength(1)
    const [file] = modes.files
    expect([file?.sha256, file?.textSha256, file?.moduleTextSha256], title).toEqual(
      [body, classicCode, code].map(digest)
    )
    const runs = modes.sample.documents.flatMap(({ files }) =>
      files.filter(({ file: own }) => is("/file.js")(own))
    )
    const codeOf = (mode: keyof Modes) =>
      runs.filter((run) => run[mode] === 1).map(({ textSha256 }) => textSha256)
    expect([codeOf("classic"), codeOf("module")], title).toEqual([
      [digest(classicCode)],
      [digest(code)],
    ])
  }

  // What a module imports is in its own code too, and not in what its answer says.
  const importing = await compare(
    browser,
    () => application("", '<script type="module" src="/entry.js"></script>', "ready()"),
    ["", ""],
    { "/entry.js": { charset: "windows-1252", text: 'import "/caf\u00e9.js"' } }
  )
  expect([...importing.problems, ...importing.refused]).toEqual([])
  expect(importing.asked.every((paths) => paths.includes("/caf%C3%A9.js"))).toBe(true)

  // The third answer has no body, and two had come by then. The image keeps the page loading until the
  // script starts, so that it always starts before the end of the load.
  const doubt = await measure(
    `void fetch("/release"); ${ASKS_AGAIN}
    for (const _ of [1, 2, 3]) await loaded("/file.js")
    ready()`,
    (hit, etag) => [
      etag === '"2"' ? 304 : 200,
      { etag: `"${Math.min(hit, 2)}"`, "cache-control": "no-cache" },
      `${COUNTER} /*${hit}*/`,
    ],
    '<img src="/held" alt="">'
  )
  expect([doubt.hits, doubt.sample.page?.title]).toEqual([3, "3,true"])
  expect(doubt.files).toHaveLength(2)
  expect(doubt.sample.unmeasured).toEqual(["untraced"])
})

test("knows the way of each document, and not only the one that it says", async ({ browser }) => {
  test.slow()
  const files = {
    "/mod.js": "globalThis.ran = true",
    "/a.js": { moved: "/mod.js" },
    "/b.js": { moved: "/mod.js" },
    "/c.js": { moved: "/b.js" },
    ...Object.fromEntries(
      ["a", "b", "c", "mod"].map((name) => [
        `/frame-${name}`,
        `<!doctype html><script type="module" src="/${name}.js"></script>`,
      ])
    ),
  }
  /** The data say what the page imports, after `>` what it only makes ready, and the frames that it has. */
  const documentOf = (data: string) =>
    application(
      data,
      "",
      `for (const part of data.split(" ")) {
        if (part.startsWith("/frame")) {
          const frame = document.createElement("iframe")
          frame.src = part
          document.body.append(frame)
          while (!frame.contentWindow?.ran) await new Promise(requestAnimationFrame)
        } else if (part.startsWith(">")) {
          const link = document.createElement("link")
          Object.assign(link, { rel: "modulepreload", href: part.slice(1) })
          const ended = new Promise((resolve) => (link.onload = link.onerror = resolve))
          document.head.append(link)
          await ended
        } else await import(part)
      }
      ready()`
    )
  // The same file at the end of other ways, each of them the only one of its document.
  for (const same of [
    "/frame-a /frame-b",
    "/mod.js /frame-a",
    "/a.js /frame-mod",
    "/a.js /frame-c",
  ]) {
    const { samples, problems, refused } = await compare(browser, documentOf, [same, same], files)
    expect([...problems, ...refused], same).toEqual([])
    const counts = samples.map(({ external }) =>
      external.filter(is("/mod.js")).map(({ from }) => from.length)
    )
    expect(counts[0], same).toHaveLength(2)
    expect(counts[1], same).toEqual(counts[0])
  }
  // Another way is a difference, although all of them end in the same code.
  const other = await compare(
    browser,
    documentOf,
    ["/frame-a /frame-b", "/frame-a /frame-c"],
    files
  )
  expect(other.refused).toEqual([])
  expect(other.problems.length).toBeGreaterThan(0)
  // In one document, nobody can say which of them the run is of, whatever their order.
  for (const [left, right] of [
    [">/a.js /b.js", ">/b.js /a.js"],
    [">/a.js /mod.js", ">/mod.js /a.js"],
    [">/b.js /c.js", ">/c.js /b.js"],
  ] as const) {
    const { refused, samples, every } = await compare(browser, documentOf, [left, right], files)
    for (const surface of ["real", "test"]) {
      const own = refused.filter((problem) => problem.startsWith(`RF2 ${surface} `))
      expect(own.length, `${surface} ${left}`).toBeGreaterThan(0)
    }
    expect(JSON.stringify([samples, every])).not.toMatch(/frame-|mod\.js/)
  }
})

// The texts of these pages are invented, so a failure may write them.
test("tells a heading only when the browser shows all that it was built with", async ({
  browser,
}) => {
  // A page of its own, which has no address: nothing here opens the image.
  const page = await browser.newPage()
  const headings = async (inside: string, style = "") => {
    await page.setContent(
      `<!doctype html><html lang="en"><head><title>x</title><style>${style}</style></head><body><main><h1>${inside}</h1></main></body></html>`
    )
    return (await page.evaluate(readPageState)).headings
  }
  // Only the spaces that HTML puts together are another way to show the same text.
  expect(await headings(" Invented  <b>big</b>\n heading ")).toEqual([" Invented  big\n heading "])
  for (const [inside, style] of [
    ["invented heading", "h1 { text-transform: uppercase }"],
    ["invented heading", "h1 { text-transform: capitalize }"],
    ["Invented<i> more</i>", "i { display: none }"],
    ["Invented<i> more</i>", "i { visibility: hidden }"],
    ["Invented<i> more</i>", "i { opacity: 0 }"],
  ] as const) {
    expect(await headings(inside), `${inside} without a style`).not.toContain(null)
    expect(await headings(inside, style), style).toEqual([null])
  }
  expect(await headings("Invented", "h1 { display: none }")).toEqual([])
  await page.close()
})
