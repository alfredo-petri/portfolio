import { type ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, readFileSync } from "node:fs"
import { PassThrough } from "node:stream"

import { describe, expect, it, vi } from "vitest"

import { containsPath, isVolumeMount, parseMountInfo } from "./filesystem-isolation.ts"
import { beside, requireRegistered } from "./testing/origin-isolation-steps.ts"

const isVisible = (pid: number): boolean => {
  try {
    return readFileSync(`/proc/${pid}/mountinfo`, "utf8") !== ""
  } catch {
    return false
  }
}
const shell = (script: string): string[] => ["sh", "-c", script]
const LIMITS = { ready: 2_000, exit: 2_000 }

// A process that only ends when the test says so, whatever signal it gets.
const stubborn = () => {
  const stdout = new PassThrough()
  const signals: unknown[] = []
  const child = Object.assign(new EventEmitter(), {
    ...{ stdout, pid: 1, exitCode: null, signalCode: null },
    kill: (signal: unknown) => signals.push(signal) > 0,
  })
  return { child, signals, start: () => child as unknown as ChildProcess }
}

describe("a process beside the scenarios of an origin", () => {
  it("is only over after the exit of the process, and not after the signal", async () => {
    const { child, signals, start } = stubborn()
    const done = vi.fn()
    const run = beside(["any"], async () => "used", { limits: LIMITS, start }).then((result) => {
      done()
      return result
    })
    child.stdout.write("rea")
    child.stdout.write("dy\n")
    await vi.waitFor(() => expect(signals).toEqual(["SIGKILL"]))
    await new Promise((resolve) => setImmediate(resolve))
    expect(done).not.toHaveBeenCalled()
    child.emit("exit", null, "SIGKILL")
    expect(await run).toBe("used")
  })

  it("leaves nothing of a real process for the next scenario to see", async () => {
    for (let time = 0; time < 20; time += 1) {
      const pid = await beside(shell("echo ready && exec sleep 5"), async (child) => {
        expect(isVisible(child.pid!)).toBe(true)
        return child.pid!
      })
      expect(isVisible(pid)).toBe(false)
    }
  })

  it("ends the process and keeps the reason when the scenario fails", async () => {
    let pid = 0
    const run = beside(shell("echo ready && exec sleep 5"), async (child) => {
      pid = child.pid!
      throw new Error("the scenario failed")
    })
    await expect(run).rejects.toThrow("the scenario failed")
    expect(isVisible(pid)).toBe(false)
    const { child, start } = stubborn()
    const both = beside(["any"], async () => Promise.reject(new Error("the first reason")), {
      ...{ limits: { ready: 2_000, exit: 20 }, start },
    })
    child.stdout.write("ready\n")
    await expect(both).rejects.toThrow("the first reason")
  })

  it.each([
    ["never starts", ["/nonexistent/program"], /ENOENT/],
    ["ends before it is ready", shell("echo almost; exit 3"), /ended before it was ready.*3/],
    ["is never ready", shell("exec sleep 5"), /not ready after 100 ms/],
  ])("does not wait for one that %s", async (_name, command, reason) => {
    const use = vi.fn(async () => undefined)
    await expect(beside(command, use, { limits: { ready: 100, exit: 2_000 } })).rejects.toThrow(
      reason
    )
    expect(use).not.toHaveBeenCalled()
  })

  it("refuses a result that the process did not wait for, or that it outlived", async () => {
    const early = beside(shell("echo ready"), (child) =>
      vi.waitFor(() => expect(isVisible(child.pid!)).toBe(false))
    )
    await expect(early).rejects.toThrow(/ended before the scenario/)
    const { child, start } = stubborn()
    const late = beside(["any"], async () => "used", { limits: { ready: 2_000, exit: 20 }, start })
    child.stdout.write("ready\n")
    await expect(late).rejects.toThrow(/still running 20 ms after SIGKILL/)
  })
})

describe("a registration that the scenario needs", () => {
  it("stops with the refusal in its own words, and goes on when there is none", () => {
    expect(() => requireRegistered("foreign-namespace", "origin target is in use")).toThrow(
      "foreign-namespace was not registered: origin target is in use"
    )
    expect(() => requireRegistered("foreign-namespace", "registered")).not.toThrow()
  })

  // What the container has: its root, the volume at /data and a process of the scenario before.
  it("is refused while a process of the scenario before still has the volume", () => {
    const volume = "/var/lib/docker/volumes/data/_data"
    const origin = `${volume}/foreign-namespace/origin`
    const own = [
      "1 0 0:50 / / rw - overlay overlay rw",
      `2 1 8:1 ${volume} /data rw - ext4 /dev/sda1 rw`,
    ]
    const before = `3 2 8:1 ${volume}/magic-link/origin/18/docker /data/magic-link/active rw - ext4 /dev/sda1 rw`
    const table = parseMountInfo([...own, before].join("\n"))
    const uses = (mounts: typeof table): boolean =>
      mounts.some(
        (mount) =>
          mount.device === "8:1" &&
          containsPath(mount.root, origin) &&
          isVolumeMount(mount, mounts, parseMountInfo(own.join("\n"))[0])
      )
    expect(uses(table)).toBe(true)
    // Its own mount says nothing of this origin: what counts is the volume that it inherited.
    expect(uses(table.filter(({ mountPoint }) => mountPoint !== "/data"))).toBe(false)
  })

  it("is asked for in every place that needs it, and never where a refusal is the result", () => {
    const path = new URL("./testing/origin-isolation-container.ts", import.meta.url)
    expect(existsSync(path)).toBe(true)
    const source = readFileSync(path, "utf8")
    const required = [...source.matchAll(/requireRegistered\(\s*([^,]+),/g)].map(([, name]) => name)
    expect(required).toEqual([
      "`${name}-late`",
      '"legitimate"',
      '"foreign-namespace"',
      '"official-layout"',
    ])
    // Every process beside goes through the helper, which waits for its exit.
    expect(source).not.toMatch(/\bspawn\(|\.kill\(/)
  })
})
