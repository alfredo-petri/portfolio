import type { Browser, Request } from "@playwright/test"

import { RUM_ENDPOINT } from "../src/rum/contract.ts"
import { type Deadline, deadlineIn, untilAborted } from "./deadline.ts"
import { MeasurementError } from "./failures.ts"
import type { RumProof } from "./samples.ts"

const SEND_TIMEOUT_MS = 10_000

const at = (value: unknown, ...path: readonly (string | number)[]): unknown =>
  path.reduce<unknown>(
    (found, key) =>
      typeof found === "object" && found !== null
        ? (Reflect.get(found, key) as unknown)
        : undefined,
    value
  )
const attribute = (attributes: unknown, key: string): string => {
  const list = Array.isArray(attributes) ? (attributes as unknown[]) : []
  const value = at(
    list.find((entry) => at(entry, "key") === key),
    "value",
    "stringValue"
  )
  return typeof value === "string" ? value : ""
}

/** What was sent, or nothing when it is not JSON, which then has no build or route to say. */
const sentBy = (request: Request): unknown => {
  try {
    return JSON.parse(request.postData() ?? "") as unknown
  } catch {
    return undefined
  }
}

/**
 * Proves that the RUM started: its tag may be there and do nothing. The page is opened apart from the
 * samples and told that it is being left, and what it sends is answered here, so nothing arrives at any
 * server. Only the build and the route that it says are kept.
 */
export const collectRum = async (
  browser: Browser,
  id: string,
  requestedUrl: string,
  signal?: AbortSignal,
  timeout = SEND_TIMEOUT_MS
): Promise<RumProof> => {
  const { origin } = new URL(requestedUrl)
  const context = await browser.newContext({ ignoreHTTPSErrors: true })
  let ended = false
  let waiting: Deadline | undefined
  const visit = async (): Promise<RumProof> => {
    const sent: unknown[] = []
    let answered = () => {}
    const first = new Promise<void>((resolve) => (answered = resolve))
    await context.route("**/*", async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname !== RUM_ENDPOINT) return route.continue()
      if (request.method() === "POST") sent.push(sentBy(request))
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" })
      answered()
    })
    const page = await context.newPage()
    await page.goto(requestedUrl, { waitUntil: "load" })
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")))
    // The visit may still get here once it was interrupted, and nobody would end this wait.
    if (ended) throw new MeasurementError("the measurement was interrupted")
    waiting = deadlineIn(timeout)
    await waiting.within(first)
    const resource = at(sent[0], "resourceSpans", 0)
    const about = at(resource, "resource", "attributes")
    const span = at(resource, "scopeSpans", 0, "spans", 0, "attributes")
    return {
      id,
      requestedUrl,
      sent: sent.length,
      build: `${attribute(about, "service.version")}+${attribute(about, "vcs.revision")}`,
      route: attribute(span, "page.route"),
    }
  }
  try {
    return await untilAborted(signal, visit())
  } finally {
    ended = true
    waiting?.stop()
    await context.close()
  }
}
