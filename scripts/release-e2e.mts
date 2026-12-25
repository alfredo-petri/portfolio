// CI/local entrypoint for the release-image Playwright E2E (Spec 004, T17/T20/T33, Q6(i)).
// Reuses the images built once by the release images job (state file written by
// release-images.integration.test.mts) and never starts astro preview.
import { spawn, type ChildProcess } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import {
  createReleaseStack,
  PAGE_ORIGINS,
  ROOT,
  type ReleaseMode,
  type ReleaseStack,
} from "./release-e2e-stack.mts"
import { runReleaseLifecycle } from "./release-e2e-lifecycle.mts"

const PLAYWRIGHT_KILL_GRACE_MS = 5_000

type PlaywrightSignal = "SIGINT" | "SIGTERM" | "SIGHUP"

const killProcessGroup = (child: ChildProcess, signal: NodeJS.Signals): void => {
  if (!child.pid) return
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
}

const runPlaywright = (
  stack: ReleaseStack,
  mode: ReleaseMode,
  referencePath: string,
  args: string[] = [],
  signal: AbortSignal,
  killGraceMs = PLAYWRIGHT_KILL_GRACE_MS
): Promise<void> => {
  if (signal.aborted) {
    return Promise.reject(new Error(`Playwright interrupted for ${mode}`))
  }
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.VERCEL_ENV
  delete env.WEB_RUM
  delete env.WEB_ADAPTER
  return new Promise<void>((resolveRun, rejectRun) => {
    const child = spawn(
      "pnpm",
      ["--filter", "@portfolio/web", "exec", "playwright", "test", ...args],
      {
        cwd: ROOT,
        env: {
          ...env,
          ASTRO_TELEMETRY_DISABLED: "1",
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
        stdio: "inherit",
        detached: true,
      }
    )
    let settled = false
    let aborted = false
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const settle = (action: () => void) => {
      if (settled) return
      settled = true
      if (killTimer) clearTimeout(killTimer)
      signal.removeEventListener("abort", forwardSignal)
      action()
    }
    const forwardSignal = () => {
      if (aborted) return
      aborted = true
      const reason = signal.reason
      const forwarded: PlaywrightSignal =
        reason === "SIGINT" || reason === "SIGTERM" || reason === "SIGHUP" ? reason : "SIGTERM"
      killProcessGroup(child, forwarded)
      killTimer = setTimeout(() => {
        killProcessGroup(child, "SIGKILL")
      }, killGraceMs)
    }
    if (signal.aborted) forwardSignal()
    else signal.addEventListener("abort", forwardSignal, { once: true })
    child.once("error", (error) => settle(() => rejectRun(error)))
    child.once("exit", (code, exitSignal) => {
      if (aborted) {
        settle(() => rejectRun(new Error(`Playwright interrupted for ${mode}`)))
        return
      }
      if (code === 0) {
        settle(resolveRun)
        return
      }
      settle(() =>
        rejectRun(
          new Error(`Playwright failed for ${mode} (exit ${code ?? exitSignal ?? "unknown"})`)
        )
      )
    })
  })
}

export const runReleaseE2E = async ({
  createStack = createReleaseStack,
  playwrightKillGraceMs = PLAYWRIGHT_KILL_GRACE_MS,
}: {
  createStack?: (onCreate: (stack: ReleaseStack) => void) => Promise<ReleaseStack>
  playwrightKillGraceMs?: number
} = {}): Promise<void> => {
  await runReleaseLifecycle({
    createStack,
    run: async (stack, signal) => {
      const reference = await stack.fetchReferenceHtml()
      const referencePath = join(stack.root, "reference-html.json")
      writeFileSync(referencePath, `${JSON.stringify(reference, null, 2)}\n`)

      // T17 also covers the contact flow through the real API, pg-boss and worker without any UI.
      await stack.verifyContactFlow()

      stack.clearCollector()
      await runPlaywright(stack, "production", referencePath, [], signal, playwrightKillGraceMs)
      await stack.stopGatewayAndAssertMetric("production")

      for (const mode of ["preview", "isolated", "development"] as const) {
        await stack.setMode(mode)
        stack.clearCollector()
        const args =
          mode === "development"
            ? ["e2e/release-t33.spec.ts", "--project=desktop"]
            : ["e2e/release-rum.spec.ts", "e2e/release-t33.spec.ts", "--project=desktop"]
        await runPlaywright(stack, mode, referencePath, args, signal, playwrightKillGraceMs)
        if (mode !== "development") await stack.stopGatewayAndAssertMetric(mode)
      }
    },
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await runReleaseE2E()
}
