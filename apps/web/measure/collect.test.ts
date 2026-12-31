import { EventEmitter } from "node:events"

import type { Browser } from "@playwright/test"
import { ReportScoring } from "lighthouse/core/scoring.js"
import { defaultSettings } from "lighthouse/core/config/constants.js"
import defaultConfig from "lighthouse/core/config/default-config.js"
import { afterEach, describe, expect, it, vi } from "vitest"

import { buildOtlpPayload, type PageRoute } from "../src/rum/contract.ts"
import { collectSamples, type COLLECTORS } from "./collect.ts"
import { collectRum } from "./collect-rum.ts"
import { currentPlan } from "./current-plan.ts"
import { problemsOf } from "./judge.ts"
import { METRICS, PERFORMANCE } from "./metrics-fixture.ts"
import { surfacePlan } from "./plan.ts"
import { reportOf } from "./report.ts"
import { exactOf, reachesFloor, scoreOf } from "./scores.ts"

const url = "http://127.0.0.1:1/"
const sample = {
  ...{ run: 1, lighthouse: "12.8.2", requestedUrl: url, page: null, sent: 1, refused: 0 },
  ...{ external: [], inline: [], inert: [], missing: [], unmeasured: [], declared: [] },
  documents: [{ frame: null, files: [], asked: [], added: [] }],
  ...{ performance: null, accessibility: null },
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
    collectRum: (
      ...[, id, , theme, profile, signal]: Parameters<(typeof COLLECTORS)["collectRum"]>
    ) => collect(`RUM ${id} (${theme} ${profile})`, signal),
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
    expect([rf1.length, rf2.length, rum.length]).toEqual([6, 4, 6])
    expect(read.map((name) => name.slice(0, 3))).toEqual([
      ...Array.from({ length: 6 }, () => "RF1"),
      ...Array.from({ length: 4 }, () => "RF2"),
      ...Array.from({ length: 6 }, () => "RUM"),
    ])
    // Each in the theme and in the profile of its page.
    expect(read.slice(10)).toEqual([
      "RUM real home en light desktop (light desktop)",
      "RUM real home pt-BR light desktop (light desktop)",
      "RUM real home en dark desktop (dark desktop)",
      "RUM real home pt-BR dark desktop (dark desktop)",
      "RUM real home en light mobile (light mobile)",
      "RUM real home pt-BR light mobile (light mobile)",
    ])
    expect(close).toHaveBeenCalledOnce()
  })

  it("starts no other sample after an interruption, wherever it comes", async () => {
    for (let stopAt = 1; stopAt <= 16; stopAt++) {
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
    expect([rf1.length, rf2.length, rum.length]).toEqual([6, 0, 6])
    expect(read).toHaveLength(12)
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
      ...{ requestedUrl: text, finalUrl: text, error: SECRET },
      ...{ performance: { score: 1, points: 10_000, weight: 100 }, accessibility: null },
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
      "RUM real home en light mobile: the route is not the expected one",
    ]) {
      expect(first).toContain(problem)
    }
    // The samples that failed are missing, and the log says why in known words.
    expect(problems[1]).toHaveLength(16)
    expect(written).toContain("RF2 real home en light: a script has a form that is not one")
    expect(written).toContain("RUM real home en light mobile: it failed for another reason")
  })
})

