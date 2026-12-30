import { EventEmitter } from "node:events"

import type { Browser } from "@playwright/test"
import { afterEach, describe, expect, it, vi } from "vitest"

import { buildOtlpPayload, type PageRoute } from "../src/rum/contract.ts"
import { collectSamples, type COLLECTORS } from "./collect.ts"
import { collectRum } from "./collect-rum.ts"
import { currentPlan } from "./current-plan.ts"
import { problemsOf } from "./judge.ts"
import { surfacePlan } from "./plan.ts"
import { reportOf } from "./report.ts"

const url = "http://127.0.0.1:1/"
const sample = {
  ...{ run: 1, lighthouse: "12.8.2", requestedUrl: url, page: null, sent: 1, refused: 0 },
  ...{ external: [], inline: [], inert: [], missing: [], unmeasured: [], declared: [] },
  documents: [{ frame: null, files: [], moved: [], added: [] }],
}

/** Collectors without a browser, which stop the measurement in the middle of the `stopAt`th read. */
const fakes = (control: AbortController, stopAt = Number.POSITIVE_INFINITY) => {
  const read: string[] = []
  const close = vi.fn(() => Promise.resolve())
  const collect = async (name: string, signal: AbortSignal | undefined) => {
    read.push(name)
    if (read.length === stopAt) control.abort("SIGTERM")
    await Promise.resolve()
    if (signal?.aborted) throw new Error("the measurement was interrupted")
    return sample
  }
  const collectors = {
    launchBrowser: () => Promise.resolve({ version: () => "161", close }),
    collectRf1: (id: string, run: number, _: string, signal?: AbortSignal) =>
      collect(`RF1 ${id} ${run}`, signal),
    collectRf2: (...[, id, , , , , signal]: Parameters<(typeof COLLECTORS)["collectRf2"]>) =>
      collect(`RF2 ${id}`, signal),
    collectRum: (...[, id, , theme, signal]: Parameters<(typeof COLLECTORS)["collectRum"]>) =>
      collect(`RUM ${id} (${theme})`, signal),
  } as unknown as typeof COLLECTORS
  return { read, close, collectors }
}
const plan = surfacePlan(currentPlan(), "real")
const urlOf = () => url

describe("collection of the samples", () => {
  it("proves the RUM after every sample, so that none sees it", async () => {
    const control = new AbortController()
    const { read, close, collectors } = fakes(control)
    const { rf1, rf2, rum } = await collectSamples(plan, urlOf, control.signal, collectors)
    expect([rf1.length, rf2.length, rum.length]).toEqual([6, 4, 4])
    expect(read.map((name) => name.slice(0, 3))).toEqual([
      ...Array.from({ length: 6 }, () => "RF1"),
      ...Array.from({ length: 4 }, () => "RF2"),
      ...Array.from({ length: 4 }, () => "RUM"),
    ])
    // Each in the theme of its page.
    expect(read.slice(10)).toEqual([
      "RUM real home en light (light)",
      "RUM real home pt-BR light (light)",
      "RUM real home en dark (dark)",
      "RUM real home pt-BR dark (dark)",
    ])
    expect(close).toHaveBeenCalledOnce()
  })

  it("starts no other sample after an interruption, wherever it comes", async () => {
    for (let stopAt = 1; stopAt <= 14; stopAt++) {
      const control = new AbortController()
      const { read, close, collectors } = fakes(control, stopAt)
      await expect(collectSamples(plan, urlOf, control.signal, collectors)).rejects.toThrow(
        "the measurement was interrupted"
      )
      expect(read).toHaveLength(stopAt)
      // The shared browser only exists after RF1, and is always closed.
      expect(close).toHaveBeenCalledTimes(stopAt > 6 ? 1 : 0)
    }
  })

  it("closes a browser that was still starting when the interruption came", async () => {
    const control = new AbortController()
    const { read, close, collectors } = fakes(control)
    let finish = () => {}
    const starting = new Promise<void>((resolve) => (finish = resolve))
    const slow = {
      ...collectors,
      launchBrowser: async () => {
        control.abort("SIGTERM")
        await starting
        return collectors.launchBrowser()
      },
    }
    const measuring = collectSamples(plan, urlOf, control.signal, slow)
    finish()
    await expect(measuring).rejects.toThrow("the measurement was interrupted")
    expect(read).toHaveLength(6)
    expect(close).toHaveBeenCalledOnce()
  })

  it("goes on after a sample that failed by itself", async () => {
    const control = new AbortController()
    const { read, collectors } = fakes(control)
    const failing = { ...collectors, collectRf2: () => Promise.reject(new Error("no page")) }
    const { rf1, rf2, rum } = await collectSamples(plan, urlOf, control.signal, failing)
    expect([rf1.length, rf2.length, rum.length]).toEqual([6, 0, 4])
    expect(read).toHaveLength(10)
  })
})

