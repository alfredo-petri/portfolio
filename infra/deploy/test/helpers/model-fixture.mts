// Persistent state, include and Nginx model shared by the orchestrator tests that need real ordering
// or real process deaths.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  NginxEdgeOrchestrator,
  type DeployStage,
  type DeployTiming,
  type NginxAlert,
  type NginxEdgeOptions,
} from "../../nginx.mts"
import { OrchestratorError, StateStore, renderUpstreams } from "../../state.mts"
import type { CrashRequest } from "./crash-child.mts"
import { NginxModel, type NginxModelOptions } from "./nginx-model.mts"
import { VirtualTime } from "./virtual-time.mts"

const SERVICES = ["web", "api", "rum"] as const

// The first moment of the virtual time of every fixture.
export const START = Date.parse("2026-12-25T12:00:00.000Z")

// Real time that every call to Docker and to Nginx takes, as on a machine under load.
export type Load = { pauseMs: number }

const outside = <T extends object>(target: T, time: VirtualTime, load: Load): T =>
  Object.fromEntries(
    Object.keys(target).map((name) => [
      name,
      (...args: unknown[]) =>
        time.hold(async () => {
          if (load.pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, load.pauseMs))
          return (target as Record<string, (...input: unknown[]) => Promise<unknown>>)[name]?.(
            ...args
          )
        }),
    ])
  ) as T

type ModelOptions = Omit<NginxModelOptions, "includePath" | "file" | "time">

type FixtureOptions = {
  readonly model?: ModelOptions
  readonly timing?: Partial<DeployTiming>
  readonly pollIntervalMs?: number
}

const newRoot = (onCleanup: (cleanup: () => void) => void): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-deploy-proof-"))
  onCleanup(() => rmSync(root, { recursive: true, force: true }))
  return root
}

export const createModelFixture = async (
  onCleanup: (cleanup: () => void) => void,
  modelOptions: ModelOptions = {},
  timing: Partial<DeployTiming> = {},
  pollIntervalMs = 2
) => {
  const root = newRoot(onCleanup)
  const portfolioDir = join(root, "portfolio")
  mkdirSync(portfolioDir, { recursive: true })
  const store = new StateStore({
    directory: join(root, "state"),
    clock: { now: () => new Date(START) },
  })
  for (const service of SERVICES) {
    await store.ensureService(service, {
      activeSlot: "a",
      activeDigest: "sha256:previous",
      activeContainerId: `${service}-a-g3`,
      generation: 3,
    })
  }
  writeFileSync(
    join(portfolioDir, "upstreams.conf"),
    renderUpstreams({
      web: await store.readService("web"),
      api: await store.readService("api"),
      rum: await store.readService("rum"),
    })
  )
  writeFileSync(join(root, "nginx.conf"), "http { include /etc/nginx/portfolio/upstreams.conf; }\n")
  const fixture = openModelFixture(onCleanup, root, { model: modelOptions, timing, pollIntervalMs })
  for (const service of SERVICES) {
    fixture.model.addContainer({
      service,
      slot: "a",
      digest: "sha256:previous",
      generation: 3,
      containerId: `${service}-a-g3`,
    })
  }
  return fixture
}

// An independent copy of everything that outlives a process: state, include, Nginx and containers.
export const cloneModelFixture = (
  onCleanup: (cleanup: () => void) => void,
  source: ModelFixture,
  options: FixtureOptions = {}
): ModelFixture => {
  const root = newRoot(onCleanup)
  cpSync(source.root, root, { recursive: true })
  return openModelFixture(onCleanup, root, options)
}

const openModelFixture = (
  onCleanup: (cleanup: () => void) => void,
  root: string,
  { model: modelOptions = {}, timing = {}, pollIntervalMs = 2 }: FixtureOptions
) => {
  const portfolioDir = join(root, "portfolio")
  const includePath = join(portfolioDir, "upstreams.conf")
  const stateDirectory = join(root, "state")
  const time = new VirtualTime()
  const load: Load = { pauseMs: Number(process.env.PORTFOLIO_MODEL_PAUSE_MS ?? 0) }
  let failSave: ((path: string) => boolean) | undefined
  const store = new StateStore({
    directory: stateDirectory,
    clock: { now: () => new Date(START + time.now()) },
    beforeWrite: (path) => {
      if (failSave?.(path)) throw new Error("ENOSPC")
    },
  })
  const paths = {
    portfolioDir,
    portfolioVirtualDir: "/etc/nginx/portfolio",
    activeIncludeName: "upstreams.conf",
    mainConfigPath: join(root, "nginx.conf"),
    candidateDir: join(root, "candidate"),
    candidateVirtualDir: "/etc/nginx/candidate",
  }
  const modelFile = join(root, "model.json")
  const model = new NginxModel({ ...modelOptions, includePath, time, file: modelFile })
  onCleanup(() => model.dispose())
  const alerts: NginxAlert[] = []
  const logs: Readonly<Record<string, unknown>>[] = []
  const build = (
    hook?: (stage: DeployStage) => Promise<void> | void,
    target: Pick<NginxModel, "controller" | "runtime"> = model,
    admit?: NginxEdgeOptions["admit"]
  ) =>
    new NginxEdgeOrchestrator({
      store,
      paths,
      time,
      controller: outside(target.controller, time, load),
      runtime: outside(target.runtime, time, load),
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
      ...(admit ? { admit } : {}),
      onAlert: (alert) => alerts.push(alert),
      onLog: (entry) => logs.push(entry),
    })
  // Where new API requests go, whenever the time moves: undefined would be a 502.
  const routes: (string | undefined)[] = []
  let sampled = model
  time.onMove = () => void routes.push(sampled.routedTo("api"))
  return {
    root,
    store,
    paths,
    model,
    modelFile,
    includePath,
    stateDirectory,
    time,
    load,
    alerts,
    logs,
    build,
    routes,
    failSaves: (when: ((path: string) => boolean) | undefined) => {
      failSave = when
    },
    api: async () => (await store.readService("api")).slots,
    // The routes are sampled from the last one opened: the older ones no longer see the changes.
    reopen: () => (sampled = new NginxModel({ includePath, time, file: modelFile })),
  }
}

export type ModelFixture = ReturnType<typeof openModelFixture>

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
