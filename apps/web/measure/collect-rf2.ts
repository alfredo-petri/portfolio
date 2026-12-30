import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"

import type { Browser } from "@playwright/test"

import { deadlineIn, untilAborted } from "./deadline.ts"
import { MeasurementError } from "./failures.ts"
import { readPageState } from "./page-state.ts"
import type { Theme } from "./plan.ts"
import type { AddedScript, InlineScript, Rf2Sample, ScriptBytes, Unmeasured } from "./samples.ts"
import { inertType, publicName } from "./script-names.ts"
import { isFile, offsetOf, originsOf, parsedText, runsOf } from "./script-origins.ts"
import { runsAs, type ScriptTag, staticImportsOf } from "./scripts.ts"
import { watchExecution } from "./watch-execution.ts"
import { missingOf, watchScripts } from "./watch-scripts.ts"

const START_TIMEOUT_MS = 30_000

const measured = (body: Buffer): ScriptBytes => ({
  bytes: body.byteLength,
  gzip: gzipSync(body).byteLength,
  sha256: createHash("sha256").update(body).digest("hex"),
})

interface Declared {
  /** The scripts inside the document, by their place among all of them. */
  readonly inline: readonly (ScriptTag & { readonly position: number; readonly text: string })[]
  readonly tags: readonly (ScriptTag & { readonly url: string })[]
  /** What the islands and the preloads name. */
  readonly modules: readonly string[]
  /** Where the relative addresses of the document start. */
  readonly base: string
}

/** What the received document asks for. Runs in the page, so it uses nothing outside its body. */
function declaredScriptsOf(html: string): Declared {
  const parsed = new DOMParser().parseFromString(html, "text/html")
  // One that is not valid stays as it is written, and is found nowhere.
  const addressOf = (value: string) =>
    URL.canParse(value, parsed.baseURI) ? new URL(value, parsed.baseURI).href : value
  const inline: (ScriptTag & { position: number; text: string })[] = []
  const tags: (ScriptTag & { url: string })[] = []
  // The browser that runs scripts does not read what is in a noscript.
  const scripts = [...parsed.querySelectorAll("script")].filter(
    (script) => script.closest("noscript") === null
  )
  scripts.forEach((script, position) => {
    const tag = {
      type: script.getAttribute("type"),
      language: script.getAttribute("language"),
      nomodule: script.hasAttribute("nomodule"),
    }
    const source = script.getAttribute("src")
    if (source === null) inline.push({ ...tag, position, text: script.textContent })
    else tags.push({ ...tag, url: addressOf(source) })
  })
  const attributes = [
    ["astro-island", "component-url"],
    ["astro-island", "renderer-url"],
    ["astro-island", "before-hydration-url"],
    ['link[rel="modulepreload"]', "href"],
  ] as const
  const modules = attributes.flatMap(([selector, name]) =>
    [...parsed.querySelectorAll(selector)].flatMap((element) => {
      const value = element.getAttribute(name)
      return value ? [addressOf(value)] : []
    })
  )
  return { inline, tags, modules, base: parsed.baseURI }
}

/**
 * Which script of the document starts at each place, by its position among all of them, or -1. The
 * browser reads the document only up to there: the last script is then the open one. Runs in the page.
 */
function scriptsAt(html: string, offsets: readonly number[]): number[] {
  return offsets.map((offset) => {
    const parsed = new DOMParser().parseFromString(html.slice(0, offset), "text/html")
    const scripts = [...parsed.querySelectorAll("script")].filter(
      (script) => script.closest("noscript") === null
    )
    return scripts.at(-1)?.textContent === "" ? scripts.length - 1 : -1
  })
}

/** Ends when the planned islands started, or at the limit. Runs in the page. */
function islandsStarted(names: readonly string[], limit: number): Promise<void> {
  const end = performance.now() + limit
  return new Promise((resolve) => {
    const check = () => {
      const found = [...document.querySelectorAll("astro-island")]
      const started =
        found.length === names.length && found.every((island) => !island.hasAttribute("ssr"))
      if (started || performance.now() > end) resolve()
      else requestAnimationFrame(check)
    }
    check()
  })
}

/** One more frame and task, in which a component that has just started asks for more. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)))
}

/**
 * Loads the page once in a new context and keeps the bodies that the browser received since before
 * the navigation. It ends when the page is ready, which an idle network does not say: the planned
 * islands started, every declared script and import arrived, and a frame later the page had asked for
 * nothing else. What ran without a file or a place in the document is in `added`, also when it was
 * already gone by then. Otherwise, at the limit, the sample says what is missing: also a script that
 * nobody declared and that the page asked for in vain. Nothing is asked for again.
 */
