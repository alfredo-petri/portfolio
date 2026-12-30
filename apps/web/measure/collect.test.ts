import type { Browser } from "@playwright/test"
import { afterEach, describe, expect, it, vi } from "vitest"

import { collectSamples, type COLLECTORS } from "./collect.ts"
import { collectRum } from "./collect-rum.ts"
import { currentPlan } from "./current-plan.ts"
import { surfacePlan } from "./plan.ts"

/** Collectors without a browser, which stop the measurement in the middle of the `stopAt`th read. */
const fakes = (control: AbortController, stopAt = Number.POSITIVE_INFINITY) => {
  const read: string[] = []
  const close = vi.fn(() => Promise.resolve())
  const collect = async (name: string, signal: AbortSignal | undefined) => {
    read.push(name)
    if (read.length === stopAt) control.abort("SIGTERM")
    await Promise.resolve()
    if (signal?.aborted) throw new Error("the measurement was interrupted")
    return { lighthouse: "12.8.2" }
  }
  const collectors = {
    launchBrowser: () => Promise.resolve({ version: () => "161", close }),
    collectRf1: (id: string, run: number, _: string, signal?: AbortSignal) =>
      collect(`RF1 ${id} ${run}`, signal),
    collectRf2: (...[, id, , , , , signal]: Parameters<(typeof COLLECTORS)["collectRf2"]>) =>
      collect(`RF2 ${id}`, signal),
    collectRum: (_: unknown, id: string, __: string, signal?: AbortSignal) =>
      collect(`RUM ${id}`, signal),
  } as unknown as typeof COLLECTORS
  return { read, close, collectors }
}
const plan = surfacePlan(currentPlan(), "real")
const urlOf = () => "http://127.0.0.1:1/"

describe("collection of the samples", () => {
  it("proves the RUM after every sample, so that none sees it", async () => {
    const control = new AbortController()
    const { read, close, collectors } = fakes(control)
    const { rf1, rf2, rum } = await collectSamples(plan, urlOf, control.signal, collectors)
    expect([rf1.length, rf2.length, rum.length]).toEqual([6, 4, 2])
    expect(read.map((name) => name.slice(0, 3))).toEqual([
      ...Array.from({ length: 6 }, () => "RF1"),
      ...Array.from({ length: 4 }, () => "RF2"),
      ...Array.from({ length: 2 }, () => "RUM"),
    ])
    expect(close).toHaveBeenCalledOnce()
  })

  it("starts no other sample after an interruption, wherever it comes", async () => {
    for (let stopAt = 1; stopAt <= 12; stopAt++) {
      const control = new AbortController()
      const { read, close, collectors } = fakes(control, stopAt)
      await expect(collectSamples(plan, urlOf, control.signal, collectors)).rejects.toThrow(
        "the measurement was interrupted"
      )
      expect(read).toHaveLength(stopAt)
      // The shared browser only exists after RF1, and is always closed.
      expect(close).toHaveBeenCalledTimes(stopAt > 6 ? 1 : 0)
    }
  })

  it("closes a browser that was still starting when the interruption came", async () => {
    const control = new AbortController()
    const { read, close, collectors } = fakes(control)
    let finish = () => {}
    const starting = new Promise<void>((resolve) => (finish = resolve))
    const slow = {
      ...collectors,
      launchBrowser: async () => {
        control.abort("SIGTERM")
        await starting
        return collectors.launchBrowser()
      },
    }
    const measuring = collectSamples(plan, urlOf, control.signal, slow)
    finish()
    await expect(measuring).rejects.toThrow("the measurement was interrupted")
    expect(read).toHaveLength(6)
    expect(close).toHaveBeenCalledOnce()
  })

  it("goes on after a sample that failed by itself", async () => {
    const control = new AbortController()
    const { read, collectors } = fakes(control)
    const failing = { ...collectors, collectRf2: () => Promise.reject(new Error("no page")) }
    const { rf1, rf2, rum } = await collectSamples(plan, urlOf, control.signal, failing)
    expect([rf1.length, rf2.length, rum.length]).toEqual([6, 0, 2])
    expect(read).toHaveLength(8)
  })
})

describe("wait for what the RUM sends", () => {
  afterEach(() => vi.useRealTimers())

  /** A browser that opens nothing: its page only says when it was left. */
  const page = (left: () => Promise<void>) => {
    let answer: (() => Promise<void>) | undefined
    const close = vi.fn(() => Promise.resolve())
    const route = {
      request: () => ({
        url: () => "http://127.0.0.1:1/rum/v1/traces",
        method: () => "POST",
        postDataJSON: () => ({}),
      }),
      fulfill: () => Promise.resolve(),
    }
    const browser = {
      newContext: () =>
        Promise.resolve({
          route: (_: string, handle: (value: typeof route) => Promise<void>) => {
            answer = () => handle(route)
            return Promise.resolve()
          },
          newPage: () =>
            Promise.resolve({ goto: () => Promise.resolve(null), evaluate: () => left() }),
          close,
        }),
    } as unknown as Browser
    return { browser, close, send: () => answer?.() }
  }
  const tick = async () => {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  }

  it("ends with it, at its limit or with an interruption, and leaves no timer", async () => {
    vi.useFakeTimers()
    const sending = page(() => Promise.resolve(sending.send()))
    expect((await collectRum(sending.browser, "x", urlOf())).sent).toBe(1)
    expect(vi.getTimerCount(), "sent").toBe(0)

    const silent = page(() => Promise.resolve())
    const waiting = collectRum(silent.browser, "x", urlOf(), undefined, 1_000)
    await tick()
    expect(vi.getTimerCount(), "waiting").toBe(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await waiting).sent).toBe(0)
    expect(vi.getTimerCount(), "at the limit").toBe(0)

    const control = new AbortController()
    const stopped = page(() => Promise.resolve())
    const interrupted = collectRum(stopped.browser, "x", urlOf(), control.signal)
    interrupted.catch(() => undefined)
    await tick()
    expect(vi.getTimerCount(), "waiting again").toBe(1)
    control.abort("SIGTERM")
    await expect(interrupted).rejects.toThrow("the measurement was interrupted")
    expect(vi.getTimerCount(), "interrupted").toBe(0)

    // The page answers only after the interruption: no wait starts then.
    const late = new AbortController()
    let leave = () => {}
    const slow = page(() => new Promise<void>((resolve) => (leave = resolve)))
    const visiting = collectRum(slow.browser, "x", urlOf(), late.signal)
    visiting.catch(() => undefined)
    await tick()
    late.abort("SIGTERM")
    await expect(visiting).rejects.toThrow("the measurement was interrupted")
    leave()
    await tick()
    expect(vi.getTimerCount(), "after the end").toBe(0)
    for (const { close } of [sending, silent, stopped, slow]) expect(close).toHaveBeenCalledOnce()
  })
})
