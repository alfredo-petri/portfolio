import { EventEmitter } from "node:events"

import type { BrowserContext, Request, Response } from "@playwright/test"
import { describe, expect, it } from "vitest"

import { deadlineIn } from "./deadline.ts"
import { missingOf, watchScripts } from "./watch-scripts.ts"

const NEVER = new Promise<never>(() => {})
const ORIGIN = "http://127.0.0.1:1"

/** A context that says what a test wants, also what no current browser does. */
const contextOf = () => {
  const events = new EventEmitter()
  const scripts = watchScripts(events as unknown as Pick<BrowserContext, "on">)
  const ask = (path: string, from?: Request) => {
    let next: Request | null = null
    const request = {
      url: () => ORIGIN + path,
      resourceType: () => "script",
      redirectedFrom: () => from ?? null,
      redirectedTo: () => next,
      sendTo: (value: Request) => (next = value),
    } as unknown as Request
    if (from) (from as unknown as { sendTo: (value: Request) => void }).sendTo(request)
    events.emit("request", request)
    return request
  }
  const answer = (
    request: Request,
    body: Promise<Buffer>,
    status = 200,
    type = "text/javascript"
  ) =>
    events.emit("response", {
      request: () => request,
      ok: () => status === 200,
      headers: () => ({ "content-type": type }),
      body: () => body,
    } as unknown as Response)
  const end = (request: Request) => events.emit("requestfinished", request)
  return { scripts, ask, answer, end }
}

describe("limit of a measurement", () => {
  it("is one for all the waits, and leaves none open", async () => {
    const started = Date.now()
    const deadline = deadlineIn(100)
    expect(await deadline.within(Promise.resolve(1))).toBe(1)
    await expect(deadline.within(Promise.reject(new Error("refused")))).rejects.toThrow("refused")
    expect(await Promise.all([deadline.within(NEVER), deadline.within(NEVER)])).toEqual([
      undefined,
      undefined,
    ])
    expect(await deadline.within(NEVER)).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(1_000)
    expect([deadline.expired(), deadline.left()]).toEqual([true, 1])
  })

  it("lets go of what still waits when the measurement ends before it", async () => {
    const deadline = deadlineIn(60_000)
    const waiting = deadline.within(NEVER)
    deadline.stop()
    expect(await waiting).toBeUndefined()
    expect(deadline.expired()).toBe(true)
  })
})

describe("scripts that the page asked for", () => {
  it("do not hold the measurement when the headers arrive and the body never ends", async () => {
    const { scripts, ask, answer, end } = contextOf()
    const [whole, endless, silent] = [ask("/whole.js"), ask("/endless.js"), ask("/silent.js")]
    answer(whole, Promise.resolve(Buffer.from("1")))
    end(whole)
    answer(endless, NEVER)
    void silent
    const started = Date.now()
    const deadline = deadlineIn(100)
    await scripts.settled(deadline)
    const { received, unfinished } = await scripts.collected(deadline)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(received.map(({ url }) => url)).toEqual([`${ORIGIN}/whole.js`])
    expect(unfinished).toEqual([`${ORIGIN}/endless.js`, `${ORIGIN}/silent.js`])
  })

  it("count as absent when they failed, are not JavaScript or lost their body", async () => {
    const { scripts, ask, answer, end } = contextOf()
    const cases: [string, Promise<Buffer>, number, string][] = [
      ["/gone.js", Promise.resolve(Buffer.from("")), 404, "text/javascript"],
      ["/page.js", Promise.resolve(Buffer.from("<html>")), 200, "text/html"],
      ["/cut.js", Promise.reject(new Error("closed")), 200, "text/javascript"],
    ]
    for (const [path, body, status, type] of cases) {
      const request = ask(path)
      answer(request, body, status, type)
      end(request)
    }
    const deadline = deadlineIn(60_000)
    const { received, unfinished } = await scripts.collected(deadline)
    deadline.stop()
    expect(received).toEqual([])
    expect(unfinished).toEqual(cases.map(([path]) => ORIGIN + path))
  })

  it("are known by every address of a redirect, and import from the last one", async () => {
    const { scripts, ask, answer, end } = contextOf()
    const first = ask("/moved.js")
    const last = ask("/deep/target.js", first)
    end(first)
    answer(last, Promise.resolve(Buffer.from('import "./near.js"')))
    end(last)
    const deadline = deadlineIn(60_000)
    const { received, unfinished } = await scripts.collected(deadline)
    deadline.stop()
    expect(unfinished).toEqual([])
    expect(missingOf([`${ORIGIN}/moved.js`], received)).toEqual([`${ORIGIN}/deep/near.js`])
  })
})
