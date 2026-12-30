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
  return { page, sent, events, world, parse, pause }
}
const timesOf = async (watched: Awaited<ReturnType<typeof watchExecution>>) => {
  const deadline = deadlineIn(1_000)
  const scripts = await watched.executed(deadline)
  deadline.stop()
  return scripts.map(({ frame, times }) => [frame, times])
}

describe("what the engine says that began", () => {
  it("is told by its pauses, and each one of them ends", async () => {
    const { page, sent, events, world, parse, pause } = pageOf()
    let changes = 0
    const watched = await watchExecution(page, () => (changes += 1))
    // It watches before the page is asked for, and asks the page to run nothing.
    expect(sent).toContain("Debugger.setInstrumentationBreakpoint")
    expect(
      sent.filter((command) => /evaluate|callFunction|SkipAll|Profiler/.test(command))
    ).toEqual([])

    world(1, "main")
    events.emit("Page.frameNavigated", { frame: { id: "child", url: "http://127.0.0.1:1/frame" } })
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
      ["http://127.0.0.1:1/frame", 1],
    ])
    expect(watched.unclear()).toBe(false)
    // A document, three scripts that it read and three that began. Its own ones are not of the page.
    expect(changes).toBe(7)
  })

  it("is not of the page when its document was left behind", async () => {
    const { page, events, world, parse, pause } = pageOf()
    const watched = await watchExecution(page)
    for (const [context, id] of [
      [1, "before"],
      [2, "after"],
    ] as const) {
      events.emit("Page.frameNavigated", { frame: { id: "main", url: `http://127.0.0.1:1/${id}` } })
      world(context, "main")
      parse(id, context, "main")
      pause("instrumentation", id)
    }
    expect(await timesOf(watched)).toEqual([
      ["http://127.0.0.1:1/before", 1],
      [null, 1],
    ])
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
