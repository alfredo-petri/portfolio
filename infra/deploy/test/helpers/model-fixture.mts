// Persistent state, include and Nginx model shared by the orchestrator tests that need real ordering
// or real process deaths.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  NginxEdgeOrchestrator,
  type DeployStage,
  type DeployTiming,
  type NginxAlert,
} from "../../nginx.mts"
import { OrchestratorError, StateStore, renderUpstreams } from "../../state.mts"
import type { CrashRequest } from "./crash-child.mts"
import { NginxModel, type NginxModelOptions } from "./nginx-model.mts"

const SERVICES = ["web", "api", "rum"] as const

export const createModelFixture = async (
  onCleanup: (cleanup: () => void) => void,
  modelOptions: Omit<NginxModelOptions, "includePath" | "file"> = {},
  timing: Partial<DeployTiming> = {},
  pollIntervalMs = 2
) => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-deploy-proof-"))
  onCleanup(() => rmSync(root, { recursive: true, force: true }))
  const portfolioDir = join(root, "portfolio")
  mkdirSync(portfolioDir, { recursive: true })
  const includePath = join(portfolioDir, "upstreams.conf")
  const stateDirectory = join(root, "state")
  let failSave: ((path: string) => boolean) | undefined
  const store = new StateStore({
    directory: stateDirectory,
    beforeWrite: (path) => {
      if (failSave?.(path)) throw new Error("ENOSPC")
    },
  })
  const containers = []
  for (const service of SERVICES) {
    const containerId = `${service}-a-g3`
    await store.ensureService(service, {
      activeSlot: "a",
      activeDigest: "sha256:previous",
      activeContainerId: containerId,
      generation: 3,
    })
    containers.push({
      service,
      slot: "a" as const,
      digest: "sha256:previous",
      generation: 3,
      containerId,
    })
  }
  writeFileSync(
    includePath,
    renderUpstreams({
      web: await store.readService("web"),
      api: await store.readService("api"),
      rum: await store.readService("rum"),
    })
  )
  writeFileSync(join(root, "nginx.conf"), "http { include /etc/nginx/portfolio/upstreams.conf; }\n")
  const paths = {
    portfolioDir,
    portfolioVirtualDir: "/etc/nginx/portfolio",
    activeIncludeName: "upstreams.conf",
    mainConfigPath: join(root, "nginx.conf"),
    candidateDir: join(root, "candidate"),
    candidateVirtualDir: "/etc/nginx/candidate",
  }
  const modelFile = join(root, "model.json")
  const model = new NginxModel({ ...modelOptions, includePath, file: modelFile })
  onCleanup(() => model.dispose())
  for (const container of containers) model.addContainer(container)
  const alerts: NginxAlert[] = []
  const logs: Readonly<Record<string, unknown>>[] = []
  const build = (
    hook?: (stage: DeployStage) => Promise<void> | void,
    target: Pick<NginxModel, "controller" | "runtime"> = model
  ) =>
    new NginxEdgeOrchestrator({
      store,
      paths,
      controller: target.controller,
      runtime: target.runtime,
      pollIntervalMs,
      timing: {
        startupTimeoutMs: 200,
        reloadTimeoutMs: 40,
        generationTimeoutMs: 40,
        retireTimeoutMs: 40,
        alertAfterMs: 40,
        ...timing,
      },
      ...(hook ? { hook } : {}),
      onAlert: (alert) => alerts.push(alert),
      onLog: (entry) => logs.push(entry),
    })
  // Samples where new API requests go for the whole test: undefined would be a 502.
  const routes: (string | undefined)[] = []
  const sampler = setInterval(() => routes.push(model.routedTo("api")), 1)
  onCleanup(() => clearInterval(sampler))
  return {
    root,
    store,
    paths,
    model,
    modelFile,
    includePath,
    stateDirectory,
    alerts,
    logs,
    build,
    routes,
    failSaves: (when: ((path: string) => boolean) | undefined) => {
      failSave = when
    },
    api: async () => (await store.readService("api")).slots,
    reopen: () => new NginxModel({ includePath, file: modelFile }),
  }
}

export type ModelFixture = Awaited<ReturnType<typeof createModelFixture>>

export const assertUninterrupted = (f: ModelFixture) => {
  assert.deepEqual(f.model.violations, [], "no slot may be signalled while a worker can use it")
  assert.ok(f.routes.length > 0)
  assert.equal(f.routes.includes(undefined), false, "every sampled request must reach a live slot")
}

export const failsAt = (stage: string) => (error: unknown) =>
  error instanceof OrchestratorError && error.details["stage"] === stage

// Runs the operation in another process that kills itself with SIGKILL at the requested point.
export const crash = async (
  f: ModelFixture,
  request: Pick<CrashRequest, "operation" | "stage" | "failAt">
): Promise<void> => {
  const child = spawn(
    process.execPath,
    [
      join(import.meta.dirname, "crash-child.mts"),
      JSON.stringify({
        ...request,
        stateDirectory: f.stateDirectory,
        modelFile: f.modelFile,
        includePath: f.includePath,
        paths: f.paths,
      } satisfies CrashRequest),
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  )
  let stderr = ""
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
  const signal = await new Promise((resolve) =>
    child.once("close", (_code, killed) => resolve(killed))
  )
  assert.equal(signal, "SIGKILL", `${request.operation} at ${request.stage}: ${stderr}`)
}
