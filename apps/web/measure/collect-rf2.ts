import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"

import type { Browser } from "@playwright/test"

import { deadlineIn, untilAborted } from "./deadline.ts"
import { readPageState } from "./page-state.ts"
import type { Theme } from "./plan.ts"
import type { AddedScript, InlineScript, Rf2Sample, ScriptBytes } from "./samples.ts"
import { runsAs, type ScriptTag, staticImportsOf } from "./scripts.ts"
import { executionsOf, watchExecution } from "./watch-execution.ts"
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
    else tags.push({ ...tag, url: new URL(source, parsed.baseURI).href })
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
      return value ? [new URL(value, parsed.baseURI).href] : []
    })
  )
  return { inline, tags, modules, base: parsed.baseURI }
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

const nameOf = (origin: string, address: string): string =>
  address.startsWith(`${origin}/`) ? address.slice(origin.length) : address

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
    const html = response && (await deadline.within(response.text()))
    const declared = html && (await deadline.within(execution.evaluate(declaredScriptsOf, html)))
    if (!declared) throw new Error(`${requestedUrl} had no response in time`)
    const needed = [
      ...declared.tags.flatMap((tag) => (runsAs(tag) === null ? [] : [tag.url])),
      ...declared.modules,
      ...declared.inline.flatMap(({ text, ...tag }) =>
        runsAs(tag) === "module" ? staticImportsOf(text, declared.base) : []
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

    const { received, unfinished } = await scripts.collected(deadline)
    const state = (await deadline.within(execution.evaluate(readPageState))) ?? null
    const { origin } = new URL(requestedUrl)
    const executed = await execution.executed(deadline)
    const unmeasured = (await deadline.within(execution.workers())) ?? ["process"]
    const written = declared.inline.flatMap(({ text, ...tag }, index) =>
      runsAs(tag) === null ? [] : [{ text, index }]
    )
    const executions = executionsOf(
      executed,
      scripts.has,
      written.map(({ text }) => text)
    )
    const inline = declared.inline.map(({ position, text, ...tag }, index) => ({
      runs: runsAs(tag),
      script: {
        position,
        type: runsAs(tag) ?? tag.type ?? "",
        runs: executions.written[written.findIndex((entry) => entry.index === index)] ?? 0,
        ...measured(Buffer.from(text)),
      } satisfies InlineScript,
    }))
    // Its address may have what the page wrote in it, and the report must not.
    const unread = executions.added.some(({ text }) => text === undefined)
    return {
      id,
      requestedUrl,
      external: received
        .map(({ url, addresses, body }) => ({
          name: nameOf(origin, url),
          runs: executions.ofFile(addresses),
          ...measured(body),
        }))
        .sort((left, right) => left.name.localeCompare(right.name)),
      inline: inline.flatMap(({ runs, script }) => (runs === null ? [] : [script])),
      added: executions.added
        .flatMap(({ module, text }): AddedScript[] =>
          text === undefined
            ? []
            : [{ type: module ? "module" : "classic", ...measured(Buffer.from(text)) }]
        )
        .sort((left, right) => left.sha256.localeCompare(right.sha256)),
      inert: inline.flatMap(({ runs, script }) => (runs === null ? [script] : [])),
      missing: [
        ...new Set([
          ...[...missingOf(needed, received), ...unfinished].map((url) => nameOf(origin, url)),
          ...(unread ? ["a script added by the page"] : []),
        ]),
      ].sort(),
      unmeasured,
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
