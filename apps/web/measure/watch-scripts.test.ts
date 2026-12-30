import { EventEmitter } from "node:events"

import type { BrowserContext, Request, Response } from "@playwright/test"
import { describe, expect, it } from "vitest"

import { deadlineIn, untilAborted } from "./deadline.ts"
import { type ExecutedScript, executionsOf } from "./watch-execution.ts"
import { missingOf, watchScripts } from "./watch-scripts.ts"

const NEVER = new Promise<never>(() => {})
const ORIGIN = "http://127.0.0.1:1"

/** A context that says what a test wants, also what no current browser does. */
const contextOf = () => {
  const events = new EventEmitter()
  const scripts = watchScripts(events as unknown as Pick<BrowserContext, "on">)
  const ask = (path: string, from?: Request, address = ORIGIN + path) => {
    let next: Request | null = null
    const request = {
      url: () => address,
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

describe("interruption of a measurement", () => {
  it("ends what is waiting, and leaves alone what ended before it", async () => {
    const control = new AbortController()
    expect(await untilAborted(control.signal, Promise.resolve(1))).toBe(1)
    await expect(untilAborted(control.signal, Promise.reject(new Error("x")))).rejects.toThrow("x")
    const waiting = untilAborted(control.signal, NEVER)
    control.abort("SIGTERM")
    await expect(waiting).rejects.toThrow("the measurement was interrupted")
    await expect(untilAborted(control.signal, NEVER)).rejects.toThrow("interrupted")
    expect(await untilAborted(undefined, Promise.resolve(2))).toBe(2)
  })
})

describe("scripts that the page added", () => {
  const PAGE = `${ORIGIN}/`
  const FILE = `${ORIGIN}/a.js`
  const ran = (address: string, text: string | undefined): ExecutedScript => ({
    address,
    module: false,
    text,
  })
  const run = (executed: ExecutedScript[], written: string[]) => {
    const {
      added,
      written: runs,
      ofFile,
    } = executionsOf(executed, (address) => address === FILE, written)
    return { added: added.map(({ text }) => text), runs, file: ofFile([FILE]) }
  }

  it("are the ones that are neither a file nor written in the document", () => {
    expect(run([ran(PAGE, "1"), ran(FILE, "2"), ran(PAGE, "3")], ["1", "3"])).toEqual({
      added: [],
      runs: [1, 1],
      file: 1,
    })
    expect(run([ran(PAGE, "1"), ran("", "added")], ["1"]).added).toEqual(["added"])
    // The address of the document may change before the next one, and its text does not.
    expect(run([ran(`${ORIGIN}/other`, "1")], ["1"])).toEqual({ added: [], runs: [1], file: 0 })
    expect(run([ran("data:text/javascript,4", "4")], ["4"]).added).toEqual(["4"])
    // The script of a frame has the address of another document.
    expect(run([ran(`${ORIGIN}/frame`, "5")], ["1"]).added).toEqual(["5"])
  })

  it("include a copy of one that is written, once for each time that it ran", () => {
    expect(run([ran("", "1"), ran(PAGE, "1"), ran("", "1")], ["1"])).toEqual({
      added: ["1", "1"],
      runs: [1],
      file: 0,
    })
    // The written one did not run, and does not hide the copy that did.
    expect(run([ran("", "1")], ["1"])).toEqual({ added: ["1"], runs: [0], file: 0 })
    expect(run([ran("", undefined)], ["1"]).added).toEqual([undefined])
  })

  it("are not the other times that a file ran, by any address that led to it", () => {
    const moved = `${ORIGIN}/moved.js`
    const { added, ofFile } = executionsOf(
      [ran(FILE, "2"), ran(`${FILE}#again`, "2"), ran(moved, "2")],
      (address) => [FILE, moved].includes(address),
      ["2"]
    )
    expect([added, ofFile([FILE]), ofFile([moved, FILE, `${FILE}#x`])]).toEqual([[], 2, 3])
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

  it("leaves the ones without a file to what the browser ran", async () => {
    const { scripts, ask } = contextOf()
    ask("/a.js")
    const { asked, has } = scripts
    expect([asked(), has(`${ORIGIN}/a.js#part`), has(`${ORIGIN}/b.js`)]).toEqual([1, true, false])
    ask("", undefined, "blob:http://127.0.0.1:1/x")
    expect([asked(), has("blob:http://127.0.0.1:1/x")]).toEqual([1, false])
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
