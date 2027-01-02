import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"

import { scanProcessGroup, waitForProcessGroupEmpty, type ProcReader } from "./release-e2e.mts"

const e2eUrl = pathToFileURL(new URL("./release-e2e.mts", import.meta.url).pathname).href

// Fake Playwright processes run for at most 15 s, and each leader spawns at most one worker.
const FAKE_PROCESS_LIFETIME_MS = "15000"
const PROCESS_TEST_TIMEOUT_MS = 10_000
const STAGE_DELAY_MS = 1_500
const STOP_WAIT_MS = 800

const fakePnpmSource = `#!/usr/bin/env node
const fs = require("node:fs")
const { spawn } = require("node:child_process")
const mode = process.env.FAKE_PLAYWRIGHT_MODE || "plain"
const role = process.env.FAKE_PLAYWRIGHT_ROLE || "leader"
if (role === "worker") {
  fs.writeFileSync(process.env.FAKE_WORKER_PID_FILE, String(process.pid))
  fs.appendFileSync(process.env.FAKE_WORKER_PIDS_FILE, String(process.pid) + "\\n")
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      fs.appendFileSync(process.env.FAKE_WORKER_SIGNALS_FILE, signal + "\\n")
    })
  }
  process.stdout.write("ready\\n")
  setTimeout(() => process.exit(0), Number(process.env.FAKE_PROCESS_LIFETIME_MS || "15000"))
  setInterval(() => {}, 1000)
} else if (mode === "plain") {
  process.exit(0)
} else if (mode === "leak") {
  // A child that tells the text of a page wherever it can.
  const text = "SENTINEL-4b8e2c"
  process.stderr.write(text + "\\n::add-mask::" + text + "\\n")
  const forged = {
    kind: "test",
    project: "desktop",
    browser: "chromium",
    status: "failed",
    durationMs: 1,
    test: { file: "apps/web/e2e/theme.spec.ts", line: 1, column: 1 },
    title: text,
  }
  process.stdout.write(text + "\\n::error::" + text + "\\n" + JSON.stringify(forged) + "\\n")
  const own = fs.mkdtempSync(process.env.PORTFOLIO_E2E_RUN_DIRECTORY + "/portfolio-playwright-")
  fs.mkdirSync(own + "/output")
  fs.writeFileSync(own + "/output/error-context.md", text)
  fs.writeFileSync(own + "/report.json", text)
  fs.writeFileSync(own + "/report.evidence", text)
  fs.writeFileSync(
    process.env.FAKE_CHILD_ENV_FILE,
    JSON.stringify([
      process.env.DEBUG ?? null,
      process.env.PW_TEST_REPORTER ?? null,
      process.env.PORTFOLIO_E2E_RUN_REPORTS ?? null,
    ])
  )
  process.exit(1)
} else {
  const worker = spawn(process.execPath, [__filename], {
    env: { ...process.env, FAKE_PLAYWRIGHT_ROLE: "worker" },
    stdio: ["ignore", "pipe", "ignore"],
  })
  worker.stdout.setEncoding("utf8")
  worker.stdout.once("data", () => {
    fs.writeFileSync(process.env.FAKE_PLAYWRIGHT_PID_FILE, String(process.pid))
    fs.appendFileSync(process.env.FAKE_PLAYWRIGHT_GROUPS_FILE, String(process.pid) + "\\n")
    if (mode === "success") process.exit(0)
    if (mode === "fail") process.exit(1)
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(signal, () => {
        fs.appendFileSync(process.env.FAKE_PLAYWRIGHT_SIGNALS_FILE, signal + "\\n")
        if (mode !== "ignore") process.exit(0)
      })
    }
    fs.writeFileSync(process.env.FAKE_PLAYWRIGHT_READY_FILE, "ready")
  })
  setTimeout(() => process.exit(0), Number(process.env.FAKE_PROCESS_LIFETIME_MS || "15000"))
  setInterval(() => {}, 1000)
}
`

const harnessSource = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { runReleaseE2E } from ${JSON.stringify(e2eUrl)}

