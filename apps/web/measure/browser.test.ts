import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, it, vi } from "vitest"

import { openBrowser } from "./browser.ts"

const directory = mkdtempSync(join(tmpdir(), "portfolio-browser-"))
afterAll(() => rmSync(directory, { recursive: true, force: true }))
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  for (const name of readdirSync(directory)) rmSync(join(directory, name), { recursive: true })
})

/** The processes of this test: the profile, which is in the arguments, is below its own folder. */
const running = () => spawnSync("pgrep", ["-f", directory], { encoding: "utf8" }).stdout.trim()

describe("browser of Lighthouse", () => {
  it("does not outlive an interruption that comes while it starts", async () => {
    // A program in its place that never says its port, and tells when it is asked to end. It ends by
    // itself later than the test, so that a failure does not leave it behind.
    const program = join(directory, "browser")
    writeFileSync(
      program,
      `#!/bin/sh
trap 'echo ended > "${directory}/ended"; exit' TERM
echo started > "${directory}/started"
left=500
while [ "$left" -gt 0 ]; do sleep 0.02; left=$((left - 1)); done
`,
      { mode: 0o755 }
    )
    vi.stubEnv("TMPDIR", directory)
    const control = new AbortController()
    const opening = openBrowser(control.signal, program)
    opening.catch(() => undefined)
    await vi.waitUntil(() => existsSync(join(directory, "started")), 3_000)
    expect(running()).not.toBe("")
    const interrupted = Date.now()
    control.abort("SIGTERM")
    await expect(opening).rejects.toThrow("the measurement was interrupted")
    expect(Date.now() - interrupted).toBeLessThan(5_000)
    expect(running()).toBe("")
    expect(readFileSync(join(directory, "ended"), "utf8")).toBe("ended\n")
    expect(readdirSync(directory).filter((name) => name.startsWith("portfolio-measure-"))).toEqual(
      []
    )
  })

  it("leaves no timer behind, however its start ends", async () => {
    // Programs in its place. Each one ends by itself in a few seconds, whatever happens to the test.
    const program = (name: string, body: string) => {
      const path = join(directory, name)
      writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
      return path
    }
    const wait = "exec sleep 5"
    const listening = 'echo "DevTools listening on ws://127.0.0.1:45123/devtools" >&2'
    vi.stubEnv("TMPDIR", directory)
    // Only counted: none of them has to go off.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

    const { port, close } = await openBrowser(undefined, program("ready", `${listening}\n${wait}`))
    expect(port).toBe(45123)
    expect(vi.getTimerCount(), "ready").toBe(0)
    await close()
    expect(vi.getTimerCount(), "closed").toBe(0)

    // What it wrote is not said, except for the one usual cause.
    const early = (line: string) =>
      openBrowser(undefined, program("early", `echo "${line}" >&2\nexit 3`))
    await expect(early("SENTINEL-7c1e90")).rejects.toThrow(
      /^the browser exited before it was ready$/
    )
    await expect(early("error while loading shared libraries: SENTINEL.so")).rejects.toThrow(
      /^the browser exited before it was ready, because the system has no library that it needs$/
    )
    expect(vi.getTimerCount(), "ended early").toBe(0)

    await expect(openBrowser(undefined, join(directory, "absent"))).rejects.toThrow("ENOENT")
    expect(vi.getTimerCount(), "never started").toBe(0)

    const control = new AbortController()
    const opening = openBrowser(control.signal, program("slow", wait))
    expect(vi.getTimerCount(), "still starting").toBe(1)
    control.abort("SIGTERM")
    await expect(opening).rejects.toThrow("the measurement was interrupted")
    expect(vi.getTimerCount(), "interrupted").toBe(0)
    expect(running()).toBe("")
  })
})
