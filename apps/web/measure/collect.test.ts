import { describe, expect, it, vi } from "vitest"

import { collectSamples, type COLLECTORS } from "./collect.ts"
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
