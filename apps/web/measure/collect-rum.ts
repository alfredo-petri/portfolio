import type { Browser, Page, Request } from "@playwright/test"

import {
  MAX_BODY_BYTES,
  type OtlpPayload,
  validateRumPayload,
} from "../../rum-gateway/src/rum/contract.ts"
import { parseBuildMeta, RUM_ENDPOINT, type RumBuildMeta } from "../src/rum/contract.ts"
import { type Deadline, deadlineIn, untilAborted } from "./deadline.ts"
import { type Device, profileOf, screenOf, toBePhone } from "./device.ts"
import { MeasurementError } from "./failures.ts"
import type { Profile, Theme } from "./plan.ts"
import { activityOf } from "./ready.ts"
import type { RumProof } from "./samples.ts"
import { watchWorkers } from "./watch-workers.ts"

/** Each wait has a limit of its own: for the page to load, for it to answer and for its messages. */
const LOAD_TIMEOUT_MS = 30_000
const ANSWER_TIMEOUT_MS = 10_000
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
/** Whether the page of the visit asks, and not a frame of it, another window or a worker without one. */
const isOf = (page: Page, request: Request): boolean => {
  try {
    return !request.serviceWorker() && request.frame() === page.mainFrame()
  } catch {
    // It has no frame that anybody knows.
    return false
  }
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
/** As the gateway reads it: a parameter, such as the charset, does not make it another type. */
const isJson = (type: string | undefined): boolean =>
  type?.split(";")[0]?.trim().toLowerCase() === "application/json"

/** The only methods that change nothing in a server. */
const READS: readonly string[] = ["GET", "HEAD"]
/** What asked for something else than a read, from the moment in which it did. */
interface Write {
  readonly own: boolean
  /** Nothing until it is read, and for what is not for the endpoint. */
  message: Message | undefined
  read: Promise<void>
}

/**
 * What the page of the visit shows from now on, as the browser tells it: each document, also one that
 * needs no request, and each address that a document takes without another one.
 */
const watchDocument = async (page: Page) => {
  const session = await page.context().newCDPSession(page)
  const documents: string[] = []
  const addresses: string[] = []
  let main = ""
  session.on("Page.frameNavigated", ({ frame }) => {
    if (frame.parentId) return
    main = frame.id
    documents.push(frame.loaderId)
    addresses.push(frame.url + (frame.urlFragment ?? ""))
  })
  session.on("Page.navigatedWithinDocument", ({ frameId, url }) => {
    if (frameId === main) addresses.push(url)
  })
  await session.send("Page.enable")
  return async () => {
    // Whatever happened before this question comes before its answer.
    const { frame } = (await session.send("Page.getFrameTree")).frameTree
    return {
      isSingle: documents.length === 1 && documents[0] === frame.loaderId,
      addresses: [...addresses, frame.url + (frame.urlFragment ?? "")],
    }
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
    isJson(type) &&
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
 * samples and told that it is being left, and what it sends to the endpoint is answered here: this says
 * nothing of the gateway. The visit ends once the page sent a message that the endpoint accepts and then
 * nothing else for a while, or at the limit. Of the messages, only the build and the route of the good
 * ones and how many there were of each kind are kept.
 *
 * Only the page itself proves it, with the document that its address answers by itself. A good message of
 * a frame or of another window is answered and says nothing. With a worker, with a window that closed or
 * once the page tried to go to another document, nobody can say who sent what, so there is no proof.
 *
 * The theme is asked for before the page opens, and the proof tells the one that the page had right before
 * and right after it was told that it was left. What it had when the client started is not known.
 *
 * The phone is the one of RF1, set before anything is asked for. The proof tells the profile that the browser
 * showed at those same two moments. This is a visit of its own, and not the navigation that Lighthouse measured.
 *
 * Nobody uses the page in this visit, so it has nothing to do but read. Any other request that the visit
 * intercepts is stopped before it leaves, because nothing would stop it again where the server sends it on,
 * and refuses the page, whoever makes it. It does not intercept all of them: what a shared worker, a window
 * that closes or a document that really leaves sends may arrive, and what a frame sends as it leaves may be
 * lost and not counted.
 */
export const collectRum = async (
  browser: Browser,
  id: string,
  requestedUrl: string,
  theme: Theme,
  profile: Profile,
  signal?: AbortSignal,
  timeout = SEND_TIMEOUT_MS,
  answerTimeout = ANSWER_TIMEOUT_MS
): Promise<RumProof> => {
  const { origin } = new URL(requestedUrl)
  // A service worker could send by itself, out of reach.
  const context = await browser.newContext({
    ...screenOf(profile),
    colorScheme: theme,
    ignoreHTTPSErrors: true,
    serviceWorkers: "block",
  })
  let ended = false
  let waiting: Deadline | undefined
  const visit = async (): Promise<RumProof> => {
    const writes: Write[] = []
    let documents = 0
    let closed = 0
    const activity = activityOf()
    const page = await context.newPage()
    if (profile === "mobile") await toBePhone(await context.newCDPSession(page))
    // What a window sends as it closes has no window any more, and nothing stops it.
    context.on("page", (other) => other.on("close", () => (closed += 1)))
    const workers = await watchWorkers(page)
    const shown = await watchDocument(page)
    await context.route("**/*", async (route) => {
      const request = route.request()
      const own = isOf(page, request)
      const url = new URL(request.url())
      const isEndpoint = url.origin === origin && url.pathname === RUM_ENDPOINT
      if (!READS.includes(request.method())) {
        const isMessage = isEndpoint && request.method() === "POST"
        // It counts from here on, also when the visit ends before all of it is read.
        const write: Write = { own, message: undefined, read: Promise.resolve() }
        writes.push(write)
        activity.changed()
        // Another code would show a page of the browser in the place of the one that asked.
        if (!isMessage) return route.abort("aborted")
        write.read = messageOf(request).then(
          (message) => {
            write.message = message
            activity.changed()
          },
          () => undefined
        )
        await write.read
      } else if (own && request.isNavigationRequest() && !request.redirectedFrom()) {
        documents += 1
        // The page stays: what it sends as it really leaves is of no document, and nothing would stop it.
        if (documents > 1) return route.abort("aborted")
      }
      if (url.origin !== origin) return route.abort("aborted")
      // Another question to the endpoint is not a message, and does not end the wait for one.
      if (!isEndpoint) return route.continue()
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" })
    })
    // The visit may still get here once it was interrupted, and nobody would end these waits.
    const goOn = () => {
      if (ended) throw new MeasurementError("the measurement was interrupted")
    }
    const response = await page.goto(requestedUrl, { waitUntil: "load", timeout: LOAD_TIMEOUT_MS })
    goOn()
    // Another page may say the same build and the same route.
    if (
      response?.status() !== 200 ||
      response.url() !== requestedUrl ||
      response.request().redirectedFrom()
    ) {
      throw new MeasurementError("the page did not answer 200 by itself at its address")
    }
    waiting = deadlineIn(answerTimeout)
    const answer = await waiting.within(
      page.evaluate(() => {
        const version = document.querySelector('meta[name="version"]')?.getAttribute("content")
        const nameOf = (isDark: boolean) => (isDark ? "dark" : "light")
        const preferred = () => nameOf(matchMedia("(prefers-color-scheme: dark)").matches)
        // As in page-state.ts.
        const shown = () => nameOf(document.documentElement.classList.contains("dark"))
        // Of the screen, and not of the layout, which is wider in a page that is not made for a phone.
        const device = (): Device => {
          const { userAgentData: hints } = navigator as Navigator & {
            readonly userAgentData?: { readonly mobile: boolean; readonly platform: string }
          }
          return {
            ...{ width: screen.width, height: screen.height, scale: devicePixelRatio },
            ...{ touch: navigator.maxTouchPoints > 0, agent: navigator.userAgent },
            ...{ coarse: matchMedia("(pointer: coarse)").matches },
            ...{ mobile: hints?.mobile, platform: hints?.platform },
          }
        }
        const before = { prefers: preferred(), theme: shown(), device: device() }
        window.dispatchEvent(new Event("pagehide"))
        return {
          version,
          prefers: [before.prefers, preferred()] as const,
          themes: [before.theme, shown()] as const,
          devices: [before.device, device()] as const,
        }
      })
    )
    waiting.stop()
    goOn()
    if (!answer) throw new MeasurementError("the page did not answer in time")
    // The client may only start in one of them. The judge compares the one that the page had.
    if (answer.prefers.some((one) => one !== theme)) {
      throw new MeasurementError("the browser did not have the theme of the visit")
    }
    const [had, after] = answer.themes
    if (had !== after) throw new MeasurementError("the page changed its theme")
    // As the theme, the judge compares the one that it had.
    const [shownBefore, shownAfter] = answer.devices.map(profileOf)
    if (!shownBefore || !shownAfter) throw new MeasurementError("the browser had no known profile")
    if (shownBefore !== shownAfter) throw new MeasurementError("the browser changed its profile")
    const build = parseBuildMeta(answer.version)
    const routed = (all: readonly Write[]) =>
      all.map(({ own, message }) => ({ own, route: routeOf(message, origin, build) }))
    waiting = deadlineIn(timeout)
    do await activity.quiet(waiting)
    while (
      !waiting.expired() &&
      !routed(writes).some(({ own, route }) => own && route !== undefined)
    )
    waiting.stop()
    goOn()

    // What is asked for from now on is not of this visit, however long the questions take.
    const taken = [...writes]
    waiting = deadlineIn(answerTimeout)
    const [, still, started] = await Promise.all([
      waiting.within(Promise.all(taken.map(({ read }) => read))),
      waiting.within(shown()),
      waiting.within(workers()),
    ])
    waiting.stop()
    goOn()
    if (started?.length !== 0) throw new MeasurementError("a worker started, and may send too")
    if (closed > 0) throw new MeasurementError("a window closed, and may have sent something")
    if (documents !== 1 || !still?.isSingle) {
      throw new MeasurementError("the page tried to go to another document")
    }
    if (still.addresses.some((address) => address !== requestedUrl)) {
      throw new MeasurementError("the page changed its address")
    }
    const all = routed(taken)
    const good = all.flatMap(({ own, route }) => (own && route !== undefined ? [route] : []))
    const [route = "", ...others] = new Set(good)
    return {
      id,
      requestedUrl,
      sent: good.length,
      refused: all.filter((one) => one.route === undefined).length,
      build: build && good.length > 0 ? `${build.serviceVersion}+${build.vcsRevision}` : "",
      route: others.length === 0 ? route : "",
      theme: had,
      profile: shownBefore,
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
