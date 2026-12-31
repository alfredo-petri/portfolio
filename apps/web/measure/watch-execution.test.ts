import { EventEmitter } from "node:events"

import type { Page } from "@playwright/test"
import { describe, expect, it } from "vitest"

import { deadlineIn } from "./deadline.ts"
import { watchExecution } from "./watch-execution.ts"

/** A page whose debugger says what a test wants. `refuses` is a command that fails. */
const pageOf = (refuses?: string) => {
  const sent: string[] = []
  const events = Object.assign(new EventEmitter(), {
    send: (command: string) => {
      sent.push(command)
      if (command === refuses) return Promise.reject(new Error("SENTINEL-7c1e90"))
      return Promise.resolve({
        frameTree: { frame: { id: "main" } },
        targetInfo: { browserContextId: "own" },
        scriptSource: "1",
        ...{ body: Buffer.from([0xe9]).toString("base64"), base64Encoded: true },
      })
    },
  })
  const browser = Object.assign(new EventEmitter(), {
    send: () => Promise.resolve({}),
    detach: () => Promise.resolve(),
  })
  const context = Object.assign(new EventEmitter(), {
    newCDPSession: () => Promise.resolve(events),
    browser: () => ({ newBrowserCDPSession: () => Promise.resolve(browser) }),
  })
  const page = { context: () => context } as unknown as Page
  const world = (id: number, frameId: string, isDefault = true) =>
    events.emit("Runtime.executionContextCreated", {
      context: { id, auxData: { isDefault, frameId } },
    })
  let loads = 0
  /** A frame that has a new document, whose identifier is never used again. */
  const go = (id: string, path: string, urlFragment?: string) => {
    const loaderId = `load ${(loads += 1)}`
    const url = `http://127.0.0.1:1${path}`
    events.emit("Page.frameNavigated", { frame: { id, loaderId, url, urlFragment } })
    return loaderId
  }
  const parse = (scriptId: string, contextId: number, frameId: string, isDefault = true) =>
    events.emit("Debugger.scriptParsed", {
      ...{
        scriptId,
        embedderName: `http://127.0.0.1:1/${scriptId}.js`,
        startLine: 0,
        startColumn: 0,
      },
      ...{ executionContextId: contextId, executionContextAuxData: { isDefault, frameId } },
    })
  const pause = (reason: string, scriptId?: string) =>
    events.emit("Debugger.paused", {
      reason,
      data: scriptId ? { scriptId } : undefined,
      callFrames: [],
    })
  return { page, sent, events, go, world, parse, pause }
}
const timesOf = async (watched: Awaited<ReturnType<typeof watchExecution>>) => {
  const deadline = deadlineIn(1_000)
  const scripts = await watched.executed(deadline)
  deadline.stop()
  return scripts.map(({ frame, times }) => [frame, times])
}

