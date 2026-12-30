import type { BrowserContext, Request, Response } from "@playwright/test"

import type { Deadline } from "./deadline.ts"
import { runsAs, staticImportsOf } from "./scripts.ts"

export interface ReceivedScript {
  readonly url: string
  /** The address that was asked for and the ones that it was sent to, ending in `url`. */
  readonly addresses: readonly string[]
  readonly body: Buffer
}

const isJavaScript = (response: Response): boolean =>
  response.ok() &&
  runsAs({
    type: response.headers()["content-type"]?.split(";")[0] ?? " ",
    language: null,
    nomodule: false,
  }) === "classic"

const addressesOf = (request: Request): string[] => {
  const before = request.redirectedFrom()
  return [...(before ? addressesOf(before) : []), request.url()]
}

const isFile = (address: string): boolean => /^https?:/i.test(address)
const withoutHash = (address: string): string => address.replace(/#.*$/, "")

/** The scripts of a context, since before its first page. */
export const watchScripts = (context: Pick<BrowserContext, "on">) => {
  const asked = new Set<Request>()
  const pending = new Set<Request>()
  const bodies = new Map<Request, Promise<Buffer>>()
  let wake = () => {}
  // The ones made in the page itself, by a `data:` or `blob:` address, which have no file to compare.
  const made: string[] = []
  const isScript = (request: Request) =>
    request.resourceType() === "script" && isFile(request.url())
  const finish = (request: Request) => {
    if (pending.delete(request)) wake()
  }
  context.on("request", (request) => {
    if (request.resourceType() === "script" && !isFile(request.url())) made.push(request.url())
    if (!isScript(request)) return
    asked.add(request)
    pending.add(request)
  })
  context.on("response", (response) => {
    const request = response.request()
    if (!isScript(request) || !isJavaScript(response)) return
    const body = response.body()
    // Read later, and closing the page makes the ones that did not end fail.
    body.catch(() => undefined)
    bodies.set(request, body)
  })
  context.on("requestfinished", finish)
  context.on("requestfailed", finish)
  return {
    asked: () => asked.size,
    made: (): readonly string[] => made,
    has: (address: string): boolean =>
      [...asked].some((request) => withoutHash(request.url()) === withoutHash(address)),
    /** Ends when no script is on its way, or at the limit. */
    settled: async (deadline: Deadline): Promise<void> => {
      while (pending.size > 0 && !deadline.expired()) {
        await deadline.within(new Promise<void>((resolve) => (wake = resolve)))
      }
    },
    /** The ones that arrived in full, and the addresses of all the others that the page asked for. */
    collected: async (
      deadline: Deadline
    ): Promise<{ received: ReceivedScript[]; unfinished: string[] }> => {
      const received: ReceivedScript[] = []
      const unfinished: string[] = []
      for (const request of asked) {
        // Its own answer was only the way to the next one.
        if (request.redirectedTo()) continue
        const body = await deadline.within(
          (bodies.get(request) ?? Promise.resolve(undefined)).catch(() => undefined)
        )
        if (body === undefined) unfinished.push(request.url())
        else received.push({ url: request.url(), addresses: addressesOf(request), body })
      }
      return { received, unfinished }
    },
  }
}

/** The scripts that have to be there: the needed ones and, for each one, what it imports. */
export const missingOf = (
  needed: readonly string[],
  received: readonly ReceivedScript[]
): string[] => {
  const found = new Map(
    received.flatMap((script) =>
      script.addresses.map((address) => [withoutHash(address), script] as const)
    )
  )
  const seen = new Set<string>()
  const visit = (address: string) => {
    // The part after it is never asked for.
    const url = withoutHash(address)
    if (seen.has(url)) return
    seen.add(url)
    const script = found.get(url)
    // From where the script was found, which a redirect may have changed.
    if (script) staticImportsOf(script.body.toString("utf8"), script.url).forEach(visit)
  }
  needed.forEach(visit)
  return [...seen].filter((url) => !found.has(url))
}