const base = process.env.TEST_BASE
const root = join(base, "stack-root")
const captureDir = join(base, "capture")
const groupsFile = join(base, "playwright-groups")
const slowStage = process.env.TEST_SLOW_STAGE || ""
const stageDelayMs = Number(process.env.TEST_STAGE_DELAY_MS || "1500")
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
const record = (name, text = "1") => appendFileSync(join(base, name), text + "\\n")
let stopped = false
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
  async verifyContactFlow() {
    if (slowStage === "verify") {
      record("stage-enter", "verify")
      await sleep(stageDelayMs)
      if (!stopped) record("stage-resume", "verify")
    }
  },
  clearCollector() {},
  async stopGatewayAndAssertMetric(mode) {
    if (slowStage === "gateway" && mode === "production") {
      record("stage-enter", "gateway")
      await sleep(stageDelayMs)
      if (!stopped) record("stage-resume", "gateway")
    }
  },
  async setMode(mode) {
    record("enter-mode", mode)
    if (slowStage === "set-mode" && mode === "preview") {
      record("stage-enter", "set-mode")
      await sleep(stageDelayMs)
      if (!stopped) record("container-created", mode)
    }
  },
  async stop() {
    stopped = true
    let groupAlive = false
    if (existsSync(groupsFile)) {
      for (const line of readFileSync(groupsFile, "utf8").trim().split("\\n").filter(Boolean)) {
        try {
          process.kill(-Number(line), 0)
          groupAlive = true
        } catch {}
      }
    }
    record("stop-order", groupAlive ? "group-alive" : "group-empty")
    record("stop-calls", "stop")
    await sleep(80)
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
  diagnosticsDirectory: join(base, "diagnostics"),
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

const isGroupAlive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

const linesOf = (path: string): string[] =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : []

type FakeCase = {
  base: string
  env: NodeJS.ProcessEnv
  groupsFile: string
  workerPidsFile: string
  stopCallsFile: string
  stopOrderFile: string
}

const setupCase = (
  mode: "plain" | "slow" | "ignore" | "success" | "fail" | "leak",
  extra: Record<string, string> = {}
): FakeCase => {
  const base = mkdtempSync(join(tmpdir(), "p3z-e2e-"))
  const bin = join(base, "bin")
  const pnpmPath = join(bin, "pnpm")
  const groupsFile = join(base, "playwright-groups")
  const workerPidsFile = join(base, "worker-pids")
  mkdirSync(bin, { recursive: true })
  writeFileSync(pnpmPath, fakePnpmSource)
  chmodSync(pnpmPath, 0o755)
  return {
    base,
    groupsFile,
    workerPidsFile,
    stopCallsFile: join(base, "stop-calls"),
    stopOrderFile: join(base, "stop-order"),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      TEST_BASE: base,
      FAKE_PLAYWRIGHT_MODE: mode,
      FAKE_PLAYWRIGHT_PID_FILE: join(base, "playwright.pid"),
      FAKE_PLAYWRIGHT_READY_FILE: join(base, "playwright-ready"),
      FAKE_PLAYWRIGHT_SIGNALS_FILE: join(base, "playwright-signals"),
      FAKE_PLAYWRIGHT_GROUPS_FILE: groupsFile,
      FAKE_WORKER_PID_FILE: join(base, "worker.pid"),
      FAKE_WORKER_PIDS_FILE: workerPidsFile,
      FAKE_WORKER_SIGNALS_FILE: join(base, "worker-signals"),
      FAKE_PROCESS_LIFETIME_MS,
      TEST_KILL_GRACE_MS: "300",
      TEST_STAGE_DELAY_MS: String(STAGE_DELAY_MS),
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
  let stdout = ""
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk
  })
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      child.once("close", (code, signal) => resolveExit({ code, signal }))
    }
  )
  return { child, closed, stderr: () => stderr, stdout: () => stdout }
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

const cleanupCase = (fake: FakeCase, child: ChildProcess, finished: boolean): void => {
  if (!finished && child.pid) {
    killPid(child.pid, true)
    killPid(child.pid)
  }
  for (const line of linesOf(fake.groupsFile)) killPid(Number(line), true)
  for (const line of linesOf(fake.workerPidsFile)) killPid(Number(line))
  rmSync(fake.base, { recursive: true, force: true })
}