export const collectRf2 = async (
  browser: Browser,
  id: string,
  requestedUrl: string,
  theme: Theme,
  islands: readonly string[],
  timeout = START_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<Rf2Sample> => {
  const deadline = deadlineIn(timeout)
  // The last tenth is left to read what there is, so that a page that is not ready can be described.
  const ready = deadlineIn(timeout * 0.9)
  const context = await browser.newContext({ colorScheme: theme, ignoreHTTPSErrors: true })
  const load = async (): Promise<Rf2Sample> => {
    const page = await context.newPage()
    const scripts = watchScripts(context)
    const execution = await watchExecution(page)
    const response = await page.goto(requestedUrl, { waitUntil: "load", timeout: deadline.left() })
    const text = response && (await deadline.within(response.text()))
    const html = text && parsedText(text)
    const declared = html && (await deadline.within(execution.evaluate(declaredScriptsOf, html)))
    if (!declared) throw new MeasurementError("the page had no response in time")
    const tags = declared.tags.flatMap(({ url, ...tag }) => {
      const kind = runsAs(tag)
      return kind === null ? [] : [{ address: url, module: kind === "module" }]
    })
    const modules = [
      ...declared.modules,
      ...declared.inline.flatMap(({ text: source, ...tag }) =>
        runsAs(tag) === "module" ? staticImportsOf(source, declared.base) : []
      ),
    ]

    const seen = () => `${scripts.asked()} ${execution.count()}`
    for (let before = ""; before !== seen() && !ready.expired(); ) {
      before = seen()
      await ready
        .within(execution.evaluate(islandsStarted, islands, ready.left()))
        .catch(() => undefined)
      await scripts.settled(ready)
      await ready.within(execution.evaluate(nextFrame))
      await page.waitForLoadState("networkidle", { timeout: ready.left() }).catch(() => undefined)
      await scripts.settled(ready)
    }

    const { received, unfinished } = await scripts.collected(deadline, execution.received)
    const state = (await deadline.within(execution.evaluate(readPageState))) ?? null
    const { origin } = new URL(requestedUrl)
    const workers = (await deadline.within(execution.workers())) ?? (["process"] as const)
    const failed = execution.failed()
    const entered = await execution.executed(deadline)
    const offsets = entered.map(({ main, address, line, column }) =>
      main && isFile(address) && !scripts.has(address) ? (offsetOf(html, line, column) ?? 0) : 0
    )
    const places = (await deadline.within(execution.evaluate(scriptsAt, html, offsets))) ?? []
    const written = declared.inline.filter((tag) => runsAs(tag) !== null)
    // The browser begins a module only once everything that it imports has ended well.
    const started = await Promise.all(
      entered.map(async ({ module, main, times, text: source, address, context: world }) => {
        if (!module || times === 0 || source === undefined) return true
        const file = received.find(({ addresses }) => addresses.includes(address))
        const base =
          file?.url ?? (main && !/^(?:data|blob):/i.test(address) ? declared.base : address)
        const ended = await Promise.all(
          staticImportsOf(source, base).map((needed) => execution.ended(world, needed, deadline))
        )
        return ended.every(Boolean)
      })
    )
    const { files, added, untraced, idle, runsAt } = originsOf({
      executed: entered.map((script, index) => ({
        ...script,
        times: started[index] ? script.times : 0,
        place: places[index],
      })),
      received,
      asked: scripts.has,
      written,
    })
    const missing = missingOf(tags, modules, [
      ...files,
      ...added.map(({ address, module, text: source = "" }) => ({
        addresses: [address],
        url: address,
        text: source,
        runs: runsOf(module, 1),
      })),
    ])
    const inlineOf = ({
      position,
      text: source,
      ...tag
    }: Declared["inline"][number]): InlineScript => ({
      position,
      type: runsAs(tag) ?? inertType(tag.type),
      runs: runsAt(position),
      ...measured(Buffer.from(source)),
    })
    return {
      id,
      requestedUrl,
      external: files
        .map(({ url, received: times, runs, body }) => ({
          name: publicName(origin, url),
          received: times,
          runs,
          ...measured(body),
        }))
        .sort(
          (left, right) =>
            left.name.localeCompare(right.name) || left.sha256.localeCompare(right.sha256)
        ),
      inline: written.map(inlineOf),
      added: added
        .map(
          ({ module, text: source = "" }): AddedScript => ({
            type: module ? "module" : "classic",
            ...measured(Buffer.from(source)),
          })
        )
        .sort((left, right) => left.sha256.localeCompare(right.sha256)),
      inert: declared.inline.filter((tag) => runsAs(tag) === null).map(inlineOf),
      missing: [
        ...new Set([...missing, ...unfinished].map((address) => publicName(origin, address))),
      ].sort(),
      unmeasured: [
        ...workers,
        ...(untraced > 0 ? (["untraced"] as const) : []),
        ...(idle > 0 ? (["idle"] as const) : []),
        ...(failed ? (["error"] as const) : []),
      ] satisfies Unmeasured[],
      page: state,
    }
  }
  try {
    return await untilAborted(signal, load())
  } finally {
    ready.stop()
    deadline.stop()
    await context.close()
  }
}
