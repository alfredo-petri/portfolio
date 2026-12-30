import type { Browser, Request } from "@playwright/test"

import {
  MAX_BODY_BYTES,
  type OtlpPayload,
  validateRumPayload,
} from "../../rum-gateway/src/rum/contract.ts"
import { parseBuildMeta, RUM_ENDPOINT, type RumBuildMeta } from "../src/rum/contract.ts"
import { type Deadline, deadlineIn, untilAborted } from "./deadline.ts"
import { MeasurementError } from "./failures.ts"
import { activityOf } from "./ready.ts"
import type { RumProof } from "./samples.ts"

const SEND_TIMEOUT_MS = 10_000

/** What the browser was about to send, before anything answers it. */
interface Message {
  /** The whole address, with an empty query too, which the endpoint also refuses. */
  readonly url: string
  readonly type: string | undefined
  /** The browser may leave it out. */
  readonly from: string | undefined
  readonly body: Buffer | null
}
const messageOf = async (request: Request): Promise<Message> => {
  const headers = await request.allHeaders()
  return {
    url: request.url(),
    type: headers["content-type"],
    from: headers.origin,
    body: request.postDataBuffer(),
  }
}

const routesOf = ({ resourceSpans }: OtlpPayload): Set<string> =>
  new Set(
    resourceSpans
      .flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans))
      .flatMap(({ attributes }) => attributes)
      .flatMap(({ key, value }) =>
        key === "page.route" && "stringValue" in value ? [value.stringValue] : []
      )
  )

/**
 * The route of a message that the endpoint accepts from this page, or nothing for any other. The
 * contract of the content is the one of the gateway, and says that every part of it is of this build.
 */
const routeOf = (
  message: Message | undefined,
  origin: string,
  build: RumBuildMeta | undefined
): string | undefined => {
  if (!message?.body || !build) return undefined
  const { url, type, from, body } = message
  const sent =
    url === origin + RUM_ENDPOINT &&
    type === "application/json" &&
    (from === undefined || from === origin) &&
    body.byteLength <= MAX_BODY_BYTES
  if (!sent) return undefined
  const result = validateRumPayload(body, {
    deploymentEnvironment: "measurement",
    acceptedVersionPairs: [build],
  })
  // The gateway replaces the environment that a message says, but the browser may never say one.
  if (!result.ok || result.replaced) return undefined
  const [route, ...others] = routesOf(result.payload)
  return others.length === 0 ? route : undefined
}

/**
 * Proves that the RUM started: its tag may be there and do nothing. The page is opened apart from the
 * samples and told that it is being left, and what it sends to the endpoint is answered here, so it
 * arrives at no server: this says nothing of the gateway. The visit ends once the page sent a message
 * that the endpoint accepts and then nothing else for a while, or at the limit. Of the messages, only
 * the build and the route of the good ones and how many there were of each kind are kept.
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
    const messages: (Message | undefined)[] = []
    const activity = activityOf()
    await context.route("**/*", async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname !== RUM_ENDPOINT) return route.continue()
      // Anything else is not a message, and does not end the wait for one.
      if (request.method() === "POST") {
        messages.push(await messageOf(request).catch(() => undefined))
        activity.changed()
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" })
    })
    const page = await context.newPage()
    await page.goto(requestedUrl, { waitUntil: "load" })
    const said = await page.evaluate(() => {
      const version = document.querySelector('meta[name="version"]')?.getAttribute("content")
      window.dispatchEvent(new Event("pagehide"))
      return version ?? null
    })
    // The visit may still get here once it was interrupted, and nobody would end this wait.
    if (ended) throw new MeasurementError("the measurement was interrupted")
    const build = parseBuildMeta(said)
    const routes = () => messages.map((message) => routeOf(message, origin, build))
    waiting = deadlineIn(timeout)
    do await activity.quiet(waiting)
    while (!waiting.expired() && !routes().some((route) => route !== undefined))

    const all = routes()
    const good = all.filter((route) => route !== undefined)
    const [route = "", ...others] = new Set(good)
    return {
      id,
      requestedUrl,
      sent: good.length,
      refused: all.length - good.length,
      build: build && good.length > 0 ? `${build.serviceVersion}+${build.vcsRevision}` : "",
      route: others.length === 0 ? route : "",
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
