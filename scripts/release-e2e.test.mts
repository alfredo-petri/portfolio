import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"

const e2eUrl = pathToFileURL(new URL("./release-e2e.mts", import.meta.url).pathname).href

const fakePnpmSource = `#!/usr/bin/env node
const fs = require("node:fs")
const mode = process.env.FAKE_PLAYWRIGHT_MODE || "slow"
if (mode === "fail") process.exit(1)
fs.writeFileSync(process.env.FAKE_PLAYWRIGHT_PID_FILE, String(process.pid))
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    fs.appendFileSync(process.env.FAKE_PLAYWRIGHT_SIGNALS_FILE, signal + "\\n")
    if (mode !== "ignore") process.exit(0)
  })
}
fs.writeFileSync(process.env.FAKE_PLAYWRIGHT_READY_FILE, "ready")
setInterval(() => {}, 1000)
`

const harnessSource = `
import { appendFileSync, mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { runReleaseE2E } from ${JSON.stringify(e2eUrl)}

const base = process.env.TEST_BASE
const root = join(base, "stack-root")
const captureDir = join(base, "capture")
const stack = {
  root,
  httpsPort: 8443,
  captureDir,
  state: {
    descriptor: {
      version: "0.4.2",
      commit: "a".repeat(40),
      publicOrigin: "https://alfredopetri.dev.br",
      deploymentEnvironment: "production",
    },
  },
  async fetchReferenceHtml() {
    return { "/": { status: 200, bodyBase64: "" } }
  },
  async verifyContactFlow() {},
  clearCollector() {},
  async stopGatewayAndAssertMetric() {},
  async setMode() {
    appendFileSync(join(base, "set-mode"), "set\\n")
  },
  async stop() {
    appendFileSync(join(base, "stop-calls"), "stop\\n")
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 80))
    rmSync(root, { recursive: true, force: true })
    rmSync(captureDir, { recursive: true, force: true })
  },
}
mkdirSync(root, { recursive: true })
mkdirSync(captureDir, { recursive: true })
await runReleaseE2E({
  createStack: async (onCreate) => {
    onCreate?.(stack)
    return stack
  },
  playwrightKillGraceMs: Number(process.env.TEST_KILL_GRACE_MS ?? "5000"),
})
`

const waitForFile = async (path: string, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
}

const killPid = (pid: number, group = false): void => {
  try {
    process.kill(group ? -pid : pid, "SIGKILL")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

type FakeCase = {
  base: string
  env: NodeJS.ProcessEnv
  playwrightPidFile: string
  signalsFile: string
}

const setupCase = (
  mode: "slow" | "ignore" | "fail",
  extra: Record<string, string> = {}
): FakeCase => {
  const base = mkdtempSync(join(tmpdir(), "p3z-e2e-"))
  const bin = join(base, "bin")
  const pnpmPath = join(bin, "pnpm")
  const playwrightPidFile = join(base, "playwright.pid")
  const signalsFile = join(base, "playwright-signals")
  mkdirSync(bin, { recursive: true })
  writeFileSync(pnpmPath, fakePnpmSource)
  chmodSync(pnpmPath, 0o755)
  return {
    base,
    playwrightPidFile,
    signalsFile,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      TEST_BASE: base,
      FAKE_PLAYWRIGHT_MODE: mode,
      FAKE_PLAYWRIGHT_PID_FILE: playwrightPidFile,
      FAKE_PLAYWRIGHT_READY_FILE: join(base, "playwright-ready"),
      FAKE_PLAYWRIGHT_SIGNALS_FILE: signalsFile,
      TEST_KILL_GRACE_MS: "400",
      ...extra,
    },
  }
}

const spawnHarness = (env: NodeJS.ProcessEnv) => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", harnessSource], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  })
  let stderr = ""
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk
  })
  child.stdout?.resume()
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      child.once("close", (code, signal) => resolveExit({ code, signal }))
    }
  )
  return { child, closed, stderr: () => stderr }
}

