// CI/local entrypoint for the release-image Playwright E2E (Spec 004, T17/T20/T33, Q6(i)).
// Reuses the images built once by the release images job (state file written by
// release-images.integration.test.mts) and never starts astro preview.
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import {
  createReleaseStack,
  PAGE_ORIGINS,
  ROOT,
  type ReleaseMode,
  type ReleaseStack,
} from "./release-e2e-stack.mts"
import { parseFlags } from "./release-descriptor.mts"
import { runReleaseLifecycle } from "./release-e2e-lifecycle.mts"
import { openDiagnosticRun, safeEnvironment } from "./suite-playwright-privacy.mts"

const PLAYWRIGHT_KILL_GRACE_MS = 5_000
const PLAYWRIGHT_GROUP_TOKEN_ENV = "PORTFOLIO_E2E_PROCESS_GROUP_TOKEN"
const GROUP_CLEANUP_MARGIN_MS = 2_000
const GROUP_EMPTY_POLL_MS = 20

type PlaywrightSignal = "SIGINT" | "SIGTERM" | "SIGHUP"

export type GroupEntry = {
  readonly pid: number
  readonly owned: boolean
  readonly zombie: boolean
}

export type ProcReader = {
  list(): string[]
  read(path: string): string
}

const defaultProc: ProcReader = {
  list: () => readdirSync("/proc"),
  read: (path) => readFileSync(path, "utf8"),
}

type ProcStat = { readonly state: string; readonly pgid: number }

const parseProcStat = (stat: string): ProcStat | undefined => {
  const closeIndex = stat.lastIndexOf(")")
  if (closeIndex < 0) return undefined
  const fields = stat.slice(closeIndex + 2).split(" ")
  const state = fields[0]
  const pgid = Number(fields[2])
  if (state === undefined || !Number.isFinite(pgid)) return undefined
  return { state, pgid }
}

export const scanProcessGroup = (
  pgid: number,
  token: string,
  proc: ProcReader = defaultProc
): GroupEntry[] => {
  if (pgid <= 0) return []
  const tokenEntry = `${PLAYWRIGHT_GROUP_TOKEN_ENV}=${token}`
  const entries: GroupEntry[] = []
  for (const name of proc.list()) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    let stat: ProcStat | undefined
    try {
      stat = parseProcStat(proc.read(`/proc/${pid}/stat`))
    } catch {
      continue
    }
    if (!stat || stat.pgid !== pgid) continue
    if (stat.state === "Z") {
      entries.push({ pid, owned: false, zombie: true })
      continue
    }
    let owned = false
    let environRead = false
    try {
      const environ = proc.read(`/proc/${pid}/environ`)
      owned = environ.split("\0").includes(tokenEntry)
      environRead = true
    } catch {
      // /proc hides the environment of a zombie (EACCES): the process may have died between
      // the stat and environ reads. The stat read below classifies it as a zombie instead of
      // dropping it from the scan, so cleanup cannot return while the dead member exists.
    }
    let after: ProcStat | undefined
    try {
      after = parseProcStat(proc.read(`/proc/${pid}/stat`))
    } catch {
      continue
    }
    if (!after || after.pgid !== pgid) continue
    if (after.state === "Z") {
      entries.push({ pid, owned: false, zombie: true })
      continue
    }
    entries.push({ pid, owned: environRead && owned, zombie: false })
  }
  return entries
}