describe("what comes out of the collection", () => {
  afterEach(() => vi.restoreAllMocks())
  const SECRET = "SENTINEL-7c1e90"

  it("has nothing that a page or an error said, and every refusal", async () => {
    const written: unknown[] = []
    for (const name of ["log", "error", "warn"] as const) {
      vi.spyOn(console, name).mockImplementation((...values) => void written.push(...values))
    }
    const text = `${url}?key=${SECRET}`
    const page = {
      ...{ url: text, status: 200, redirects: 0, lang: SECRET, title: SECRET, theme: "light" },
      ...{ description: SECRET, canonical: text, headings: [SECRET], contentSource: [SECRET] },
      ...{ islands: [{ name: SECRET, hydrated: true }], build: SECRET, rum: 1 },
    }
    const rf1 = {
      ...{ id: SECRET, run: 1, lighthouse: SECRET, browser: SECRET, formFactor: SECRET, page },
      ...{ requestedUrl: text, finalUrl: text, error: SECRET, performance: 1, accessibility: 1 },
      cls: 0,
    }
    const { collectors } = fakes(new AbortController())
    const collect = (
      values: Partial<Record<keyof typeof COLLECTORS, (...values: never[]) => Promise<unknown>>>
    ) => collectSamples(plan, urlOf, undefined, { ...collectors, ...values } as typeof COLLECTORS)
    const said = await collect({
      collectRf1: (_: string, run: number) => Promise.resolve({ ...rf1, run }),
      collectRf2: () => Promise.resolve({ ...sample, requestedUrl: text, page }),
      collectRum: () =>
        Promise.resolve({ requestedUrl: text, sent: 1, refused: 0, build: SECRET, route: SECRET }),
    })
    const failed = await collect({
      collectRf1: () => Promise.reject(new Error(`page.goto: net::ERR_FAILED at ${text}`)),
      collectRf2: () => Promise.resolve({ ...sample, missing: [{ kind: "data", sha256: SECRET }] }),
      collectRum: () => Promise.reject(new SyntaxError(SECRET)),
    })
    const bases = { static: "", real: url.slice(0, -1), test: "" }
    const builds = { static: "", real: `1.2.3+${"d".repeat(40)}`, test: "" }
    const problems = [said, failed].map((samples) =>
      problemsOf({ plan, bases, builds, ...samples })
    )
    const reports = [said, failed].map((samples, index) =>
      reportOf({
        ...{ context: samples.environment, plan, bases, problems: problems[index] ?? [] },
        ...samples,
      })
    )
    expect(JSON.stringify([written, said, failed, problems, reports])).not.toContain("SENTINEL")

    // Each field that was another one is still a refusal, and is named.
    const [first = []] = problems
    for (const name of ["address", "language", "title", "description", "canonical", "build"]) {
      expect(first, name).toContain(`RF2 real home en light: the ${name} is not the expected one`)
    }
    for (const problem of [
      "RF2 real home en light: the visible headings are not the expected ones",
      "RF1 real home en light run 1: the run failed for another reason",
      "RF1 real home en light run 1: it measured another address",
      "RUM real home en light: the route is not the expected one",
    ]) {
      expect(first).toContain(problem)
    }
    // The samples that failed are missing, and the log says why in known words.
    expect(problems[1]).toHaveLength(14)
    expect(written).toContain("RF2 real home en light: a script has a form that is not one")
    expect(written).toContain("RUM real home en light: it failed for another reason")
  })
})