const awaitClosed = async (
  child: ChildProcess,
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  timeoutMs = 4_000
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      closed,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out waiting for release E2E process ${child.pid}`)),
          timeoutMs
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const assertZeroResidue = (fake: FakeCase): void => {
  assert.equal(existsSync(join(fake.base, "stack-root")), false, "stack root must be removed")
  assert.equal(existsSync(join(fake.base, "capture")), false, "capture dir must be removed")
  assert.equal(existsSync(join(fake.base, "set-mode")), false, "execution must not continue")
  const stops = readFileSync(join(fake.base, "stop-calls"), "utf8").trim().split("\n")
  assert.deepEqual(stops, ["stop"], "stack.stop must be called once")
  if (existsSync(fake.playwrightPidFile)) {
    const pid = Number(readFileSync(fake.playwrightPidFile, "utf8"))
    assert.ok(Number.isInteger(pid) && pid > 0)
    assert.equal(isAlive(pid), false, "Playwright child must be terminated")
  }
}

describe("release E2E Playwright child lifecycle", () => {
  for (const [signal, expectedCode] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    for (const target of ["pid", "group"] as const) {
      it(`forwards ${signal} sent to the ${target} and stops once with code ${expectedCode}`, async () => {
        const fake = setupCase("slow")
        const { child, closed, stderr } = spawnHarness(fake.env)
        let finished = false
        try {
          await waitForFile(join(fake.base, "playwright-ready"))
          assert.ok(child.pid)
          if (target === "pid") child.kill(signal)
          else process.kill(-child.pid, signal)
          const exit = await awaitClosed(child, closed)
          finished = true
          assert.equal(exit.code, expectedCode, stderr())
          assert.equal(exit.signal, null, stderr())
          const pid = Number(readFileSync(fake.playwrightPidFile, "utf8"))
          assert.equal(isAlive(pid), false, "Playwright child must be terminated")
          assert.equal(
            readFileSync(fake.signalsFile, "utf8"),
            `${signal}\n`,
            "the received signal must be forwarded to Playwright"
          )
          assertZeroResidue(fake)
        } finally {
          if (!finished && child.pid) killPid(child.pid, true)
          if (existsSync(fake.playwrightPidFile)) {
            const pid = Number(readFileSync(fake.playwrightPidFile, "utf8"))
            if (Number.isInteger(pid) && pid > 0) killPid(pid)
          }
          rmSync(fake.base, { recursive: true, force: true })
        }
      })
    }
  }

  it("kills a Playwright child that ignores the signal after the grace period", async () => {
    const fake = setupCase("ignore", { TEST_KILL_GRACE_MS: "300" })
    const { child, closed, stderr } = spawnHarness(fake.env)
    let finished = false
    try {
      await waitForFile(join(fake.base, "playwright-ready"))
      const startedAt = Date.now()
      child.kill("SIGTERM")
      const exit = await awaitClosed(child, closed, 5_000)
      const elapsed = Date.now() - startedAt
      finished = true
      assert.equal(exit.code, 143, stderr())
      assert.equal(exit.signal, null, stderr())
      assert.ok(elapsed >= 250, `expected the grace period before SIGKILL, elapsed ${elapsed} ms`)
      assert.ok(elapsed < 4_000, `expected a deadline termination, elapsed ${elapsed} ms`)
      assert.equal(readFileSync(fake.signalsFile, "utf8"), "SIGTERM\n")
      assertZeroResidue(fake)
    } finally {
      if (!finished && child.pid) killPid(child.pid, true)
      if (existsSync(fake.playwrightPidFile)) {
        const pid = Number(readFileSync(fake.playwrightPidFile, "utf8"))
        if (Number.isInteger(pid) && pid > 0) killPid(pid)
      }
      rmSync(fake.base, { recursive: true, force: true })
    }
  })

  it("keeps the Playwright failure red and stops the stack once", async () => {
    const fake = setupCase("fail")
    const { child, closed, stderr } = spawnHarness(fake.env)
    let finished = false
    try {
      const exit = await awaitClosed(child, closed)
      finished = true
      assert.equal(exit.code, 1, stderr())
      assert.equal(exit.signal, null, stderr())
      assert.match(stderr(), /Playwright failed for production \(exit 1\)/)
      assertZeroResidue(fake)
    } finally {
      if (!finished && child.pid) killPid(child.pid, true)
      rmSync(fake.base, { recursive: true, force: true })
    }
  })
})