const assertZeroResidue = (fake: FakeCase): void => {
  assert.equal(existsSync(join(fake.base, "stack-root")), false, "stack root must be removed")
  assert.equal(existsSync(join(fake.base, "capture")), false, "capture dir must be removed")
  assert.deepEqual(linesOf(fake.stopCallsFile), ["stop"], "stack.stop must be called once")
  assert.deepEqual(
    linesOf(fake.stopOrderFile),
    ["group-empty"],
    "the Playwright group must be empty before stop()"
  )
  for (const line of linesOf(fake.groupsFile)) {
    assert.equal(isGroupAlive(Number(line)), false, `process group ${line} must be empty`)
  }
  for (const line of linesOf(fake.workerPidsFile)) {
    assert.equal(isAlive(Number(line)), false, `worker ${line} must be terminated`)
  }
}

describe("release E2E Playwright child lifecycle", () => {
  for (const [signal, expectedCode] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    for (const target of ["pid", "group"] as const) {
      it(
        `forwards ${signal} sent to the ${target} to a worker that ignores it and stops once with code ${expectedCode}`,
        { timeout: PROCESS_TEST_TIMEOUT_MS },
        async () => {
          const fake = setupCase("slow")
          const { child, closed, stderr } = spawnHarness(fake.env)
          let finished = false
          try {
            await waitForFile(join(fake.base, "playwright-ready"))
            assert.ok(child.pid)
            const startedAt = Date.now()
            if (target === "pid") child.kill(signal)
            else process.kill(-child.pid, signal)
            const exit = await awaitClosed(child, closed)
            const elapsed = Date.now() - startedAt
            finished = true
            assert.equal(exit.code, expectedCode, stderr())
            assert.equal(exit.signal, null, stderr())
            assert.ok(elapsed >= 250, `expected grace before SIGKILL, elapsed ${elapsed} ms`)
            assert.equal(
              readFileSync(join(fake.base, "playwright-signals"), "utf8"),
              `${signal}\n`,
              "leader must receive the forwarded signal"
            )
            assert.equal(
              readFileSync(join(fake.base, "worker-signals"), "utf8"),
              `${signal}\n`,
              "the grandchild must receive the forwarded signal"
            )
            assertZeroResidue(fake)
          } finally {
            cleanupCase(fake, child, finished)
          }
        }
      )
    }
  }

  it(
    "kills a leader and worker that ignore the signal after the grace period",
    { timeout: PROCESS_TEST_TIMEOUT_MS },
    async () => {
      const fake = setupCase("ignore")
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
        assert.equal(readFileSync(join(fake.base, "playwright-signals"), "utf8"), "SIGTERM\n")
        assert.equal(readFileSync(join(fake.base, "worker-signals"), "utf8"), "SIGTERM\n")
        assertZeroResidue(fake)
      } finally {
        cleanupCase(fake, child, finished)
      }
    }
  )

  it(
    "cleans the worker when the leader exits successfully",
    { timeout: PROCESS_TEST_TIMEOUT_MS },
    async () => {
      const fake = setupCase("success")
      const { child, closed, stderr } = spawnHarness(fake.env)
      let finished = false
      try {
        const exit = await awaitClosed(child, closed)
        finished = true
        assert.equal(exit.code, 0, stderr())
        assert.equal(exit.signal, null, stderr())
        assert.equal(linesOf(fake.groupsFile).length, 4, "each Playwright run uses one group")
        assertZeroResidue(fake)
      } finally {
        cleanupCase(fake, child, finished)
      }
    }
  )

  it("cleans the worker when the leader fails", { timeout: PROCESS_TEST_TIMEOUT_MS }, async () => {
    const fake = setupCase("fail")
    const { child, closed, stderr } = spawnHarness(fake.env)
    let finished = false
    try {
      const exit = await awaitClosed(child, closed)
      finished = true
      assert.equal(exit.code, 1, stderr())
      assert.equal(exit.signal, null, stderr())
      assert.match(stderr(), /Playwright failed for production \(exit 1\)/)
      assert.equal(linesOf(fake.groupsFile).length, 1, "production was the only mode reached")
      assertZeroResidue(fake)
    } finally {
      cleanupCase(fake, child, finished)
    }
  })

  it(
    "prints and keeps only rebuilt lines of a failed run, and stays failed",
    { timeout: PROCESS_TEST_TIMEOUT_MS },
    async () => {
      const fake = setupCase("leak", { DEBUG: "pw:api", PW_TEST_REPORTER: "list" })
      const temporaryRoot = join(fake.base, "tmp")
      const childEnvironment = join(fake.base, "child-environment")
      // Of another start: this one, by hand, was asked for no report.
      const inherited = join(fake.base, "inherited")
      mkdirSync(temporaryRoot)
      mkdirSync(inherited)
      for (const name of ["production.json", "production.evidence"]) {
        writeFileSync(join(inherited, name), "kept")
      }
      const { child, closed, stderr, stdout } = spawnHarness({
        ...fake.env,
        TMPDIR: temporaryRoot,
        GITHUB_ACTIONS: "true",
        PORTFOLIO_E2E_REPORT_DIR: inherited,
        PORTFOLIO_E2E_RUN_REPORTS: "1",
        FAKE_CHILD_ENV_FILE: childEnvironment,
      })
      let finished = false
      try {
        const exit = await awaitClosed(child, closed)
        finished = true
        assert.equal(exit.code, 1, stderr())
        assert.match(stderr(), /Playwright failed for production \(exit 1\)/)
        const stored = readFileSync(
          join(fake.base, "diagnostics", "release-production.log"),
          "utf8"
        )
        assert.doesNotMatch(`${stdout()}${stderr()}${stored}`, /SENTINEL|add-mask/)
        for (const text of [stdout(), stored]) {
          assert.match(
            text,
            /^playwright production desktop chromium failed 1ms apps\/web\/e2e\/theme\.spec\.ts:1 route=unknown language=unknown theme=unknown reason=unknown$/m
          )
          assert.match(text, /^::error file=apps\/web\/e2e\/theme\.spec\.ts,line=1::/m)
        }
        assert.deepEqual(
          readdirSync(temporaryRoot).filter((name) => name.startsWith("portfolio-playwright-")),
          [],
          "what the child left goes with the directory of the run"
        )
        assert.deepEqual(
          readdirSync(inherited)
            .sort()
            .map((name) => [name, readFileSync(join(inherited, name), "utf8")]),
          [
            ["production.evidence", "kept"],
            ["production.json", "kept"],
          ]
        )
        assert.equal(readFileSync(childEnvironment, "utf8"), "[null,null,null]")
        assertZeroResidue(fake)
      } finally {
        cleanupCase(fake, child, finished)
      }
    }
  )
})