// Signals only a group that currently contains a live member carrying the run's token, so a
// recycled process-group ID from another run is never targeted.
const signalOwnedProcessGroup = (pgid: number, token: string, signal: NodeJS.Signals): void => {
  if (!scanProcessGroup(pgid, token).some((entry) => entry.owned)) return
  try {
    process.kill(-pgid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
}

export const waitForProcessGroupEmpty = async (
  pgid: number,
  token: string,
  timeoutMs: number,
  proc: ProcReader = defaultProc
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  let foreignPolls = 0
  for (;;) {
    const entries = scanProcessGroup(pgid, token, proc)
    if (entries.length === 0) return
    if (!entries.some((entry) => entry.owned) && entries.every((entry) => !entry.zombie)) {
      // A recycled process-group ID can contain only foreign live processes. Confirm on a second
      // poll so one inconsistent read of a dying owned process is never mistaken for a foreign
      // group and never leaves a real member behind.
      foreignPolls += 1
      if (foreignPolls >= 2) return
    } else {
      foreignPolls = 0
    }
    if (Date.now() >= deadline) {
      throw new Error(`Playwright process group ${pgid} did not exit`)
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, GROUP_EMPTY_POLL_MS))
  }
}

const abortError = (signal?: AbortSignal): Error => {
  const reason = signal?.reason
  return new Error(
    `release E2E interrupted by ${reason === "SIGINT" || reason === "SIGTERM" || reason === "SIGHUP" ? reason : "signal"}`
  )
}

export const runStage = <T,>(signal: AbortSignal, stage: () => Promise<T> | T): Promise<T> => {
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolveStage, rejectStage) => {
    let settled = false
    const onAbort = () => finish(() => rejectStage(abortError(signal)))
    const finish = (action: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", onAbort)
      action()
    }
    signal.addEventListener("abort", onAbort, { once: true })
    let result: Promise<T>
    try {
      result = Promise.resolve(stage())
    } catch (error) {
      finish(() => rejectStage(error))
      return
    }
    result.then(
      (value) => finish(() => resolveStage(value)),
      (error) => finish(() => rejectStage(error))
    )
  })
}