describe("what the engine says that began", () => {
  it("is told by its pauses, and each one of them ends", async () => {
    const { page, sent, go, world, parse, pause } = pageOf()
    let changes = 0
    const watched = await watchExecution(page, () => (changes += 1))
    // It watches before the page is asked for, and asks the page to run nothing.
    expect(sent).toContain("Debugger.setInstrumentationBreakpoint")
    expect(
      sent.filter((command) => /evaluate|callFunction|SkipAll|Profiler/.test(command))
    ).toEqual([])

    world(1, "main")
    go("child", "/frame", "#part")
    world(2, "child")
    parse("a", 1, "main")
    parse("read", 1, "main")
    parse("b", 2, "child")
    parse("own", 9, "main", false)
    const reasons = ["a", "a", "b", "own"].map((id) => ["instrumentation", id] as const)
    for (const [reason, id] of [...reasons, ["other", undefined] as const]) pause(reason, id)
    expect(sent.filter((command) => command === "Debugger.resume")).toHaveLength(5)
    expect(await timesOf(watched)).toEqual([
      [null, 2],
      [null, 0],
      ["http://127.0.0.1:1/frame#part", 1],
    ])
    expect(watched.unclear()).toBe(false)
    // A document, three scripts that it read and three that began. Its own ones are not of the page.
    expect(changes).toBe(7)
  })

  it("is not of the page when its document was left behind", async () => {
    const { page, go, world, parse, pause } = pageOf()
    const watched = await watchExecution(page)
    for (const [context, id] of [
      [1, "before"],
      [2, "after"],
    ] as const) {
      go("main", `/${id}`)
      world(context, "main")
      parse(id, context, "main")
      pause("instrumentation", id)
    }
    expect(await timesOf(watched)).toEqual([
      ["http://127.0.0.1:1/before", 1],
      [null, 1],
    ])
  })

  it("does not take one document for another that uses the same identifiers", async () => {
    const { page, events, go, world, parse, pause } = pageOf()
    const watched = await watchExecution(page)
    // As after a change of process: the same script, world and error, by their numbers.
    for (const path of ["/before", "/after"]) {
      events.emit("Runtime.executionContextsCleared")
      go("main", path)
      world(1, "main")
      parse("1", 1, "main")
      pause("instrumentation", "1")
      if (path === "/before") {
        events.emit("Runtime.exceptionThrown", {
          exceptionDetails: { exceptionId: 1, executionContextId: 1 },
        })
      }
    }
    events.emit("Runtime.exceptionRevoked", { exceptionId: 1 })
    expect(await timesOf(watched)).toEqual([
      ["http://127.0.0.1:1/before", 1],
      [null, 1],
    ])
    expect(watched.failed()).toBe(true)
    // A number that was of the page and now is of the measurement is not of the page any more.
    parse("1", 1, "main", false)
    pause("instrumentation", "1")
    expect(await timesOf(watched)).toHaveLength(2)
    expect(watched.unclear()).toBe(false)
  })

  it("tells each request with its fragment, its document and where it was sent to", async () => {
    const { page, events, go } = pageOf()
    const watched = await watchExecution(page)
    const loaderId = go("main", "/")
    const ask = (requestId: string, path: string, urlFragment?: string, type = "Script") =>
      events.emit("Network.requestWillBeSent", {
        ...{ requestId, loaderId, type, frameId: "main" },
        request: {
          ...{ url: `http://127.0.0.1:1${path}`, urlFragment },
          isLinkPreload: path === "/d.js",
        },
      })
    ask("1", "/a.js", "#x")
    ask("2", "/data", undefined, "Fetch")
    ask("1", "/b.js?", "#")
    ask("3", "/c.js")
    ask("4", "/d.js")
    ask("5", "/e.js")
    ask("6", "/f.js")
    events.emit("Network.responseReceived", {
      ...{ requestId: "1", type: "Script" },
      response: { status: 200, headers: { "Content-Type": "text/javascript; charset=latin1" } },
    })
    events.emit("Network.dataReceived", { requestId: "1", dataLength: 1 })
    events.emit("Network.loadingFinished", { requestId: "1", encodedDataLength: 9 })
    events.emit("Network.loadingFailed", { requestId: "3", blockedReason: "csp" })
    for (const [requestId, status] of [
      ["5", 404],
      ["6", 304],
    ] as const) {
      const response = { status, headers: {} }
      events.emit("Network.responseReceived", { requestId, type: "Script", response })
    }
    const deadline = deadlineIn(1_000)
    const told = await watched.requested(deadline)
    deadline.stop()
    const own = { document: loaderId, frame: null, ahead: false }
    expect(told).toEqual([
      {
        ...{ ...own, failed: false, body: Buffer.from([0xe9]), text: "é" },
        way: ["http://127.0.0.1:1/a.js#x", "http://127.0.0.1:1/b.js?#"],
      },
      {
        ...{ ...own, failed: true, body: undefined, text: undefined },
        way: ["http://127.0.0.1:1/c.js"],
      },
      // Asked for ahead, and without an end yet.
      {
        ...{ ...own, ahead: true, failed: false, body: undefined, text: undefined },
        way: ["http://127.0.0.1:1/d.js"],
      },
      // One that is not there runs nothing, and one that has not changed may.
      ...[
        { way: ["http://127.0.0.1:1/e.js"], failed: true },
        { way: ["http://127.0.0.1:1/f.js"], failed: false },
      ].map((one) => ({ ...own, body: undefined, text: undefined, ...one })),
    ])
    expect(watched.refused()).toBe(false)
    const log = (source: string, text: string) =>
      events.emit("Log.entryAdded", { entry: { source, text } })
    log("network", "Failed to find a valid digest in the 'integrity' attribute for x")
    log("security", "SENTINEL-7c1e90")
    expect(watched.refused()).toBe(false)
    log("security", "Failed to find a valid digest in the 'integrity' attribute for x")
    expect(watched.refused()).toBe(true)
  })

  it("refuses what it cannot count, or a page that may still be stopped", async () => {
    for (const [reason, id, refuses] of [
      ["ambiguous", "a", undefined],
      ["instrumentation", "never read", undefined],
      ["instrumentation", undefined, undefined],
      ["other", undefined, "Debugger.resume"],
    ] as const) {
      const { page, world, parse, pause } = pageOf(refuses)
      const watched = await watchExecution(page)
      world(1, "main")
      parse("a", 1, "main")
      pause(reason, id)
      await Promise.resolve()
      expect(watched.unclear(), `${reason} ${id} ${refuses}`).toBe(true)
    }
    // Without these pauses nothing is known, so nothing is measured.
    await expect(
      watchExecution(pageOf("Debugger.setInstrumentationBreakpoint").page)
    ).rejects.toThrow()
  })
})