describe("release E2E process group scan", () => {
  const TOKEN = "run-token"
  const TOKEN_ENTRY = `PORTFOLIO_E2E_PROCESS_GROUP_TOKEN=${TOKEN}`
  const stat = (pid: number, state: string, pgid: number): string =>
    `${pid} (node) ${state} 1 ${pgid} ${pgid} 0 -1 0 0 0 0`
  const permissionDenied = (): Error =>
    Object.assign(new Error("permission denied"), { code: "EACCES" })

  it("keeps a process that turns zombie between the stat and environ reads", () => {
    let statReads = 0
    const proc: ProcReader = {
      list: () => ["4100"],
      read: (path) => {
        if (path === "/proc/4100/stat") {
          statReads += 1
          return stat(4100, statReads === 1 ? "S" : "Z", 4100)
        }
        if (path === "/proc/4100/environ") throw permissionDenied()
        throw new Error(`unexpected read: ${path}`)
      },
    }
    assert.deepEqual(scanProcessGroup(4100, TOKEN, proc), [
      { pid: 4100, owned: false, zombie: true },
    ])
    assert.equal(statReads, 2, "the zombie state must be read again after environ fails")
  })

  it("re-reads stat after an empty or foreign environment before trusting it", () => {
    let statReads = 0
    const proc: ProcReader = {
      list: () => ["4200"],
      read: (path) => {
        if (path === "/proc/4200/stat") {
          statReads += 1
          return stat(4200, statReads === 1 ? "S" : "Z", 4200)
        }
        if (path === "/proc/4200/environ") return "OTHER=value"
        throw new Error(`unexpected read: ${path}`)
      },
    }
    assert.deepEqual(scanProcessGroup(4200, TOKEN, proc), [
      { pid: 4200, owned: false, zombie: true },
    ])
    assert.equal(statReads, 2)
  })

  it("waits for a zombie skipped during a scan to be reaped instead of returning early", async () => {
    let listCalls = 0
    let statReads = 0
    const proc: ProcReader = {
      list: () => {
        listCalls += 1
        return listCalls <= 2 ? ["4300"] : []
      },
      read: (path) => {
        if (path === "/proc/4300/stat") {
          statReads += 1
          return stat(4300, statReads === 1 ? "S" : "Z", 4300)
        }
        if (path === "/proc/4300/environ") throw permissionDenied()
        throw new Error(`unexpected read: ${path}`)
      },
    }
    await waitForProcessGroupEmpty(4300, TOKEN, 1_000, proc)
    assert.equal(listCalls, 3, "the zombie must be observed until the reaped scan")
  })

  it("requires two consecutive polls before treating a group as recycled and foreign", async () => {
    let listCalls = 0
    const proc: ProcReader = {
      list: () => {
        listCalls += 1
        return ["4400"]
      },
      read: (path) => {
        if (path === "/proc/4400/stat") return stat(4400, "S", 4400)
        if (path === "/proc/4400/environ") return "OTHER=value"
        throw new Error(`unexpected read: ${path}`)
      },
    }
    await waitForProcessGroupEmpty(4400, TOKEN, 1_000, proc)
    assert.equal(listCalls, 2)
  })

  it("still times out while an owned process remains alive", async () => {
    let listCalls = 0
    const proc: ProcReader = {
      list: () => {
        listCalls += 1
        return ["4500"]
      },
      read: (path) => {
        if (path === "/proc/4500/stat") return stat(4500, "S", 4500)
        if (path === "/proc/4500/environ") return `HOME=/tmp\0${TOKEN_ENTRY}\0`
        throw new Error(`unexpected read: ${path}`)
      },
    }
    await assert.rejects(
      waitForProcessGroupEmpty(4500, TOKEN, 60, proc),
      /Playwright process group 4500 did not exit/
    )
    assert.ok(listCalls >= 2, "the live owned process must never be treated as gone")
  })
})