describe("wait for what the RUM sends", () => {
  afterEach(() => vi.useRealTimers())

  const BUILD = { serviceVersion: "1.2.3", vcsRevision: "a".repeat(40) }
  const said = `1.2.3+${BUILD.vcsRevision}`
  const payload = (route: PageRoute = "home_en", build = BUILD) =>
    buildOtlpPayload({ ...build, instanceId: "b".repeat(32) }, [
      { kind: "js_error", route, errorType: "error", startMs: Date.now(), endMs: Date.now() },
    ])
  interface Sent {
    readonly url?: string
    readonly method?: string
    readonly headers?: Record<string, string>
    readonly body?: string | null
    /** Who sends it: the page, one of its frames, a worker or the browser for a new document. */
    readonly from?: "frame" | "worker" | "document"
    /** When its headers come, which are read apart from it. */
    readonly read?: Promise<unknown>
  }
  /** What the browser says of the document of the visit, unless it is the planned one. */
  interface Opened {
    readonly status?: number
    readonly url?: string
    readonly redirectedFrom?: object
    /** What happens to the document once it is there. */
    readonly then?: (tell: (event: string, value: object) => void) => void
    /** The question for the workers, which is the last one. */
    readonly asked?: () => Promise<unknown>
    /** What the browser prefers and what the page has, before and after it is told that it is left. */
    readonly prefers?: readonly [string, string]
    readonly themes?: readonly [string, string]
  }

  /** A browser that opens nothing: its page only says when it was left, and which build it is of. */
  const page = (
    left: () => Promise<void>,
    version: string | null = said,
    opened: Opened | null = {}
  ) => {
    const main = {}
    const targets = new EventEmitter()
    const session = new EventEmitter()
    const windows = new EventEmitter()
    const shown = { id: "main", loaderId: "1", url: opened?.url ?? url }
    const goOn = vi.fn(() => Promise.resolve())
    const abort = vi.fn(() => Promise.resolve())
    let answer: ((sent: Sent) => Promise<void>) | undefined
    const close = vi.fn(() => Promise.resolve())
    const fulfill = vi.fn(() => Promise.resolve())
    const context = {
      route: (_: string, handle: (value: unknown) => Promise<void>) => {
        answer = (sent) => {
          const { body = JSON.stringify(payload()), headers } = sent
          const request = {
            url: () => sent.url ?? "http://127.0.0.1:1/rum/v1/traces",
            method: () => sent.method ?? "POST",
            allHeaders: async () => {
              await sent.read
              return { "content-type": "application/json", ...headers }
            },
            postDataBuffer: () => (body === null ? null : Buffer.from(body)),
            serviceWorker: () => null,
            frame: () => {
              if (sent.from === "worker") throw new Error("no frame")
              return sent.from === "frame" ? {} : main
            },
            isNavigationRequest: () => sent.from === "document",
            redirectedFrom: () => null,
          }
          return handle({ request: () => request, fulfill, continue: goOn, abort })
        }
        return Promise.resolve()
      },
      newPage: () =>
        Promise.resolve({
          mainFrame: () => main,
          context: () => context,
          goto: async () => {
            await answer?.({ url, method: "GET", from: "document" })
            session.emit("Page.frameNavigated", { frame: shown })
            opened?.then?.((event, value) => session.emit(event, value))
            if (!opened) return null
            const { status = 200, redirectedFrom = null } = opened
            return {
              status: () => status,
              url: () => shown.url,
              request: () => ({ redirectedFrom: () => redirectedFrom }),
            }
          },
          evaluate: () =>
            left().then(() => ({
              version,
              prefers: opened?.prefers ?? ["light", "light"],
              themes: opened?.themes ?? ["light", "light"],
            })),
        }),
      newCDPSession: () =>
        Promise.resolve(
          Object.assign(session, {
            send: () =>
              Promise.resolve({
                targetInfo: { browserContextId: "own" },
                frameTree: { frame: shown },
              }),
          })
        ),
      on: (name: string, listener: (value: unknown) => void) => windows.on(name, listener),
      browser: () => browser,
      once: () => undefined,
      close,
    }
    const newContext = vi.fn<(options: object) => Promise<typeof context>>(() =>
      Promise.resolve(context)
    )
    const browser = {
      newContext,
      newBrowserCDPSession: () =>
        Promise.resolve(
          Object.assign(targets, {
            send: (method: string) =>
              method === "Target.getTargets"
                ? (opened?.asked?.() ?? Promise.resolve({}))
                : Promise.resolve({}),
            detach: () => Promise.resolve(),
          })
        ),
    } as unknown as Browser
    const work = (type: string) =>
      targets.emit("Target.targetCreated", { targetInfo: { type, browserContextId: "own" } })
    const send = (sent: Sent = {}) => answer?.(sent)
    return { browser, close, fulfill, abort, goOn, newContext, work, windows, send }
  }
  const tick = async () => {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  }

  const none = {
    ...{ id: "x", requestedUrl: url, theme: "light" },
    ...{ sent: 0, refused: 0, build: "", route: "" },
  }
  const one = { ...none, sent: 1, build: said, route: "home_en" }
  /** What is proven when the page sends these ones as it is left. */
  const proofOf = async (messages: readonly Sent[], version?: string | null) => {
    vi.useFakeTimers()
    const visited = page(async () => {
      for (const message of messages) await visited.send(message)
    }, version)
    const proving = collectRum(visited.browser, "x", urlOf(), "light", undefined, 2_000)
    await vi.advanceTimersByTimeAsync(2_000)
    const proof = await proving
    expect(vi.getTimerCount()).toBe(0)
    // Whatever it is, it is answered here and goes nowhere else.
    expect(visited.fulfill).toHaveBeenCalledTimes(messages.length)
    vi.useRealTimers()
    return proof
  }

  it("takes what is not JSON for something sent that says nothing", async () => {
    expect(await proofOf([{ body: "SENTINEL-7c1e90{" }])).toEqual({ ...none, refused: 1 })
  })

  it("takes only what the endpoint accepts, from this page and of its build", async () => {
    const [good, address] = [{}, "http://127.0.0.1:1/rum/v1/traces"]
    const other = { ...BUILD, vcsRevision: "c".repeat(40) }
    const [resource] = payload().resourceSpans
    const [scope] = resource?.scopeSpans ?? []
    const [span] = scope?.spans ?? []
    for (const [name, message] of Object.entries<Sent>({
      "a query": { url: `${address}?key=SENTINEL-7c1e90` },
      "an empty query": { url: `${address}?` },
      "a fragment": { url: `${address}#x` },
      "a type that only starts like it": { headers: { "content-type": "application/jsonx" } },
      "a type after another": { headers: { "content-type": "text/plain; application/json" } },
      "no type": { headers: { "content-type": "" } },
      "another type": { headers: { "content-type": "text/plain" } },
      "another origin": { headers: { origin: "http://127.0.0.1:2" } },
      "no origin that has a name": { headers: { origin: "null" } },
      "no body": { body: null },
      "a body that is too large": { body: JSON.stringify(payload()) + " ".repeat(65_536) },
      "another build": { body: JSON.stringify(payload("home_en", other)) },
      "a field that is not of the contract": { body: JSON.stringify({ ...payload(), more: 1 }) },
      "a key twice": { body: `{"resourceSpans":[],${JSON.stringify(payload()).slice(1)}` },
      "the environment, which only the gateway says": {
        body: JSON.stringify(payload()).replace(
          '"attributes":[',
          '"attributes":[{"key":"deployment.environment","value":{"stringValue":"production"}},'
        ),
      },
      "another route in one span": {
        body: JSON.stringify({
          resourceSpans: [
            {
              ...resource,
              scopeSpans: [scope, ...(payload("home_pt_br").resourceSpans[0]?.scopeSpans ?? [])],
            },
          ],
        }),
      },
      "a span without a route": {
        body: JSON.stringify({
          resourceSpans: [
            {
              ...resource,
              scopeSpans: [{ ...scope, spans: [span, { ...span, attributes: [] }] }],
            },
          ],
        }),
      },
    })) {
      expect(await proofOf([message]), name).toEqual({ ...none, refused: 1 })
      // A good one, before or after it, does not make up for it.
      expect(await proofOf([message, good]), name).toEqual({ ...one, refused: 1 })
      expect(await proofOf([good, message]), name).toEqual({ ...one, refused: 1 })
    }
    for (const messages of [
      [good],
      [{ headers: { origin: "http://127.0.0.1:1" } }],
      // The gateway takes them for the same type.
      [{ headers: { "content-type": "application/json; charset=utf-8" } }],
      [{ headers: { "content-type": " Application/JSON ;charset=utf-8" } }],
      [{ method: "GET", body: null }, good],
      [{ method: "GET", url: `${address}?` }, good],
    ]) {
      expect(await proofOf(messages)).toEqual(one)
    }
    expect(await proofOf([{ method: "GET", body: null }])).toEqual(none)
    expect(await proofOf([good, good])).toEqual({ ...one, sent: 2 })
    // Two good ones that say different pages prove none.
    const two = [good, { body: JSON.stringify(payload("home_pt_br")) }]
    expect(await proofOf(two)).toEqual({ ...one, sent: 2, route: "" })
    // A page that says no build has no message of its own.
    for (const version of [null, "", "1.2.3+local", "1.2.3"]) {
      expect(await proofOf([good], version)).toEqual({ ...none, refused: 1 })
    }
  })

  it("proves nothing with what another document or a worker sends", async () => {
    const [good, bad] = [{}, { body: "x" }]
    for (const from of ["frame", "worker"] as const) {
      const other = { ...good, from }
      expect(await proofOf([other]), from).toEqual(none)
      expect(await proofOf([other, good]), from).toEqual(one)
      expect(await proofOf([good, other]), from).toEqual(one)
      // One that breaks the contract refuses the page all the same.
      expect(await proofOf([{ ...bad, from }, good]), from).toEqual({ ...one, refused: 1 })
      expect(await proofOf([good, { ...bad, from }]), from).toEqual({ ...one, refused: 1 })
    }
    vi.useFakeTimers()
    for (const kind of ["worker", "shared_worker", "service_worker", "page"]) {
      const visited = page(async () => {
        visited.work(kind)
        await visited.send()
      })
      const proving = collectRum(visited.browser, "x", urlOf(), "light", undefined, 2_000)
      proving.catch(() => undefined)
      await vi.advanceTimersByTimeAsync(2_000)
      if (kind === "page") expect(await proving).toEqual(one)
      else await expect(proving, kind).rejects.toThrow("a worker started, and may send too")
      expect(visited.close).toHaveBeenCalledOnce()
    }
    const gone = page(async () => {
      await gone.send()
      await gone.send({ url: "http://127.0.0.1:1/other", method: "GET", from: "document" })
    })
    const proving = collectRum(gone.browser, "x", urlOf(), "light", undefined, 2_000)
    proving.catch(() => undefined)
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(proving).rejects.toThrow("the page tried to go to another document")
    // The first one goes on, and the other never leaves the page.
    expect(gone.goOn).toHaveBeenCalledOnce()
    // With another code, the browser would leave it for a page of its own that tells the error.
    expect(gone.abort).toHaveBeenCalledExactlyOnceWith("aborted")
    expect(vi.getTimerCount()).toBe(0)
  })

  /** How the visit ends when its page sends a good message, with another document or another event. */
  const endOf = async (
    opened: Opened | null,
    left?: (visited: ReturnType<typeof page>) => void
  ) => {
    vi.useFakeTimers()
    const visited: ReturnType<typeof page> = page(
      async () => {
        await visited.send()
        left?.(visited)
      },
      said,
      opened
    )
    const proving = collectRum(visited.browser, "x", urlOf(), "light", undefined, 2_000).catch(
      (error: unknown) => (error as Error).message
    )
    await vi.advanceTimersByTimeAsync(2_000)
    const end = await proving
    expect(visited.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
    return end
  }

  it("gives credit only to the document that the address of the visit answers by itself", async () => {
    const own = "the page did not answer 200 by itself at its address"
    for (const opened of [
      null,
      ...[503, 404, 204, 304, 201].map((status) => ({ status })),
      { url: `${url}?fallback=1` },
      { url: `${url}?fallback=1`, redirectedFrom: {} },
      // Sent to itself, where only the way is another one.
      { redirectedFrom: {} },
    ]) {
      expect(await endOf(opened), JSON.stringify(opened)).toBe(own)
    }
    const changed = (address: string, frameId = "main"): Opened => ({
      then: (tell) => tell("Page.navigatedWithinDocument", { frameId, url: address }),
    })
    for (const address of [`${url}?other`, `${url}#other`]) {
      expect(await endOf(changed(address))).toBe("the page changed its address")
    }
    const another = (frame: object): Opened => ({
      then: (tell) => tell("Page.frameNavigated", { frame: { url, loaderId: "2", ...frame } }),
    })
    // It says the same address, and needed no request.
    expect(await endOf(another({ id: "main" }))).toBe("the page tried to go to another document")
    expect(
      await endOf({}, ({ windows }) => {
        const other = new EventEmitter()
        windows.emit("page", other)
        other.emit("close")
      })
    ).toBe("a window closed, and may have sent something")
    for (const opened of [
      {},
      changed(url),
      changed(`${url}?other`, "frame"),
      another({ id: "frame", parentId: "main" }),
    ]) {
      expect(await endOf(opened)).toEqual(one)
    }
    // A window that stays is only another document.
    expect(await endOf({}, ({ windows }) => windows.emit("page", new EventEmitter()))).toEqual(one)
  })

  it("is of the theme that the browser and the page have, and not only of the one that was asked for", async () => {
    const visit = async (theme: "light" | "dark", opened: Opened) => {
      vi.useFakeTimers()
      const visited = page(() => Promise.resolve(visited.send()), said, opened)
      const proving = collectRum(visited.browser, "x", urlOf(), theme, undefined, 2_000).catch(
        (error: unknown) => (error as Error).message
      )
      await vi.advanceTimersByTimeAsync(2_000)
      const end = await proving
      // Before the page exists.
      expect(visited.newContext).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ colorScheme: theme })
      )
      expect(visited.close).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
      vi.useRealTimers()
      return end
    }
    const [light, dark] = [
      ["light", "light"],
      ["dark", "dark"],
    ] as const
    expect(await visit("light", {})).toEqual(one)
    expect(await visit("dark", { prefers: dark, themes: dark })).toEqual({ ...one, theme: "dark" })
    // The one that it has is told, and the judge refuses it.
    expect(await visit("dark", { prefers: dark })).toEqual(one)
    expect(await visit("light", { themes: dark })).toEqual({ ...one, theme: "dark" })
    for (const prefers of [light, ["dark", "light"], ["light", "dark"]] as const) {
      expect(await visit("dark", { prefers, themes: dark })).toBe(
        "the browser did not have the theme of the visit"
      )
    }
    for (const themes of [
      ["dark", "light"],
      ["light", "dark"],
    ] as const) {
      expect(await visit("dark", { prefers: dark, themes })).toBe("the page changed its theme")
    }
  })

  it("stops any request that is not a read, wherever it goes and whoever makes it", async () => {
    vi.useFakeTimers()
    const endpoint = "http://127.0.0.1:1/rum/v1/traces"
    for (const sent of [
      { url: `${url}hop` },
      { url: `${url}/rum/v1/traces` },
      { url: `${url}RUM/v1/traces` },
      { url: "http://127.0.0.1:2/rum/v1/traces" },
      { url: `${url}hop`, from: "frame" as const },
      { url: `${url}hop`, from: "worker" as const },
      { url: `${url}hop`, from: "document" as const },
      ...["PUT", "PATCH", "DELETE", "OPTIONS"].map((method) => ({ url: endpoint, method })),
    ]) {
      for (const isFirst of [true, false]) {
        const visited = page(async () => {
          for (const message of isFirst ? [sent, {}] : [{}, sent]) await visited.send(message)
        })
        const proving = collectRum(visited.browser, "x", urlOf(), "light", undefined, 2_000)
        await vi.advanceTimersByTimeAsync(2_000)
        const label = `${JSON.stringify(sent)} ${isFirst}`
        expect(await proving, label).toEqual({ ...one, refused: 1 })
        expect(visited.abort, label).toHaveBeenCalledExactlyOnceWith("aborted")
        // Only the document of the visit went on.
        expect(visited.goOn, label).toHaveBeenCalledOnce()
        expect(visited.fulfill, label).toHaveBeenCalledOnce()
      }
    }
    const reading = page(async () => {
      for (const method of ["GET", "HEAD"]) await reading.send({ url: `${url}x.js`, method })
      await reading.send()
    })
    const proving = collectRum(reading.browser, "x", urlOf(), "light", undefined, 2_000)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await proving).toEqual(one)
    expect([reading.goOn.mock.calls.length, reading.abort.mock.calls.length]).toEqual([3, 0])
  })

  it("takes what was sent until the wait ended, and nothing after it", async () => {
    vi.useFakeTimers()
    // The question for the workers takes a while, in which the page still sends.
    let reply: (value: unknown) => void = () => {}
    const asked = vi.fn(() => new Promise((resolve) => (reply = resolve)))
    const late = page(() => Promise.resolve(late.send()), said, { asked })
    const proving = collectRum(late.browser, "x", urlOf(), "light", undefined, 2_000)
    await vi.advanceTimersByTimeAsync(500)
    expect(asked).toHaveBeenCalledOnce()
    for (const sent of [{}, { body: "x" }, { url: `${url}hop` }]) await late.send(sent)
    reply({})
    await tick()
    expect(await proving).toEqual(one)

    // One that started before the limit counts, also when it is read after it.
    for (const [sent, wanted] of [
      [{ body: "x" }, { ...one, refused: 1 }],
      [{}, { ...one, sent: 2 }],
    ] as const) {
      let read: (value: unknown) => void = () => {}
      const slow = page(() => Promise.resolve(slow.send()))
      const waiting = collectRum(slow.browser, "x", urlOf(), "light", undefined, 400)
      await vi.advanceTimersByTimeAsync(399)
      void slow.send({ ...sent, read: new Promise((resolve) => (read = resolve)) })
      await vi.advanceTimersByTimeAsync(100)
      read(undefined)
      await tick()
      expect(await waiting).toEqual(wanted)
    }
    // And one that never can be read is not a good one.
    const lost = page(() => Promise.resolve(lost.send()))
    const waiting = collectRum(lost.browser, "x", urlOf(), "light", undefined, 400, 700)
    await vi.advanceTimersByTimeAsync(399)
    void lost.send({ read: new Promise(() => {}) })
    await vi.advanceTimersByTimeAsync(701)
    expect(await waiting).toEqual({ ...one, refused: 1 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not wait for ever for a page that does not answer", async () => {
    vi.useFakeTimers()
    const mute = page(() => new Promise<void>(() => {}))
    const waiting = collectRum(mute.browser, "x", urlOf(), "light", undefined, 60_000, 700)
    waiting.catch(() => undefined)
    let over = false
    waiting.catch(() => undefined).finally(() => (over = true))
    await vi.advanceTimersByTimeAsync(699)
    expect(over).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(waiting).rejects.toThrow("the page did not answer in time")
    expect(mute.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)

    const control = new AbortController()
    const stopped = page(() => new Promise<void>(() => {}))
    const interrupted = collectRum(stopped.browser, "x", urlOf(), "light", control.signal)
    interrupted.catch(() => undefined)
    await tick()
    control.abort("SIGTERM")
    await expect(interrupted).rejects.toThrow("the measurement was interrupted")
    await tick()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("goes on for a while after a good one, and never longer than its limit", async () => {
    vi.useFakeTimers()
    const visited = page(() => Promise.resolve())
    const proving = collectRum(visited.browser, "x", urlOf(), "light", undefined, 5_000)
    let proof: unknown
    void proving.then((value) => (proof = value))
    await vi.advanceTimersByTimeAsync(2_000)
    await visited.send()
    await vi.advanceTimersByTimeAsync(400)
    expect(proof).toBeUndefined()
    await visited.send({ body: "x" })
    await vi.advanceTimersByTimeAsync(499)
    expect(proof).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(proof).toEqual({ ...one, refused: 1 })

    // The good one of a frame is not the one that it waits for.
    const framed = page(() => framed.send({ from: "frame" }) ?? Promise.resolve())
    const later = collectRum(framed.browser, "x", urlOf(), "light", undefined, 5_000)
    await vi.advanceTimersByTimeAsync(2_000)
    await framed.send()
    await vi.advanceTimersByTimeAsync(500)
    expect(await later).toEqual(one)

    const endless = page(() => Promise.resolve())
    const waiting = collectRum(endless.browser, "x", urlOf(), "light", undefined, 1_000)
    for (let turn = 0; turn < 10; turn++) {
      await vi.advanceTimersByTimeAsync(100)
      await endless.send()
    }
    expect(await waiting).toMatchObject({ refused: 0 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it("ends with it, at its limit or with an interruption, and leaves no timer", async () => {
    vi.useFakeTimers()
    const sending = page(() => Promise.resolve(sending.send()))
    const sent = collectRum(sending.browser, "x", urlOf(), "light")
    await vi.advanceTimersByTimeAsync(500)
    expect((await sent).sent).toBe(1)
    expect(vi.getTimerCount(), "sent").toBe(0)

    const silent = page(() => Promise.resolve())
    const waiting = collectRum(silent.browser, "x", urlOf(), "light", undefined, 1_000)
    await tick()
    // The limit, and the while in which nothing happens.
    expect(vi.getTimerCount(), "waiting").toBe(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await waiting).sent).toBe(0)
    expect(vi.getTimerCount(), "at the limit").toBe(0)

    const control = new AbortController()
    const stopped = page(() => Promise.resolve())
    const interrupted = collectRum(stopped.browser, "x", urlOf(), "light", control.signal)
    interrupted.catch(() => undefined)
    await tick()
    expect(vi.getTimerCount(), "waiting again").toBe(2)
    control.abort("SIGTERM")
    await expect(interrupted).rejects.toThrow("the measurement was interrupted")
    expect(vi.getTimerCount(), "interrupted").toBe(0)

    // The page answers only after the interruption: no wait starts then.
    const late = new AbortController()
    let leave = () => {}
    const slow = page(() => new Promise<void>((resolve) => (leave = resolve)))
    const visiting = collectRum(slow.browser, "x", urlOf(), "light", late.signal)
    visiting.catch(() => undefined)
    await tick()
    late.abort("SIGTERM")
    await expect(visiting).rejects.toThrow("the measurement was interrupted")
    leave()
    await tick()
    expect(vi.getTimerCount(), "after the end").toBe(0)
    for (const { close } of [sending, silent, stopped, slow]) expect(close).toHaveBeenCalledOnce()
  })
})