export const runPlaywright = (
  stack: ReleaseStack,
  mode: ReleaseMode,
  referencePath: string,
  args: string[] = [],
  signal: AbortSignal,
  killGraceMs = PLAYWRIGHT_KILL_GRACE_MS,
  diagnosticsDirectory?: string
): Promise<void> => {
  if (signal.aborted) {
    return Promise.reject(new Error(`Playwright interrupted for ${mode}`))
  }
  const token = randomBytes(16).toString("hex")
  const env = safeEnvironment(process.env)
  delete env.VERCEL_ENV
  delete env.WEB_RUM
  delete env.WEB_ADAPTER
  const diagnostic = openDiagnosticRun({
    mode,
    suite: args.includes("playwright.content.config.ts") ? "test-image" : "release",
    ...(diagnosticsDirectory === undefined ? {} : { diagnosticsDirectory }),
  })
  return new Promise<void>((resolveRun, rejectRun) => {
    const child = spawn(
      "pnpm",
      ["--filter", "@portfolio/web", "exec", "playwright", "test", ...args],
      {
        cwd: ROOT,
        env: {
          ...env,
          ...diagnostic.env,
          [PLAYWRIGHT_GROUP_TOKEN_ENV]: token,
          ASTRO_TELEMETRY_DISABLED: env.ASTRO_TELEMETRY_DISABLED ?? "1",
          PORTFOLIO_E2E_BASE_URL: `https://127.0.0.1:${stack.httpsPort}`,
          PORTFOLIO_E2E_NGINX_PORT: String(stack.httpsPort),
          PORTFOLIO_E2E_MODE: mode,
          PORTFOLIO_E2E_PAGE_ORIGIN: PAGE_ORIGINS[mode],
          PORTFOLIO_E2E_VERSION: stack.state.descriptor.version,
          PORTFOLIO_E2E_COMMIT: stack.state.descriptor.commit,
          PORTFOLIO_E2E_PUBLIC_ORIGIN: stack.state.descriptor.publicOrigin,
          PORTFOLIO_E2E_DEPLOYMENT_ENVIRONMENT: stack.state.descriptor.deploymentEnvironment,
          PORTFOLIO_E2E_COLLECTOR_DIR: stack.captureDir,
          PORTFOLIO_E2E_REFERENCE_HTML: referencePath,
        },
        // Nothing that the child prints is shown: the diagnosis is rebuilt from its reporter.
        stdio: ["ignore", diagnostic.stdout, "ignore"],
        detached: true,
      }
    )
    const pgid = child.pid ?? 0
    let settled = false
    let aborted = false
    let finalizing = false
    let exitStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (action: () => void) => {
      if (settled) return
      settled = true
      if (killTimer) clearTimeout(killTimer)
      signal.removeEventListener("abort", onAbort)
      action()
    }
    const finalize = () => {
      if (finalizing || settled) return
      finalizing = true
      void (async () => {
        try {
          if (!aborted) signalOwnedProcessGroup(pgid, token, "SIGKILL")
          await waitForProcessGroupEmpty(
            pgid,
            token,
            aborted ? killGraceMs + GROUP_CLEANUP_MARGIN_MS : GROUP_CLEANUP_MARGIN_MS
          )
        } catch (error) {
          finish(() => rejectRun(error))
          return
        }
        if (aborted) {
          finish(() => rejectRun(new Error(`Playwright interrupted for ${mode}`)))
          return
        }
        const status = exitStatus
        if (status?.code === 0) {
          finish(resolveRun)
          return
        }
        finish(() =>
          rejectRun(
            new Error(
              `Playwright failed for ${mode} (exit ${status?.code ?? status?.signal ?? "unknown"})`
            )
          )
        )
      })()
    }
    const onAbort = () => {
      if (aborted || settled) return
      aborted = true
      const reason = signal.reason
      const forwarded: PlaywrightSignal =
        reason === "SIGINT" || reason === "SIGTERM" || reason === "SIGHUP" ? reason : "SIGTERM"
      try {
        signalOwnedProcessGroup(pgid, token, forwarded)
      } catch (error) {
        finish(() => rejectRun(error))
        return
      }
      killTimer = setTimeout(() => {
        killTimer = undefined
        if (settled) return
        try {
          signalOwnedProcessGroup(pgid, token, "SIGKILL")
        } catch (error) {
          finish(() => rejectRun(error))
        }
      }, killGraceMs)
      finalize()
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
    child.once("error", (error) => finish(() => rejectRun(error)))
    child.once("exit", (code, exitSignal) => {
      exitStatus = { code, signal: exitSignal }
      finalize()
    })
  }).finally(diagnostic.close)
}

export const runReleaseE2E = async ({
  createStack = createReleaseStack,
  playwrightKillGraceMs = PLAYWRIGHT_KILL_GRACE_MS,
  diagnosticsDirectory,
}: {
  createStack?: (onCreate: (stack: ReleaseStack) => void) => Promise<ReleaseStack>
  playwrightKillGraceMs?: number
  diagnosticsDirectory?: string
} = {}): Promise<void> => {
  await runReleaseLifecycle({
    createStack,
    run: async (stack, signal) => {
      const reference = await runStage(signal, () => stack.fetchReferenceHtml())
      const referencePath = join(stack.root, "reference-html.json")
      writeFileSync(referencePath, `${JSON.stringify(reference, null, 2)}\n`)

      // T17 also covers the contact flow through the real API, pg-boss and worker without any UI.
      await runStage(signal, () => stack.verifyContactFlow())

      stack.clearCollector()
      const run = (mode: ReleaseMode, args: string[]) =>
        runPlaywright(
          stack,
          mode,
          referencePath,
          args,
          signal,
          playwrightKillGraceMs,
          diagnosticsDirectory
        )
      await run("production", [])
      await runStage(signal, () => stack.stopGatewayAndAssertMetric("production"))

      for (const mode of ["preview", "isolated", "development"] as const) {
        await runStage(signal, () => stack.setMode(mode))
        stack.clearCollector()
        const args =
          mode === "development"
            ? ["e2e/release-t33.spec.ts", "--project=desktop"]
            : ["e2e/release-rum.spec.ts", "e2e/release-t33.spec.ts", "--project=desktop"]
        await run(mode, args)
        if (mode !== "development") {
          await runStage(signal, () => stack.stopGatewayAndAssertMetric(mode))
        }
      }
    },
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  parseFlags(process.argv.slice(2), [])
  await runReleaseE2E()
}
