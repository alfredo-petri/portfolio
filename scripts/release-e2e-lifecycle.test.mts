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
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { runReleaseLifecycle } from ${JSON.stringify(lifecycleUrl)}

const base = process.env.TEST_BASE
const root = join(base, "stack-root")
const sleep = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
let stopPromise
const stack = {
  stop() {
    if (stopPromise) return stopPromise
    writeFileSync(join(base, "stopping"), "yes")
    stopPromise = (async () => {
      for (const resource of ["temp", "container", "network"]) {
        rmSync(join(root, resource), { recursive: true, force: true })
        writeFileSync(join(base, "removed-" + resource), "yes")
        await sleep(120)
      }
      rmSync(root, { recursive: true, force: true })
      writeFileSync(join(base, "stopped"), "yes")
    })()
    return stopPromise
  },
}
await runReleaseLifecycle({
  createStack: async (onCreate) => {
    mkdirSync(root, { recursive: true })
    onCreate(stack)
    for (const resource of ["temp", "container", "network"]) {
      mkdirSync(join(root, resource), { recursive: true })
      writeFileSync(join(root, resource, "present"), "yes")
    }
    await sleep(10_000)
    return stack
  },
  run: async () => {
    writeFileSync(join(base, "run"), "yes")
  },
})
`

const runSignalCase = async ({
  signals,
  expectedCode,
  marker,
}: {
  signals: NodeJS.Signals[]
  expectedCode: number
  marker: string
}) => {
  const base = mkdtempSync(join(tmpdir(), "portfolio-lifecycle-"))
  try {
    const child = spawn(process.execPath, ["--input-type=module", "-e", childSource], {
      env: { ...process.env, TEST_BASE: base },
      stdio: "pipe",
    })
    let stderr = ""
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit) => {
        child.once("exit", (exitCode, exitSignal) =>
          resolveExit({ code: exitCode, signal: exitSignal })
        )
      }
    )
    await waitForFile(join(base, "stack-root", marker))
    child.kill(signals[0])
    if (signals.length > 1) {
      await waitForFile(join(base, "stopping"))
      await waitForFile(join(base, "removed-temp"))
      for (const repeated of signals.slice(1)) child.kill(repeated)
    }
    const exit = await Promise.race([
      exited,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`child timeout after ${signals.join(",")}`)), 5_000)
      ),
    ])
    assert.equal(exit.code, expectedCode, `${signals.join(",")}: ${stderr}`)
    assert.equal(exit.signal, null, `${signals.join(",")} must exit through the handler: ${stderr}`)
    assert.equal(existsSync(join(base, "stopped")), true, `${signals.join(",")} stopped marker`)
    assert.equal(existsSync(join(base, "stack-root")), false, `${signals.join(",")} residue`)
    assert.equal(existsSync(join(base, "run")), false, `${signals.join(",")} must not run`)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

describe("release E2E signal cleanup during startup", () => {
  for (const [signals, code, marker] of [
    [["SIGTERM", "SIGTERM"] as NodeJS.Signals[], 143, "temp"],
    [["SIGINT", "SIGINT"] as NodeJS.Signals[], 130, "container"],
    [["SIGTERM", "SIGINT"] as NodeJS.Signals[], 143, "temp"],
    [["SIGINT", "SIGTERM"] as NodeJS.Signals[], 130, "container"],
    [["SIGHUP"] as NodeJS.Signals[], 129, "network"],
  ] as const) {
    it(`cleans the stack on ${signals.join(" + ")} while createReleaseStack is starting`, async () => {
      await runSignalCase({ signals: [...signals], expectedCode: code, marker })
    })
  }
})