describe("metrics of each sample of RF1 in the log", () => {
  afterEach(() => vi.restoreAllMocks())
  const SECRET = "SENTINEL-4e92d7"
  const FIVE =
    "FCP 2000.5 ms, score 0.9, weight 10, points 900; LCP 3000.25 ms, score 0.8, weight 25, points 2000; TBT 150 ms, score 0.92, weight 30, points 2760; CLS 0, score 1, weight 25, points 2500; SI 3000 ms, score 1, weight 10, points 1000"
  const WHOLE = `${FIVE}; total 9160 of 10000`
  const NOTHING =
    "FCP unavailable; LCP unavailable; TBT unavailable; CLS unavailable; SI unavailable; total unavailable"

  type Tell = (metrics: typeof METRICS) => void
  type Read = (tell: Tell, run: number) => Promise<unknown>
  const rf1 = (run: number, performance = PERFORMANCE) => ({ ...sample, run, performance, cls: 0 })
  const good: Read = (tell, run) => {
    tell(METRICS)
    return Promise.resolve(rf1(run))
  }
  /** Measures one surface with that reading, and keeps all that is written in its order. */
  const start = (
    read: Read,
    {
      surface = "real",
      control = new AbortController(),
      onWrite = () => {},
    }: {
      surface?: "static" | "real" | "test"
      control?: AbortController
      onWrite?: (text: string) => void
    } = {}
  ) => {
    const written: string[] = []
    for (const name of ["log", "error", "warn"] as const) {
      vi.spyOn(console, name).mockImplementation((value: unknown) => {
        onWrite(String(value))
        written.push(String(value))
      })
    }
    const own = surfacePlan(currentPlan(), surface)
    const names = [1, 2, 3].flatMap((run) => own.rf1.map(({ id }) => `RF1 ${id} run ${run}`))
    const collectors = {
      ...fakes(control).collectors,
      collectRf1: (_: string, run: number, __: string, ___: unknown, tell: Tell = () => {}) =>
        read(tell, run),
    } as unknown as typeof COLLECTORS
    const lines = () => written.filter((text) => text.startsWith("metrics of "))
    return {
      ...{ own, names, written, lines },
      measuring: collectSamples(own, urlOf, control.signal, collectors),
    }
  }

  it("are one line for each, after it was read, on every surface and in the order of the plan", async () => {
    for (const surface of ["static", "real", "test"] as const) {
      const { names, written, lines, measuring } = start(good, { surface })
      await measuring
      expect(names).toHaveLength(6)
      expect(lines()).toEqual(names.map((name) => `metrics of ${name}: ${WHOLE}`))
      expect(written.slice(0, 12)).toEqual(
        names.flatMap((name) => [`measured ${name}`, `metrics of ${name}: ${WHOLE}`])
      )
    }
  })

  it("are there for a refused sample, and never come from the one before", async () => {
    const { names, written, lines, measuring } = start((tell, run) => {
      // Without a result of Lighthouse there is nothing to tell.
      if (run === 3) return Promise.reject(new Error(`net::ERR_FAILED at ${SECRET}`))
      tell(METRICS)
      if (run === 1) return Promise.reject(new SyntaxError(SECRET))
      // This one is refused only once it is read again to be written.
      return Promise.resolve(rf1(run, { ...PERFORMANCE, score: 0.5 }))
    })
    const samples = await measuring
    expect(samples.rf1).toEqual([])
    expect(lines()).toEqual(
      names.map((name) => `metrics of ${name}: ${name.endsWith("3") ? NOTHING : WHOLE}`)
    )
    for (const reason of ["it failed for another reason", "a score contradicts its audits"]) {
      expect(written.filter((text) => text.endsWith(`: ${reason}`)).length).toBeGreaterThan(0)
    }
    expect(written.join("\n")).not.toContain("SENTINEL")
  })

  it("have no total when it is not the one of the sample, which stays as it is", async () => {
    const other = { score: 0.92, points: 9_165, weight: 100 }
    const { names, lines, measuring } = start((tell, run) => {
      tell(METRICS)
      return Promise.resolve(rf1(run, other))
    })
    const samples = await measuring
    expect(samples.rf1.map(({ performance }) => performance)).toEqual(names.map(() => other))
    expect(lines()).toEqual(names.map((name) => `metrics of ${name}: ${FIVE}; total unavailable`))
  })

  it("change neither the samples nor the judgment, and are not in what is written of them", async () => {
    const judged = async (read: Read) => {
      const { own, lines, measuring } = start(read)
      const samples = await measuring
      const bases = { static: "", real: url.slice(0, -1), test: "" }
      const builds = { static: "", real: `1.2.3+${"d".repeat(40)}`, test: "" }
      const problems = problemsOf({ plan: own, bases, builds, ...samples })
      const context = samples.environment
      const report = reportOf({ ...samples, context, plan: own, bases, problems })
      return { lines: lines(), text: JSON.stringify(samples), problems, report }
    }
    const told = await judged(good)
    const silent = await judged((_, run) => Promise.resolve(rf1(run)))
    expect([told.lines.length, silent.lines.length]).toEqual([6, 6])
    expect(silent.lines.every((line) => line.endsWith(NOTHING))).toBe(true)
    expect({ ...told, lines: [] }).toEqual({ ...silent, lines: [] })
    // Below the limit as before, whatever its metrics say.
    for (const run of [1, 2, 3]) {
      expect(told.problems).toContain(
        `RF1 real home en light run ${run}: performance is 0.916 (0.92 in Lighthouse), below 0.95`
      )
    }
    expect(told.text + told.report).not.toMatch(/FCP|LCP|TBT|2000\.5/)
  })

  it("say nothing of a sample that was interrupted, although its data came, and keep the others", async () => {
    // It ends by failing, by itself at the same time, or right before its line.
    for (const end of ["failed", "ended", "written"] as const) {
      const control = new AbortController()
      let count = 0
      const { names, lines, measuring } = start(
        (tell, run) => {
          count += 1
          tell(METRICS)
          if (count === 3 && end !== "written") control.abort("SIGTERM")
          return count === 3 && end === "failed"
            ? Promise.reject(new Error("aborted"))
            : Promise.resolve(rf1(run))
        },
        {
          control,
          onWrite: (text) => {
            if (end === "written" && count === 3 && text.startsWith("measured ")) {
              control.abort("SIGTERM")
            }
          },
        }
      )
      await expect(measuring, end).rejects.toThrow(
        end === "failed" ? "aborted" : "the measurement was interrupted"
      )
      expect(count, end).toBe(3)
      expect(lines(), end).toEqual(names.slice(0, 2).map((name) => `metrics of ${name}: ${WHOLE}`))
    }
  })

  it("do not touch the samples when they cannot be written", async () => {
    const expected = await start(good).measuring
    let asked = 0
    const { written, measuring } = start(good, {
      onWrite: (text) => {
        if (!text.startsWith("metrics of ")) return
        asked += 1
        throw new Error(SECRET)
      },
    })
    expect(await measuring).toEqual(expected)
    expect(asked).toBe(6)
    expect(written.join("\n")).not.toContain("SENTINEL")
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
    /** What the browser says of its device, also before and after. */
    readonly devices?: readonly [object, object]
    /** What the browser answers when it is told to be another device. */
    readonly emulate?: () => Promise<unknown>
  }
  const DESKTOP = {
    ...{ width: 1280, height: 720, scale: 1, touch: false, coarse: false },
    ...{ agent: "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/161.0.0.0 Safari/537.36" },
    ...{ mobile: false, platform: "Linux" },
  }
  const MOBILE = {
    ...{ width: 412, height: 823, scale: 1.75, touch: true, coarse: true },
    ...{ agent: defaultSettings.emulatedUserAgent, mobile: true, platform: "Android" },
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
    /** What the browser is told, in its order. */
    const told: [string, object?][] = []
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
            told.push(["goto"])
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
              devices: opened?.devices ?? [DESKTOP, DESKTOP],
            })),
        }),
      newCDPSession: () =>
        Promise.resolve(
          Object.assign(session, {
            send: async (method: string, values?: object) => {
              if (/^(?:Emulation|Network)\./.test(method)) {
                told.push([method, values])
                await opened?.emulate?.()
              }
              return {
                targetInfo: { browserContextId: "own" },
                frameTree: { frame: shown },
              }
            },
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
    return { browser, close, fulfill, abort, goOn, newContext, work, windows, send, told }
  }
  const tick = async () => {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  }

  const none = {
    ...{ id: "x", requestedUrl: url, theme: "light", profile: "desktop" },
    ...{ sent: 0, refused: 0, build: "", route: "" },
  }
  const one = { ...none, sent: 1, build: said, route: "home_en" }
  /** What is proven when the page sends these ones as it is left. */
  const proofOf = async (messages: readonly Sent[], version?: string | null) => {
    vi.useFakeTimers()
    const visited = page(async () => {
      for (const message of messages) await visited.send(message)
    }, version)
    const proving = collectRum(visited.browser, "x", urlOf(), "light", "desktop", undefined, 2_000)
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
      const proving = collectRum(
        visited.browser,
        "x",
        urlOf(),
        "light",
        "desktop",
        undefined,
        2_000
      )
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
    const proving = collectRum(gone.browser, "x", urlOf(), "light", "desktop", undefined, 2_000)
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
    const proving = collectRum(
      visited.browser,
      "x",
      urlOf(),
      "light",
      "desktop",
      undefined,
      2_000
    ).catch((error: unknown) => (error as Error).message)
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
      const proving = collectRum(
        visited.browser,
        "x",
        urlOf(),
        theme,
        "desktop",
        undefined,
        2_000
      ).catch((error: unknown) => (error as Error).message)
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

  it("is of the device that the browser showed, and not of the one that was asked for", async () => {
    const visit = async (profile: "mobile" | "desktop", opened: Opened = {}) => {
      vi.useFakeTimers()
      const visited = page(() => Promise.resolve(visited.send()), said, opened)
      const end = collectRum(
        ...([visited.browser, "x", urlOf(), "light", profile, undefined, 2_000] as const)
      ).catch((error: unknown) => (error as Error).message)
      await vi.advanceTimersByTimeAsync(2_000)
      const proof = await end
      expect(visited.close).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
      vi.useRealTimers()
      return { proof, told: visited.told, options: visited.newContext.mock.calls[0]?.[0] }
    }
    const both = (device: object): Opened => ({ devices: [device, device] })

    // The one of RF2 is the browser as it comes.
    const desktop = await visit("desktop")
    expect(desktop).toMatchObject({ proof: one, told: [["goto"]] })
    expect(desktop.options).not.toHaveProperty("viewport")
    // The one of RF1 is told by Lighthouse itself, and before anything of the page is asked for.
    const mobile = await visit("mobile", both(MOBILE))
    expect(mobile.proof).toEqual({ ...one, profile: "mobile" })
    expect(mobile.options).toMatchObject({ viewport: null, colorScheme: "light" })
    expect(mobile.told).toEqual([
      [
        "Network.setUserAgentOverride",
        {
          userAgent: defaultSettings.emulatedUserAgent,
          userAgentMetadata: expect.objectContaining({ mobile: true, platform: "Android" }),
        },
      ],
      [
        "Emulation.setDeviceMetricsOverride",
        { width: 412, height: 823, deviceScaleFactor: 1.75, mobile: true },
      ],
      ["Emulation.setTouchEmulationEnabled", { enabled: true }],
      ["goto"],
    ])

    // The profile that it had is told, and the judge refuses it.
    expect((await visit("mobile", both(DESKTOP))).proof).toEqual(one)
    expect((await visit("desktop", both(MOBILE))).proof).toEqual({ ...one, profile: "mobile" })
    // A part of one is none of them, and neither is one that the browser does not tell.
    for (const [device, other] of [
      [MOBILE, DESKTOP],
      [DESKTOP, MOBILE],
    ] as const) {
      for (const key of Object.keys(device) as (keyof typeof device)[]) {
        for (const value of key === "platform" && device === DESKTOP
          ? ["Android"]
          : [other[key], undefined]) {
          const { proof } = await visit("mobile", both({ ...device, [key]: value }))
          expect(proof, `${key} ${String(value)}`).toBe("the browser had no known profile")
        }
      }
    }
    for (const devices of [
      [MOBILE, DESKTOP],
      [DESKTOP, MOBILE],
    ] as const) {
      expect((await visit("mobile", { devices })).proof).toBe("the browser changed its profile")
    }
    // Without the device there is no visit.
    const refused = await visit("mobile", { emulate: () => Promise.reject(new Error("SENTINEL")) })
    expect(refused.proof).toBe("SENTINEL")
    expect(refused.told.map(([method]) => method)).toEqual(["Network.setUserAgentOverride"])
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
        const proving = collectRum(
          visited.browser,
          "x",
          urlOf(),
          "light",
          "desktop",
          undefined,
          2_000
        )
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
    const proving = collectRum(reading.browser, "x", urlOf(), "light", "desktop", undefined, 2_000)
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
    const proving = collectRum(late.browser, "x", urlOf(), "light", "desktop", undefined, 2_000)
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
      const waiting = collectRum(slow.browser, "x", urlOf(), "light", "desktop", undefined, 400)
      await vi.advanceTimersByTimeAsync(399)
      void slow.send({ ...sent, read: new Promise((resolve) => (read = resolve)) })
      await vi.advanceTimersByTimeAsync(100)
      read(undefined)
      await tick()
      expect(await waiting).toEqual(wanted)
    }
    // And one that never can be read is not a good one.
    const lost = page(() => Promise.resolve(lost.send()))
    const waiting = collectRum(lost.browser, "x", urlOf(), "light", "desktop", undefined, 400, 700)
    await vi.advanceTimersByTimeAsync(399)
    void lost.send({ read: new Promise(() => {}) })
    await vi.advanceTimersByTimeAsync(701)
    expect(await waiting).toEqual({ ...one, refused: 1 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not wait for ever for a page that does not answer", async () => {
    vi.useFakeTimers()
    const mute = page(() => new Promise<void>(() => {}))
    const waiting = collectRum(
      mute.browser,
      "x",
      urlOf(),
      "light",
      "desktop",
      undefined,
      60_000,
      700
    )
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
    const interrupted = collectRum(
      stopped.browser,
      "x",
      urlOf(),
      "light",
      "desktop",
      control.signal
    )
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
    const proving = collectRum(visited.browser, "x", urlOf(), "light", "desktop", undefined, 5_000)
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
    const later = collectRum(framed.browser, "x", urlOf(), "light", "desktop", undefined, 5_000)
    await vi.advanceTimersByTimeAsync(2_000)
    await framed.send()
    await vi.advanceTimersByTimeAsync(500)
    expect(await later).toEqual(one)

    const endless = page(() => Promise.resolve())
    const waiting = collectRum(endless.browser, "x", urlOf(), "light", "desktop", undefined, 1_000)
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
    const sent = collectRum(sending.browser, "x", urlOf(), "light", "desktop")
    await vi.advanceTimersByTimeAsync(500)
    expect((await sent).sent).toBe(1)
    expect(vi.getTimerCount(), "sent").toBe(0)

    const silent = page(() => Promise.resolve())
    const waiting = collectRum(silent.browser, "x", urlOf(), "light", "desktop", undefined, 1_000)
    await tick()
    // The limit, and the while in which nothing happens.
    expect(vi.getTimerCount(), "waiting").toBe(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await waiting).sent).toBe(0)
    expect(vi.getTimerCount(), "at the limit").toBe(0)

    const control = new AbortController()
    const stopped = page(() => Promise.resolve())
    const interrupted = collectRum(
      stopped.browser,
      "x",
      urlOf(),
      "light",
      "desktop",
      control.signal
    )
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
    const visiting = collectRum(slow.browser, "x", urlOf(), "light", "desktop", late.signal)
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

// With the weights and the arithmetic of the installed Lighthouse, and not with ones made for a test.
describe("scores of the categories of Lighthouse", () => {
  type Name = "performance" | "accessibility"
  type Scores = [Record<string, number | null>?, Record<string, string>?]
  const refsOf = (name: Name) =>
    (defaultConfig.categories?.[name]?.auditRefs ?? []).filter(({ weight }) => weight > 0)
  /** What the report has once each audit gave its score, which is 1 if a test does not give another. */
  const reportWith = (
    name: Name,
    scores: Readonly<Record<string, number | null>> = {},
    modes: Readonly<Record<string, string>> = {}
  ) => {
    const { auditRefs = [], ...category } = defaultConfig.categories?.[name] ?? { title: name }
    const audits = Object.fromEntries(
      auditRefs.map(({ id }) => [
        id,
        {
          ...{ id, title: id, description: "", score: id in scores ? (scores[id] ?? null) : 1 },
          scoreDisplayMode: (modes[id] ?? "numeric") as "numeric",
        },
      ])
    )
    const scored = ReportScoring.scoreAllCategories({ [name]: { ...category, auditRefs } }, audits)
    const { score = null, auditRefs: refs = [] } = scored[name] ?? {}
    // The IDs have no translation, although the types of the raw report allow one.
    const counted = refs.map(({ id, weight }) => ({ id: String(id), weight }))
    return { category: { score, auditRefs: counted }, audits }
  }
  const read = (name: Name, ...values: Scores) => {
    const { category, audits } = reportWith(name, ...values)
    return scoreOf(name, category, audits)
  }
  /** The five metrics, in the order of their weights in Lighthouse: 10, 25, 30, 25 and 10. */
  const metrics = (...values: (number | null)[]) =>
    Object.fromEntries(refsOf("performance").map(({ id }, index) => [id, values[index] ?? null]))
  /** Only so many audits of each weight apply, and the ones that are named fail. */
  const applying = (counts: Readonly<Record<number, number>>, failed: readonly number[]) => {
    const left: Record<number, number> = { ...counts }
    const wrong = [...failed]
    const own: Record<string, number | null> = {}
    const modes: Record<string, string> = {}
    for (const { id, weight } of refsOf("accessibility")) {
      modes[id] = (left[weight] ?? 0) > 0 ? "binary" : "notApplicable"
      if (modes[id] === "notApplicable") own[id] = null
      else {
        left[weight] = (left[weight] ?? 0) - 1
        const index = wrong.indexOf(weight)
        own[id] = index < 0 ? 1 : 0
        if (index >= 0) wrong.splice(index, 1)
      }
    }
    return [own, modes] as const
  }

  it("have the limits of the installed version", async () => {
    const performance = refsOf("performance")
    expect(performance.map(({ weight }) => weight)).toEqual([10, 25, 30, 25, 10])
    const counted = await Promise.all(
      refsOf("accessibility").map(async ({ id, weight }) => {
        const path = `../node_modules/lighthouse/core/audits/accessibility/${id}.js`
        const { default: audit } = (await import(/* @vite-ignore */ path)) as {
          default: { meta: { scoreDisplayMode?: string } }
        }
        return audit.meta.scoreDisplayMode === "informative" ? 0 : weight
      })
    )
    expect(counted.filter((weight) => weight > 0)).toHaveLength(52)
    expect(counted.reduce((total, weight) => total + weight, 0)).toBe(367)
  })

  it("keep the average that Lighthouse rounds, so that 0.946 does not pass for 0.95", () => {
    // In floating point, the same 9,500 points may be below the limit or not.
    const inFloat = (values: readonly number[]) =>
      refsOf("performance").reduce(
        (total, { weight }, index) => total + weight * (values[index] ?? 0),
        0
      ) / 100
    expect(inFloat([0.99, 1, 0.96, 1, 0.63])).toBe(0.9499999999999998)
    expect(inFloat([0.95, 0.95, 0.95, 0.95, 0.95])).toBe(0.95)
    for (const [values, points, shown, exact, passes] of [
      [[0.94, 0.94, 0.93, 1, 0.88], 9_460, 0.95, 0.946, false],
      [[1, 1, 0.82, 1, 1], 9_460, 0.95, 0.946, false],
      [[0.95, 0.95, 0.95, 0.95, 0.95], 9_500, 0.95, 0.95, true],
      [[0.99, 1, 0.96, 1, 0.63], 9_500, 0.95, 0.95, true],
      [[1, 0.8, 1, 1, 1], 9_500, 0.95, 0.95, true],
      [[1, 1, 0.83, 1, 1], 9_490, 0.95, 0.949, false],
      [[1, 1, 0.8, 1, 1], 9_400, 0.94, 0.94, false],
      [[1, 1, 1, 1, 1], 10_000, 1, 1, true],
      [[0, 0, 0, 0, 0], 0, 0, 0, false],
    ] as const) {
      const told = read("performance", metrics(...values))
      expect(told, values.join()).toEqual({ score: shown, points, weight: 100 })
      if (!told) throw new Error("not measured")
      expect([exactOf(told), reachesFloor(told)], values.join()).toEqual([exact, passes])
    }
  })

  it("only count the audits of accessibility that apply", () => {
    // 175 of 185 is 0.9459, and 133 of 140 is 0.95.
    const low = read("accessibility", ...applying({ 10: 13, 7: 7, 3: 2 }, [10]))
    expect(low).toEqual({ score: 0.95, points: 17_500, weight: 185 })
    expect(low && [exactOf(low), reachesFloor(low)]).toEqual([0.9459, false])
    const exact = read("accessibility", ...applying({ 7: 20 }, [7]))
    expect(exact).toEqual({ score: 0.95, points: 13_300, weight: 140 })
    expect(exact && [exactOf(exact), reachesFloor(exact)]).toEqual([0.95, true])
    // An audit without a weight says nothing, however low it is.
    const [idle] = (defaultConfig.categories?.performance?.auditRefs ?? []).filter(
      ({ weight }) => weight === 0
    )
    if (!idle) throw new Error("every audit has a weight")
    expect(read("performance", { [idle.id]: 0 })).toEqual({ score: 1, points: 10_000, weight: 100 })
  })

  it("are not measured without a score of an audit that counts, or with none that applies", () => {
    expect(read("performance", metrics(1, null, 1, 1, 1))).toBeNull()
    expect(read("accessibility", ...applying({}, []))).toBeNull()
    expect(scoreOf("performance", undefined, {})).toBeNull()
  })

  it("take either side of an exact half, as the arithmetic of Lighthouse does, and nothing else", () => {
    const sides = new Set<number>()
    for (let total = 0; total <= 100; total++) {
      for (let blocking = 0; blocking <= 100; blocking++) {
        const values = metrics(1, total / 100, blocking / 100, 0.93, 0.87)
        const { category } = reportWith("performance", values)
        // Reading refuses the ones that contradict their audits, so none of them does.
        const told = read("performance", values)
        expect(told?.score).toBe(category.score)
        if (told && told.points % 100 === 50) {
          sides.add(Math.round(told.score * 100) - Math.floor(told.points / 100))
        }
      }
    }
    expect([...sides].sort()).toEqual([0, 1])
  })

  it("are refused when the report contradicts its own audits", () => {
    const { category, audits } = reportWith("performance", metrics(1, 1, 0.82, 1, 1))
    const tbt = "total-blocking-time"
    const contradiction = "a score contradicts its audits"
    for (const [name, own, others] of [
      ["another score", { ...category, score: 0.96 }, audits],
      ["more than two places", { ...category, score: 0.946 }, audits],
      ["an audit that is absent", category, { ...audits, [tbt]: undefined }],
      ["an audit without a score", category, { ...audits, [tbt]: { score: null } }],
      ["an audit with more places", category, { ...audits, [tbt]: { score: 0.8234 } }],
      ["an audit above 1", category, { ...audits, [tbt]: { score: 1.82 } }],
      [
        "a metric that does not count",
        { ...category, auditRefs: category.auditRefs.filter(({ id }) => id !== tbt), score: 1 },
        audits,
      ],
    ] as const) {
      expect(() => scoreOf("performance", own as never, others as never), name).toThrow(
        contradiction
      )
    }
  })
})
