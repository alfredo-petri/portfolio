import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"

const lifecycleUrl = pathToFileURL(
  new URL("./release-e2e-lifecycle.mts", import.meta.url).pathname
).href

const waitForFile = async (path: string, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
  }
}

const childSource = `
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { runReleaseLifecycle } from ${JSON.stringify(lifecycleUrl)}

const base = process.env.TEST_BASE
const root = join(base, "stack-root")
const marker = (name) => writeFileSync(join(root, name), "present")
const sleep = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
let stopped = false
const stack = {
  async stop() {
    if (stopped) return
    stopped = true
    rmSync(root, { recursive: true, force: true })
    writeFileSync(join(base, "stopped"), "yes")
  },
}
await runReleaseLifecycle({
  createStack: async (onCreate) => {
    mkdirSync(root, { recursive: true })
    onCreate(stack)
    marker("temp")
    await sleep(100)
    marker("container")
    await sleep(100)
    marker("network")
    await sleep(10_000)
    return stack
  },
  run: async () => {
    marker("run")
  },
})
`

describe("release E2E signal cleanup during startup", () => {
  for (const [signal, code, marker] of [
    ["SIGTERM", 143, "container"],
    ["SIGINT", 130, "temp"],
  ] as const) {
    it(`cleans the stack on ${signal} while createReleaseStack is starting`, async () => {
      const base = mkdtempSync(join(tmpdir(), "portfolio-lifecycle-"))
      try {
        const child = spawn(process.execPath, ["--input-type=module", "-e", childSource], {
          env: { ...process.env, TEST_BASE: base },
          stdio: "pipe",
        })
        let stderr = ""
        child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
        await waitForFile(join(base, "stack-root", marker))
        child.kill(signal)
        const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolveExit) => {
            child.once("exit", (exitCode, exitSignal) =>
              resolveExit({ code: exitCode, signal: exitSignal })
            )
          }
        )
        assert.equal(exit.code, code, stderr)
        assert.equal(existsSync(join(base, "stopped")), true)
        assert.equal(existsSync(join(base, "stack-root")), false)
      } finally {
        rmSync(base, { recursive: true, force: true })
      }
    })
  }
})
