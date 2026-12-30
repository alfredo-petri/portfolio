import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"

import type { Browser, Response } from "@playwright/test"

import { readPageState } from "./page-state.ts"
import type { Theme } from "./plan.ts"
import type { InlineScript, Rf2Sample, ScriptBytes } from "./samples.ts"

const measured = (body: Buffer): ScriptBytes => ({
  bytes: body.byteLength,
  gzip: gzipSync(body).byteLength,
  sha256: createHash("sha256").update(body).digest("hex"),
})

const RUNS_AS: Readonly<Record<string, string>> = {
  "": "classic",
  "text/javascript": "classic",
  "application/javascript": "classic",
  module: "module",
}

/** The scripts inside a document, by their place among all of them. Runs in the page. */
function inlineScriptsOf(html: string): { position: number; type: string; text: string }[] {
  const scripts = [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("script")]
  return scripts.flatMap((script, position) =>
    script.hasAttribute("src")
      ? []
      : [{ position, type: script.type.trim().toLowerCase(), text: script.text }]
  )
}

/**
 * Loads the page once in a new context and keeps the bodies that the browser received since before
 * the navigation, until the islands started and nothing else arrived. Nothing is asked for again.
 */
export const collectRf2 = async (
  browser: Browser,
  id: string,
  requestedUrl: string,
  theme: Theme
): Promise<Rf2Sample> => {
  const context = await browser.newContext({
    colorScheme: theme,
    ignoreHTTPSErrors: true,
    // Its requests would not be seen.
    serviceWorkers: "block",
  })
  try {
    const page = await context.newPage()
    const scripts: Promise<{ name: string; body: Buffer }>[] = []
    context.on("response", (response: Response) => {
      if (response.request().resourceType() !== "script") return
      const { origin, pathname, search } = new URL(response.url())
      const name = origin === new URL(requestedUrl).origin ? pathname + search : response.url()
      scripts.push(response.body().then((body) => ({ name, body })))
    })
    const response = await page.goto(requestedUrl, { waitUntil: "load" })
    if (!response) throw new Error(`${requestedUrl} had no response`)
    const html = await response.text()
    await page.waitForFunction(() => document.querySelector("astro-island[ssr]") === null)
    await page.waitForLoadState("networkidle")
    const state = await page.evaluate(readPageState)

    const inline = (await page.evaluate(inlineScriptsOf, html)).map(
      ({ position, type, text }): InlineScript => ({
        position,
        type: RUNS_AS[type] ?? type,
        ...measured(Buffer.from(text)),
      })
    )
    const runs = ({ type }: InlineScript) => type === "classic" || type === "module"
    const external = await Promise.all(scripts)
    return {
      id,
      requestedUrl,
      external: external
        .map(({ name, body }) => ({ name, ...measured(body) }))
        .sort((left, right) => left.name.localeCompare(right.name)),
      inline: inline.filter(runs),
      inert: inline.filter((script) => !runs(script)),
      page: state,
    }
  } finally {
    await context.close()
  }
}