describe("release E2E signals outside Playwright", () => {
  const stages = [
    { stage: "verify", expectedModes: [] },
    { stage: "gateway", expectedModes: [] },
    { stage: "set-mode", expectedModes: ["preview"] },
  ] as const

  for (const [signal, expectedCode] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    for (const { stage, expectedModes } of stages) {
      it(
        `stops promptly on ${signal} during ${stage} without starting another mode`,
        { timeout: PROCESS_TEST_TIMEOUT_MS },
        async () => {
          const fake = setupCase("plain", { TEST_SLOW_STAGE: stage })
          const { child, closed, stderr } = spawnHarness(fake.env)
          let finished = false
          try {
            await waitForFile(join(fake.base, "stage-enter"))
            assert.match(readFileSync(join(fake.base, "stage-enter"), "utf8"), new RegExp(stage))
            child.kill(signal)
            await waitForFile(fake.stopCallsFile, STOP_WAIT_MS)
            const exit = await awaitClosed(child, closed, 2_000)
            finished = true
            assert.equal(exit.code, expectedCode, stderr())
            assert.equal(exit.signal, null, stderr())
            assert.deepEqual(
              linesOf(join(fake.base, "enter-mode")),
              [...expectedModes],
              "no new mode may start after the signal"
            )
            assert.equal(
              existsSync(join(fake.base, "container-created")),
              false,
              "the interrupted stage must not create a container"
            )
            assert.equal(
              existsSync(join(fake.base, "stage-resume")),
              false,
              "the interrupted stage must not resume"
            )
            assertZeroResidue(fake)
          } finally {
            cleanupCase(fake, child, finished)
          }
        }
      )
    }
  }
})
