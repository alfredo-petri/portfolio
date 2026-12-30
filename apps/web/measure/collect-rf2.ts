import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"

import type { Browser } from "@playwright/test"

import { deadlineIn } from "./deadline.ts"
import { readPageState } from "./page-state.ts"
import type { Theme } from "./plan.ts"
import type { InlineScript, Rf2Sample, ScriptBytes } from "./samples.ts"
import { runsAs, type ScriptTag, staticImportsOf } from "./scripts.ts"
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

/**
 * Loads the page once in a new context and keeps the bodies that the browser received since before
 * the navigation. It ends when the page is ready, which an idle network does not say: the planned
 * islands started, every declared script and import arrived, and a frame later the page had asked for
 * nothing else. Otherwise, at the limit, the sample says what is missing: also a script that nobody
 * declared and that the page asked for in vain. Nothing is asked for again.
 */
export const collectRf2 = async (
  browser: Browser,
  id: string,
  requestedUrl: string,
  theme: Theme,
  islands: readonly string[],
  timeout = START_TIMEOUT_MS
): Promise<Rf2Sample> => {
  const deadline = deadlineIn(timeout)
  // The last tenth is left to read what there is, so that a page that is not ready can be described.
  const ready = deadlineIn(timeout * 0.9)
  const context = await browser.newContext({
    colorScheme: theme,
    ignoreHTTPSErrors: true,
    // Its requests would not be seen.
    serviceWorkers: "block",
  })
  try {
    const page = await context.newPage()
    const scripts = watchScripts(context)
    const response = await page.goto(requestedUrl, { waitUntil: "load", timeout: deadline.left() })
    const html = response && (await deadline.within(response.text()))
    const declared = html && (await deadline.within(page.evaluate(declaredScriptsOf, html)))
    if (!declared) throw new Error(`${requestedUrl} had no response in time`)
    const needed = [
      ...declared.tags.flatMap((tag) => (runsAs(tag) === null ? [] : [tag.url])),
      ...declared.modules,
      ...declared.inline.flatMap(({ text, ...tag }) =>
        runsAs(tag) === "module" ? staticImportsOf(text, declared.base) : []
      ),
    ]

    for (let asked = -1; asked !== scripts.asked() && !ready.expired(); ) {
      asked = scripts.asked()
      await page
        .waitForFunction(
          (names) => {
            const found = [...document.querySelectorAll("astro-island")]
            return (
              found.length === names.length && found.every((island) => !island.hasAttribute("ssr"))
            )
          },
          islands,
          { timeout: ready.left() }
        )
        .catch(() => undefined)
      await scripts.settled(ready)
      // One more frame and task, in which a component that has just started asks for more.
      await ready.within(
        page.evaluate(
          () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve)))
        )
      )
      await page.waitForLoadState("networkidle", { timeout: ready.left() }).catch(() => undefined)
      await scripts.settled(ready)
    }

    const { received, unfinished } = await scripts.collected(deadline)
    const state = (await deadline.within(page.evaluate(readPageState))) ?? null
    const { origin } = new URL(requestedUrl)
    const nameOf = (url: string) => (url.startsWith(`${origin}/`) ? url.slice(origin.length) : url)
    const inline = declared.inline.map(({ position, text, ...tag }) => ({
      runs: runsAs(tag),
      script: {
        position,
        type: runsAs(tag) ?? tag.type ?? "",
        ...measured(Buffer.from(text)),
      } satisfies InlineScript,
    }))
    return {
      id,
      requestedUrl,
      external: received
        .map(({ url, body }) => ({ name: nameOf(url), ...measured(body) }))
        .sort((left, right) => left.name.localeCompare(right.name)),
      inline: inline.flatMap(({ runs, script }) => (runs === null ? [] : [script])),
      inert: inline.flatMap(({ runs, script }) => (runs === null ? [script] : [])),
      missing: [...new Set([...missingOf(needed, received), ...unfinished])].map(nameOf).sort(),
      page: state,
    }
  } finally {
    ready.stop()
    deadline.stop()
    await context.close()
  }
}
