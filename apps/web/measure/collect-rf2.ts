import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"

import type { Browser, Page, Request, Response } from "@playwright/test"

import { readPageState } from "./page-state.ts"
import type { Theme } from "./plan.ts"
import type { InlineScript, Rf2Sample, ScriptBytes } from "./samples.ts"
import { runsAs, type ScriptTag, staticImportsOf } from "./scripts.ts"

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
    else tags.push({ ...tag, url: new URL(source, location.href).href })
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
      return value ? [new URL(value, location.href).href] : []
    })
  )
  return { inline, tags, modules }
}

const isJavaScript = (response: Response): boolean =>
  response.ok() &&
  runsAs({
    type: response.headers()["content-type"]?.split(";")[0] ?? " ",
    language: null,
    nomodule: false,
  }) === "classic"

/** The scripts of a context, since before its first page. */
const watchScripts = (page: Page) => {
  const received = new Map<Request, { url: string; body: Promise<Buffer | undefined> }>()
  const pending = new Set<Request>()
  let asked = 0
  let wake = () => {}
  const isScript = (request: Request) => request.resourceType() === "script"
  const finish = (request: Request) => {
    if (pending.delete(request)) wake()
  }
  page.context().on("request", (request) => {
    if (!isScript(request)) return
    asked += 1
    pending.add(request)
  })
  page.context().on("response", (response) => {
    const request = response.request()
    if (!isScript(request) || !isJavaScript(response)) return
    received.set(request, {
      url: response.url(),
      body: response.body().catch(() => undefined),
    })
  })
  page.context().on("requestfinished", finish)
  page.context().on("requestfailed", finish)
  return {
    asked: () => asked,
    /** Ends when no script is on its way, or at the limit. */
    settled: async (limit: AbortSignal): Promise<void> => {
      while (pending.size > 0 && !limit.aborted) {
        await new Promise<void>((resolve) => {
          wake = resolve
          limit.addEventListener("abort", () => resolve(), { once: true })
        })
      }
    },
    bodies: async () =>
      (
        await Promise.all(
          [...received.values()].map(async ({ url, body }) => ({ url, body: await body }))
        )
      ).flatMap(({ url, body }) => (body === undefined ? [] : [{ url, body }])),
  }
}

/** The scripts that have to be there: the declared ones and, for each one, what it imports. */
const missingOf = (
  declared: readonly string[],
  received: readonly { url: string; body: Buffer }[]
): string[] => {
  const bodies = new Map(received.map(({ url, body }) => [url, body]))
  const seen = new Set<string>()
  const visit = (url: string) => {
    if (seen.has(url)) return
    seen.add(url)
    const body = bodies.get(url)
    if (body) staticImportsOf(body.toString("utf8"), url).forEach(visit)
  }
  declared.forEach(visit)
  return [...seen].filter((url) => !bodies.has(url))
}

/**
 * Loads the page once in a new context and keeps the bodies that the browser received since before
 * the navigation. It ends when the page is ready, which an idle network does not say: the planned
 * islands started, every declared script and import arrived, and a frame later the page had asked for
 * nothing else. Otherwise the sample says what is missing. Nothing is asked for again.
 */
export const collectRf2 = async (
  browser: Browser,
  id: string,
  requestedUrl: string,
  theme: Theme,
  islands: readonly string[],
  timeout = START_TIMEOUT_MS
): Promise<Rf2Sample> => {
  const context = await browser.newContext({
    colorScheme: theme,
    ignoreHTTPSErrors: true,
    // Its requests would not be seen.
    serviceWorkers: "block",
  })
  try {
    const page = await context.newPage()
    const scripts = watchScripts(page)
    const response = await page.goto(requestedUrl, { waitUntil: "load", timeout })
    if (!response) throw new Error(`${requestedUrl} had no response`)
    const declared = await page.evaluate(declaredScriptsOf, await response.text())
    const needed = [
      ...declared.tags.flatMap((tag) => (runsAs(tag) === null ? [] : [tag.url])),
      ...declared.modules,
    ]

    const limit = AbortSignal.timeout(timeout)
    for (let asked = -1; asked !== scripts.asked() && !limit.aborted; ) {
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
          { timeout }
        )
        .catch(() => undefined)
      await scripts.settled(limit)
      // One more frame and task, in which a component that has just started asks for more.
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve)))
      )
      await page.waitForLoadState("networkidle", { timeout }).catch(() => undefined)
      await scripts.settled(limit)
    }

    const state = await page.evaluate(readPageState)
    const received = await scripts.bodies()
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
      missing: missingOf(needed, received).map(nameOf).sort(),
      page: state,
    }
  } finally {
    await context.close()
  }
}
