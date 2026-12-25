// CI/local entrypoint for the release-image Playwright E2E (Spec 004, T17/T20/T33, Q6(i)).
// Reuses the images built once by the release images job (state file written by
// release-images.integration.test.mts) and never starts astro preview.
import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import { createReleaseStack, PAGE_ORIGINS, ROOT, type ReleaseMode } from "./release-e2e-stack.mts"

const runPlaywright = (
  stack: Awaited<ReturnType<typeof createReleaseStack>>,
  mode: ReleaseMode,
  referencePath: string,
  args: string[] = []
): void => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.VERCEL_ENV
  delete env.WEB_RUM
  delete env.WEB_ADAPTER
  const result = spawnSync(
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
    }
  )
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Playwright failed for ${mode} (exit ${result.status})`)
}

let stack: Awaited<ReturnType<typeof createReleaseStack>> | undefined
let stopping = false
const stop = async () => {
  if (stopping) return
  stopping = true
  try {
    await stack?.stop()
  } finally {
    stack = undefined
  }
}
process.once("SIGINT", () => void stop().finally(() => process.exit(130)))
process.once("SIGTERM", () => void stop().finally(() => process.exit(143)))

try {
  stack = await createReleaseStack()
  const reference = await stack.fetchReferenceHtml()
  const referencePath = join(stack.root, "reference-html.json")
  writeFileSync(referencePath, `${JSON.stringify(reference, null, 2)}\n`)

  // T17 also covers the contact flow through the real API, pg-boss and worker without any UI.
  await stack.verifyContactFlow()

  stack.clearCollector()
  runPlaywright(stack, "production", referencePath)
  await stack.stopGatewayAndAssertMetric("production")

  for (const mode of ["preview", "isolated", "development"] as const) {
    await stack.setMode(mode)
    stack.clearCollector()
    const args =
      mode === "development"
        ? ["e2e/release-t33.spec.ts", "--project=desktop"]
        : ["e2e/release-rum.spec.ts", "e2e/release-t33.spec.ts", "--project=desktop"]
    runPlaywright(stack, mode, referencePath, args)
    if (mode !== "development") await stack.stopGatewayAndAssertMetric(mode)
  }
} finally {
  await stop()
}
