import { readFileSync } from "node:fs"

import { afterEach, describe, expect, it } from "vitest"

import { runGroup } from "./testing/processes.ts"

const isAlive = (pid: number): boolean => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return stat[stat.lastIndexOf(")") + 2] !== "Z"
  } catch {
    return false
  }
}

describe("processes of the tests", () => {
  // The grandchild keeps the output open: waiting for it would hold the test for good.
  const LOOP = "bash -c 'echo $$; while :; do :; done'"
  let grandchild = 0
  afterEach(() => {
    // Only what this test started, and only when it failed.
    if (grandchild > 0 && isAlive(grandchild)) process.kill(grandchild, "SIGKILL")
    grandchild = 0
  })

  it.each([
    ["the program waits for it", `${LOOP} & wait`],
    ["the program loops too", `${LOOP} & while :; do :; done`],
    // As the commands start pg_dump and pg_restore.
    ["it has a group of its own", `setsid ${LOOP} & wait`],
  ])("kills a grandchild that never ends when %s, at the deadline", async (_, script) => {
    const started = performance.now()
    const { status, stdout } = await runGroup("bash", ["-c", script], { timeout: 700 })
    grandchild = Number(stdout)
    expect(grandchild).toBeGreaterThan(0)
    expect(status).toBeNull()
    expect(performance.now() - started).toBeLessThan(5_000)
    expect(isAlive(grandchild)).toBe(false)
  })

  it("kills a program that never stops writing, before it fills the memory", async () => {
    const started = performance.now()
    const { status, stdout } = await runGroup("yes", [], { timeout: 30_000 })
    expect(status).toBeNull()
    expect(stdout.length).toBeLessThan(20_000_000)
    expect(performance.now() - started).toBeLessThan(5_000)
  })

  it("kills what a program that ended leaves behind, without waiting for the deadline", async () => {
    const started = performance.now()
    const script = `${LOOP} & sleep 0.3; echo done >&2`
    const { status, stdout, stderr } = await runGroup("bash", ["-c", script], { timeout: 30_000 })
    grandchild = Number(stdout)
    expect(grandchild).toBeGreaterThan(0)
    expect({ status, stderr }).toEqual({ status: 0, stderr: "done\n" })
    expect(performance.now() - started).toBeLessThan(5_000)
    expect(isAlive(grandchild)).toBe(false)
  })
})
