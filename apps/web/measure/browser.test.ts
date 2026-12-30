import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { openBrowser } from "./browser.ts"

const directory = mkdtempSync(join(tmpdir(), "portfolio-browser-"))
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(directory, { recursive: true, force: true })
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
})
