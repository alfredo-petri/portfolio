// What `pnpm test:e2e` of apps/web starts: Playwright by hand, with the options that choose what
// runs. What the specs print, also while they are loaded, is kept as in the runner of the release.
import { spawn } from "node:child_process"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import {
  openDiagnosticRun,
  refuseUnsafeOptions,
  safeEnvironment,
} from "./suite-playwright-privacy.mts"

const WEB = resolve(import.meta.dirname, "../apps/web")
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const

type Child = {
  once: {
    (event: "error", listener: () => void): unknown
    (event: "close", listener: (code: number | null) => void): unknown
  }
  kill: (signal: "SIGINT") => unknown
}
type Options = { cwd: string; env: NodeJS.ProcessEnv; stdio: ["ignore", number, "ignore"] }

export const runDirect = async (
  options: readonly string[],
  {
    env = process.env,
    start = (args: string[], own: Options): Child => spawn(process.execPath, args, own),
    signals = process as Pick<NodeJS.EventEmitter, "on" | "off">,
    open = openDiagnosticRun,
  } = {}
): Promise<number> => {
  refuseUnsafeOptions(options)
  const diagnostic = open({ mode: env.PORTFOLIO_E2E_MODE ?? "local", suite: "direct" })
  let interrupt: (() => void) | undefined
  try {
    return await new Promise<number>((done, reject) => {
      const child = start([join(WEB, "node_modules/@playwright/test/cli.js"), "test", ...options], {
        cwd: WEB,
        env: { ...safeEnvironment(env), ...diagnostic.env },
        stdio: ["ignore", diagnostic.stdout, "ignore"],
      })
      // Playwright only ends its workers in order on this one.
      interrupt = () => {
        child.kill("SIGINT")
      }
      for (const signal of SIGNALS) signals.on(signal, interrupt)
      child.once("error", () => reject(new Error("Playwright could not be started")))
      child.once("close", (code) => done(code ?? 1))
    })
  } finally {
    diagnostic.close()
    for (const signal of SIGNALS) if (interrupt) signals.off(signal, interrupt)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exitCode = await runDirect(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Playwright could not be started")
    process.exitCode = 1
  }
}
