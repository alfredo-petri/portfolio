import type { BrowserContext, Request, Response } from "@playwright/test"

import type { Deadline } from "./deadline.ts"
import type { Modes } from "./samples.ts"
import { isFile, textOf, withoutHash } from "./script-origins.ts"
import { runsAs, staticImportsOf } from "./scripts.ts"

export interface ReceivedBody {
  readonly body: Buffer
  /** Whether the browser already had it, and nothing arrived. */
  readonly kept: boolean
}

export interface ReceivedScript extends ReceivedBody {
  readonly url: string
  /** The address that was asked for and the ones that it was sent to, ending in `url`. */
  readonly addresses: readonly string[]
  /** The body as the browser reads it. */
  readonly text: string
  /** Whether the page itself asked for it, and not a frame. */
  readonly inPage: boolean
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

/** What tells the requests of the browser from each other: two that are equal here are the same thing. */
export interface WayOfScript {
  readonly way: readonly string[]
  readonly inPage: boolean
}

/**
 * The scripts of a context, since before its first page. `inPage` tells who asked for one, and `changed`
 * hears of every request, of any kind: the page may only ask for a script once another one is answered.
 */
export const watchScripts = (
  context: Pick<BrowserContext, "on">,
  inPage: (request: Request) => boolean,
  changed: () => void = () => {}
) => {
  const asked = new Set<Request>()
  const pending = new Set<Request>()
  const answers = new Map<Request, Response>()
  /** Answered without a body, because the browser has the one that came before. */
  const unchanged = new Set<Request>()
  let wake = () => {}
  // One with a `data:` or `blob:` address has no file, and shows when it runs.
  const isScript = (request: Request) =>
    request.resourceType() === "script" && isFile(request.url())
  const finish = (request: Request) => {
    changed()
    if (pending.delete(request)) wake()
  }
  context.on("request", (request) => {
    changed()
    pending.add(request)
    if (isScript(request)) asked.add(request)
  })
  context.on("response", (response) => {
    const request = response.request()
    if (!isScript(request)) return
    if (response.status() === 304) unchanged.add(request)
    if (!isJavaScript(response)) return
    answers.set(request, response)
  })
  context.on("requestfinished", finish)
  context.on("requestfailed", finish)
  return {
    asked: () => asked.size,
    has: (address: string): boolean =>
      [...asked].some((request) => withoutHash(request.url()) === withoutHash(address)),
    /** Whether nothing that the page asked for is on its way, once it is so or at the limit. */
    settled: async (deadline: Deadline): Promise<boolean> => {
      while (pending.size > 0 && !deadline.expired()) {
        await deadline.within(new Promise<void>((resolve) => (wake = resolve)))
      }
      return pending.size === 0
    },
    /**
     * Of the ones asked for until now, the ones that arrived in full, and the addresses of all the others
     * that the page asked for. `read` gives the body of one of the requests that went the same way.
     * `doubtful` counts the ones that the browser had when more than one had come from that address: it
     * does not say which one it kept.
     */
    collected: async (
      deadline: Deadline,
      read: (way: WayOfScript, turn: number) => Promise<ReceivedBody | undefined>
    ): Promise<{ received: ReceivedScript[]; unfinished: string[]; doubtful: number }> => {
      const received: ReceivedScript[] = []
      const unfinished: string[] = []
      let doubtful = 0
      const turns = new Map<string, number>()
      for (const request of [...asked]) {
        // Its own answer was only the way to the next one.
        if (request.redirectedTo()) continue
        const own = { url: request.url(), addresses: addressesOf(request), inPage: inPage(request) }
        const address = withoutHash(own.url)
        const way = { way: own.addresses, inPage: own.inPage }
        const key = JSON.stringify([own.inPage, ...own.addresses.map(withoutHash)])
        const turn = turns.get(key) ?? 0
        turns.set(key, turn + 1)
        const [before, ...others] = received.filter(({ url }) => withoutHash(url) === address)
        if (unchanged.has(request) && before) {
          const isKnown = others.every(
            ({ text, body }) => text === before.text && body.equals(before.body)
          )
          if (isKnown) received.push({ ...before, ...own, kept: true })
          else doubtful += 1
          continue
        }
        const answer = answers.get(request)
        const found = answer && (await deadline.within(read(way, turn)))
        if (!answer || !found) unfinished.push(request.url())
        else {
          const text = textOf(answer.headers()["content-type"], found.body)
          received.push({ ...own, text, ...found })
        }
      }
      return { received, unfinished, doubtful }
    },
  }
}

/** A script tag of the document that the browser has to run. */
export interface DeclaredScript {
  readonly address: string
  readonly module: boolean
}

/**
 * What has to be there and is not: the needed modules, what each one imports, and the declared scripts
 * that did not run as the document has them: a classic one for each of its tags, and a module once
 * however many it has. One way of running does not prove the other, whatever their order. `sources` has
 * what the page itself asked for or ran, by address: what only a frame has proves nothing of the page.
 */
export const missingOf = (
  declared: readonly DeclaredScript[],
  modules: readonly string[],
  sources: readonly {
    readonly addresses: Iterable<string>
    /** Where its own imports start. */
    readonly url: string
    readonly text: string
    readonly runs: Modes
  }[]
): string[] => {
  const found = new Map<string, (typeof sources)[number][]>()
  for (const source of sources) {
    for (const address of new Set([...source.addresses].map(withoutHash))) {
      found.set(address, [...(found.get(address) ?? []), source])
    }
  }
  const seen = new Set<string>()
  const visit = (value: string) => {
    const address = withoutHash(value)
    if (seen.has(address)) return
    seen.add(address)
    // From where the script was found, which a redirect may have changed.
    for (const { text, url } of found.get(address) ?? []) staticImportsOf(text, url).forEach(visit)
  }
  for (const { address } of declared) visit(address)
  modules.forEach(visit)

  const ran = (address: string, mode: keyof Modes) =>
    (found.get(address) ?? []).reduce((total, { runs }) => total + runs[mode], 0)
  const wanted = (address: string, module: boolean) =>
    declared.filter((tag) => tag.module === module && withoutHash(tag.address) === address).length
  return [...seen].filter(
    (address) =>
      !found.has(address) ||
      ran(address, "classic") < wanted(address, false) ||
      ran(address, "module") < Math.min(wanted(address, true), 1)
  )
}
