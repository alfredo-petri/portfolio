// The proof that the RUM started, with the real client on pages made for it: the tag alone, or a build
// without a whole commit, sends nothing.
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { createServer, request as ask } from "node:http"
import type { AddressInfo } from "node:net"
import { resolve } from "node:path"

import type { Browser } from "@playwright/test"
import { defaultSettings } from "lighthouse/core/config/constants.js"
import ts from "typescript"

import { expect, test } from "../e2e/playwright-test"
import { collectRum } from "../measure/collect-rum"

// The browser as the measurement opens it: the configuration of these tests gives it another screen and
// another agent, and the proof tells which device it really was. Only a function takes an option away.
const unset = async (
  { browserName }: { browserName: string },
  use: (value: never) => Promise<void>
) => {
  // Playwright only takes a function that names what it is given.
  void browserName
  await use(undefined as never)
}
test.use({
  ...{ screen: unset, userAgent: unset, viewport: unset },
  ...{ deviceScaleFactor: unset, isMobile: unset, hasTouch: unset },
})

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
  const prove = (path: string) =>
    collectRum(browser, "page", origin + path, "light", "desktop", undefined, 1_500)
  try {
    build = `1.2.3+${COMMIT}`
    const common = { id: "page", theme: "light", profile: "desktop", sent: 1, refused: 0, build }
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
      [
        "a type with its charset",
        'await send(payload(), undefined, "application/json; charset=utf-8")',
        2,
        0,
      ],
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
      const proof = await collectRum(
        browser,
        "page",
        `${origin}/`,
        "light",
        "desktop",
        undefined,
        3_000
      )
      expect(proof, name).toEqual({
        ...{ id: "page", requestedUrl: `${origin}/`, theme: "light", profile: "desktop" },
        ...{ build, route: "home_en" },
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

test("takes only what the page of the visit sends", async ({ browser }) => {
  test.slow()
  const build = `1.2.3+${COMMIT}`
  let script = ""
  let client = false
  const received: string[] = []
  const valid = `
    import { buildOtlpPayload } from "/contract.ts"
    const resource = { serviceVersion: "1.2.3", vcsRevision: "${COMMIT}", instanceId: "b".repeat(32) }
    const body = JSON.stringify(buildOtlpPayload(resource, [{ kind: "js_error", route: "home_en", errorType: "error", startMs: Date.now(), endMs: Date.now() }]))
    const send = (text = body) => fetch("/rum/v1/traces", { method: "POST", headers: { "content-type": "application/json" }, body: text })`
  const server = createServer((request, response) => {
    received.push(`${request.method} ${request.url}`)
    const [path = "", query = ""] = (request.url ?? "").split("?")
    if (path.endsWith(".ts")) {
      response.writeHead(200, { "content-type": "text/javascript" }).end(compiled(path.slice(1)))
      return
    }
    if (path === "/worker.js") {
      response
        .writeHead(200, { "content-type": "text/javascript" })
        .end(`${valid}; await send(); globalThis.onconnect = () => {}`)
      return
    }
    // The other documents say the same build, and send as the page would.
    const own =
      path === "/"
        ? script
        : `${valid}; ${query === "always" ? "setInterval(send, 20);" : ""} await send(${query === "bad" ? '"x"' : ""}); (opener ?? parent).sent = true`
    response
      .writeHead(200, { "content-type": "text/html" })
      .end(
        `<!doctype html><title>x</title><meta name="version" content="${build}">${client && path === "/" ? '<script type="module" src="/rum-client.ts"></script>' : ""}<h1>Page</h1><script type="module">${own}</script>`
      )
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const told = "while (!window.sent) await new Promise((resolve) => setTimeout(resolve, 10))"
  const frame = (query = "") =>
    `document.body.append(Object.assign(document.createElement("iframe"), { src: "/other${query}" })); ${told}`
  try {
    for (const [name, code, own, sent, refused] of [
      ["the page alone", "", true, 1, 0],
      ["only a frame", frame(), false, 0, 0],
      ["both", frame(), true, 1, 0],
      ["only another window", `open("/other"); ${told}`, false, 0, 0],
      ["a frame that breaks the contract", frame("?bad"), true, 1, 1],
    ] as const) {
      ;[script, client] = [code, own]
      const proof = await collectRum(
        browser,
        "page",
        `${origin}/`,
        "light",
        "desktop",
        undefined,
        2_000
      )
      expect(proof, name).toMatchObject({ sent, refused, route: sent ? "home_en" : "" })
    }
    // Nobody can say who sent it, so nothing is proven.
    for (const [name, code, message] of [
      [
        "a worker",
        'new Worker("/worker.js", { type: "module" }); await new Promise((resolve) => setTimeout(resolve, 300))',
        "a worker started",
      ],
      [
        "a shared worker",
        'new SharedWorker("/worker.js", { type: "module" }); await new Promise((resolve) => setTimeout(resolve, 300))',
        "a worker started",
      ],
      [
        "another document",
        'addEventListener("pagehide", () => setTimeout(() => { location.href = "/other" }), { once: true })',
        "the page tried to go to another document",
      ],
    ] as const) {
      ;[script, client] = [code, true]
      await expect(
        collectRum(browser, "page", `${origin}/`, "light", "desktop", undefined, 2_000),
        name
      ).rejects.toThrow(message)
    }
    // Only a shared worker is out of reach, and its page is refused.
    const reached = () => received.filter((entry) => entry.includes("/rum/v1/traces")).length
    expect(reached()).toBeLessThanOrEqual(1)

    // The visit ends while the page, a frame and another window still send, and none of it gets out.
    const before = reached()
    ;[script, client] = [
      `${valid}
      setInterval(send, 20)
      open("/other?always")
      document.body.append(Object.assign(document.createElement("iframe"), { src: "/other?always" }))`,
      false,
    ]
    for (let turn = 0; turn < 5; turn++) {
      const { sent } = await collectRum(
        browser,
        "page",
        `${origin}/`,
        "light",
        "desktop",
        undefined,
        700
      )
      expect(sent).toBeGreaterThan(0)
    }
    expect(reached()).toBe(before)

    // A page that never answers ends too, and lets the browser go.
    ;[script, client] = [
      'addEventListener("pagehide", () => { const end = performance.now() + 4_000; while (performance.now() < end); })',
      false,
    ]
    const contexts = browser.contexts().length
    await expect(
      collectRum(browser, "page", `${origin}/`, "light", "desktop", undefined, 2_000, 500)
    ).rejects.toThrow("the page did not answer in time")
    expect(browser.contexts()).toHaveLength(contexts)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

/**
 * A page with the real client, and a barrier of its own between the browser and its server. The barrier
 * lets through nothing but reads of this server, so a write that the visit fails to stop still arrives
 * nowhere, and is counted.
 */
const guarded = async (browser: Browser) => {
  const build = `1.2.3+${COMMIT}`
  const state: {
    script: string
    /** What the page does before anything else, as the one of the site does with its theme. */
    first: string
    /** When the client starts, in place of always. The file is the same whatever the page is. */
    starts: string
    answer: (address: string) => readonly [status: number, headers?: Record<string, string>]
  } = { script: "", first: "", starts: "", answer: () => [200] }
  const arrived: string[] = []
  const escaped: string[] = []
  const clients = new Set<string>()
  /** What the browser said of its device when it asked for each page. */
  const devices: (readonly unknown[])[] = []
  const listen = async (server: ReturnType<typeof createServer>) => {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    return (server.address() as AddressInfo).port
  }
  const server = createServer((request, response) => {
    const address = request.url ?? ""
    arrived.push(`${request.method} ${address}`)
    if (address.endsWith(".ts")) {
      const code = compiled(address.slice(1))
      const always = 'if (typeof document !== "undefined")'
      const changed = state.starts && address === "/rum-client.ts"
      if (changed && !code.includes(always)) throw new Error("the client starts in another way")
      const file = changed ? code.replace(always, `if (${state.starts})`) : code
      if (address === "/rum-client.ts") clients.add(file)
      response.writeHead(200, { "content-type": "text/javascript" }).end(file)
      return
    }
    const [status, headers] = state.answer(address)
    response
      .writeHead(status, { "content-type": "text/html", ...headers })
      .end(
        address.startsWith("/frame")
          ? "<!doctype html><title>frame</title>"
          : `<!doctype html><script>${state.first}</script><title>x</title><meta name="version" content="${build}"><script type="module" src="/rum-client.ts"></script><h1>Page</h1><script type="module">${state.script}</script>`
      )
  })
  const port = await listen(server)
  const origin = `http://127.0.0.1:${port}`
  const barrier = createServer((request, response) => {
    const { origin: to, pathname, search } = new URL(request.url ?? "", "http://none")
    if (pathname === "/") {
      const { "user-agent": agent, ...hints } = request.headers
      devices.push([agent, hints["sec-ch-ua-mobile"], hints["sec-ch-ua-platform"]])
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      escaped.push(`${request.method} ${pathname}`)
      request.resume()
      const status = /^\/hop-(307|308)$/.exec(pathname)?.[1]
      if (status) response.writeHead(Number(status), { location: `${origin}/rum/v1/traces` }).end()
      else response.writeHead(204).end()
      return
    }
    if (to !== origin) {
      response.writeHead(403).end()
      return
    }
    ask({ host: "127.0.0.1", port, path: pathname + search, method: request.method }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(response)
    })
      .on("error", () => response.destroy())
      .end()
  })
  const proxy = { server: `http://127.0.0.1:${await listen(barrier)}`, bypass: "<-loopback>" }
  const behind = {
    newContext: (options: object) => browser.newContext({ ...options, proxy }),
  } as unknown as Browser
  return {
    ...{ state, arrived, escaped, clients, devices, build, origin },
    prove: (theme: "light" | "dark" = "light", profile: "desktop" | "mobile" = "desktop") =>
      collectRum(behind, "page", `${origin}/`, theme, profile, undefined, 2_000),
    close: () => {
      for (const one of [barrier, server]) {
        one.closeAllConnections()
        one.close()
      }
    },
  }
}

test("gives no credit to a document that is not the one of the visit", async ({ browser }) => {
  test.slow()
  const { state, arrived, escaped, build, origin, prove, close } = await guarded(browser)
  const own = {
    ...{ id: "page", requestedUrl: `${origin}/`, theme: "light" },
    ...{ build, route: "home_en", profile: "desktop" },
  }
  const later = (code: string) =>
    `addEventListener("pagehide", () => setTimeout(() => { ${code} }), { once: true })`
  const frame = (address: string) =>
    `const frame = document.createElement("iframe")
    frame.src = "${address}"
    document.body.append(frame)
    await new Promise((resolve) => (frame.onload = resolve))`
  try {
    // The build and the route are the same in all of them.
    const answers: [string, typeof state.answer][] = [
      [
        "sent to another address",
        (address) => (address === "/" ? [302, { location: "/?fallback=1" }] : [200]),
      ],
      [
        "sent to itself",
        () => [
          arrived.filter((entry) => entry === "GET /").length % 2 ? 302 : 200,
          { location: "/" },
        ],
      ],
      ["an error", () => [503]],
      ["a page that is not there", () => [404]],
      ["no document", () => [204]],
    ]
    for (const [name, answer] of answers) {
      arrived.length = 0
      state.answer = answer
      await expect(prove(), name).rejects.toThrow()
    }
    state.answer = (address) => (address === "/frame-moved" ? [302, { location: "/frame" }] : [200])
    for (const [name, script, message] of [
      ["another address", 'history.pushState(null, "", "/?other")', "the page changed its address"],
      [
        "another address for a moment",
        'history.replaceState(null, "", "/?other"); history.replaceState(null, "", "/")',
        "the page changed its address",
      ],
      ["a fragment", 'location.hash = "other"', "the page changed its address"],
    ] as const) {
      state.script = script
      await expect(prove(), name).rejects.toThrow(message)
    }
    // Nothing can stop what a window sends as it closes, so its page has no proof.
    state.script = `const other = open("/frame")
      await new Promise((resolve) => (other.onload = resolve))
      other.close()`
    await expect(prove()).rejects.toThrow("a window closed, and may have sent something")
    // What is of the page, or of a frame of it, is no reason to refuse.
    for (const [name, script] of [
      ["the page alone", ""],
      ["the same address again", 'history.replaceState(null, "", "/")'],
      ["a frame", frame("/frame")],
      ["a frame that is sent to another address", frame("/frame-moved")],
    ] as const) {
      state.script = script
      expect(await prove(), name).toEqual({ ...own, sent: 1, refused: 0 })
    }
    expect(escaped).toEqual([])
    // Neither of them asks for anything, so the page really leaves, and what it sends then may get out.
    for (const [name, script] of [
      [
        "a document of its own",
        later('location.href = URL.createObjectURL(new Blob(["y"], { type: "text/html" }))'),
      ],
      ["the one before it", later("history.back()")],
    ] as const) {
      state.script = script
      await expect(prove(), name).rejects.toThrow("the page tried to go to another document")
    }
  } finally {
    close()
  }
})

test("lets only reads leave, and refuses any other request", async ({ browser }) => {
  test.slow()
  const { state, arrived, escaped, build, origin, prove, close } = await guarded(browser)
  const own = {
    ...{ id: "page", requestedUrl: `${origin}/`, theme: "light" },
    ...{ build, route: "home_en", profile: "desktop" },
  }
  const post = (address: string, method = "POST") =>
    `await fetch(${JSON.stringify(address)}, { method: "${method}", body: "SENTINEL-7c1e90" }).catch(() => {})`
  const form = (address: string, target: string) =>
    `const form = document.createElement("form")
    Object.assign(form, { method: "post", action: "${address}", target: "${target}" })
    document.body.append(Object.assign(document.createElement("iframe"), { name: "inside" }), form)
    form.submit()`
  try {
    for (const [name, script] of [
      ["sent on with 307", post("/hop-307")],
      ["sent on with 308", post("/hop-308")],
      // After the good one of the client.
      [
        "sent on after it",
        `addEventListener("pagehide", () => setTimeout(async () => { ${post("/hop-307")} }, 100), { once: true })`,
      ],
      ["the form of a frame, sent on", form("/hop-307", "inside")],
      ["another path", post("/other")],
      ["another way to write the endpoint", post(`${origin}//rum/v1/traces`)],
      ["another server", post("http://127.0.0.1:1/rum/v1/traces")],
      ["another method there", post("/rum/v1/traces", "PUT")],
      ["another method", post("/other", "DELETE").replace(', body: "SENTINEL-7c1e90"', "")],
    ] as const) {
      state.script = script
      const proof = await prove()
      expect(escaped, name).toEqual([])
      expect(proof, name).toEqual({ ...own, sent: 1, refused: 1 })
    }
    state.answer = (address) => (address === "/moved" ? [307, { location: "/read" }] : [200])
    for (const method of ["GET", "HEAD"]) {
      state.script = `await fetch("/moved", { method: "${method}" }); await fetch("/rum/v1/traces")`
      arrived.length = 0
      expect(await prove(), method).toEqual({ ...own, sent: 1, refused: 0 })
      expect(arrived.filter((entry) => entry.endsWith("/read"))).toEqual([`${method} /read`])
    }
    expect(escaped).toEqual([])
  } finally {
    close()
  }
})

test("proves the RUM in the theme that the page has, and not in the other one", async ({
  browser,
}) => {
  test.slow()
  const { state, escaped, clients, build, origin, prove, close } = await guarded(browser)
  const own = { id: "page", requestedUrl: `${origin}/`, profile: "desktop" }
  const none = { sent: 0, refused: 0, build: "", route: "" }
  const one = { sent: 1, refused: 0, build, route: "home_en" }
  const prefers = 'matchMedia("(prefers-color-scheme: dark)").matches'
  const isDark = 'document.documentElement.classList.contains("dark")'
  // As the first script of the site.
  const follows = `document.documentElement.classList.toggle("dark", ${prefers})`
  try {
    // The same file is loaded and runs in both themes, and the page does not fail in any of them.
    for (const [name, starts, light, dark] of [
      ["always", "", one, one],
      ["only in the light one, by the page", `!${isDark}`, one, none],
      ["only in the dark one, by the page", isDark, none, one],
      ["only in the light one, by the browser", `!${prefers}`, one, none],
    ] as const) {
      Object.assign(state, { first: follows, starts })
      clients.clear()
      expect(await prove("light"), name).toEqual({ ...own, ...light, theme: "light" })
      expect(await prove("dark"), name).toEqual({ ...own, ...dark, theme: "dark" })
      expect(clients.size, name).toBe(1)
    }
    // A page that does not follow the browser tells the theme that it has.
    Object.assign(state, { first: "", starts: "" })
    expect(await prove("dark")).toEqual({ ...own, ...one, theme: "light" })
    state.first = 'document.documentElement.classList.add("dark")'
    expect(await prove("light")).toEqual({ ...own, ...one, theme: "dark" })
    state.first = `addEventListener("pagehide", () => document.documentElement.classList.toggle("dark"))`
    await expect(prove("light")).rejects.toThrow("the page changed its theme")
    expect(escaped).toEqual([])
  } finally {
    close()
  }
})

test("proves the RUM on the phone of RF1, and not only on the screen of RF2", async ({
  browser,
}) => {
  test.slow()
  const { state, escaped, clients, devices, build, origin, prove, close } = await guarded(browser)
  const own = { id: "page", requestedUrl: `${origin}/` }
  const none = { sent: 0, refused: 0, build: "", route: "" }
  const one = { sent: 1, refused: 0, build, route: "home_en" }
  try {
    // The same file is there on both, and the page does not fail on any of them.
    for (const [name, starts, desktop, mobile] of [
      ["always", "", one, one],
      ["only on a large screen", "screen.width >= 1024", one, none],
      ["only on a small screen", "screen.width < 1024", none, one],
      ["only with a mouse", 'matchMedia("(pointer: fine)").matches', one, none],
      ["only by touch", "navigator.maxTouchPoints > 0", none, one],
      ["only on a dense screen", "devicePixelRatio === 1.75", none, one],
      ["not for a phone, by its agent", "!/Mobile/.test(navigator.userAgent)", one, none],
      ["only for a phone, by its hints", "navigator.userAgentData.mobile", none, one],
    ] as const) {
      state.starts = starts
      clients.clear()
      devices.splice(0)
      expect(await prove("light", "desktop"), name).toEqual({
        ...{ ...own, ...desktop, theme: "light", profile: "desktop" },
      })
      expect(await prove("light", "mobile"), name).toEqual({
        ...{ ...own, ...mobile, theme: "light", profile: "mobile" },
      })
      expect(clients.size, name).toBe(1)
      // The server is told before it answers, so the page never was on the other one.
      expect(devices, name).toEqual([
        [expect.not.stringContaining("Mobile"), "?0", expect.any(String)],
        [defaultSettings.emulatedUserAgent, "?1", '"Android"'],
      ])
    }
    // The phone is the same with a page that is not made for one, whose layout is wider than the screen.
    state.starts = "innerWidth > 800"
    expect(await prove("light", "mobile")).toEqual({
      ...{ ...own, ...one, theme: "light", profile: "mobile" },
    })
    state.first = `document.write('<meta name="viewport" content="width=device-width">')`
    expect(await prove("light", "mobile")).toEqual({
      ...{ ...own, ...none, theme: "light", profile: "mobile" },
    })
    // The theme goes with it.
    Object.assign(state, { first: "", starts: "" })
    const prefers = 'matchMedia("(prefers-color-scheme: dark)").matches'
    state.first = `document.documentElement.classList.toggle("dark", ${prefers})`
    expect(await prove("dark", "mobile")).toEqual({
      ...{ ...own, ...one, theme: "dark", profile: "mobile" },
    })
    expect(escaped).toEqual([])
  } finally {
    close()
  }
})
