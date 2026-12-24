// Nginx edge promotion, rollback and retirement orchestrator (Spec 004, 3.1 and 8.4; T15/T32).
// It owns only the generated active include under the dedicated portfolio directory, validates a
// staged candidate tree with `nginx -t -c <config-candidata>` before touching active bytes, switches
// the include with tmp+rename in the same directory, runs `nginx -t` and reload, confirms the new
// worker generation and waits for every previous worker PID to disappear before SIGTERM.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { randomBytes } from "node:crypto"
import { join, relative } from "node:path"

import {
  activeContainerIdFor,
  activeSlotOf,
  assertPromotionAllowed,
  otherSlotOf,
  OrchestratorError,
  parseActiveSlotFromUpstreams,
  renderUpstreams,
  ORPHAN_SLOT_CONTAINER,
  ROLLBACK_SLOT_SIGNALED,
  STATE_CORRUPT,
  STATE_MISSING,
  type EdgeService,
  type ServiceState,
  type Slot,
  type SlotRecord,
  type StateStore,
} from "./state.mts"

export type CommandResult = { readonly ok: boolean; readonly output: string }

export type NginxWorkerGeneration = {
  readonly masterPid: number
  readonly workerPids: readonly number[]
  // Workers still accepting/fulfilling new requests, excluding workers marked "is shutting down"
  // from a previous reload (possibly triggered by another service or externally).
  readonly activeWorkerPids?: readonly number[]
}

export interface NginxController {
  testCandidate(configPath: string): Promise<CommandResult>
  testActive(): Promise<CommandResult>
  reload(): Promise<CommandResult>
  workers(): Promise<NginxWorkerGeneration>
}

export type EdgeSlotInstance = {
  readonly service: EdgeService
  readonly slot: Slot
  readonly digest: string
  readonly generation: number
  readonly containerId: string
}

export interface EdgeSlotRuntime {
  start(input: {
    service: EdgeService
    slot: Slot
    digest: string
    generation: number
  }): Promise<EdgeSlotInstance>
  waitReady(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean>
  isAlive(instance: EdgeSlotInstance): Promise<boolean>
  // Signals SIGTERM once and waits until the process/container is gone, up to timeoutMs.
  terminate(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean>
}

export type StagedConfigDir = {
  readonly hostDir: string
  readonly virtualDir: string
  readonly candidateVirtualDir: string
}

export type NginxPaths = {
  readonly portfolioDir: string
  readonly portfolioVirtualDir: string
  readonly activeIncludeName: string
  readonly mainConfigPath: string
  readonly candidateDir: string
  readonly candidateVirtualDir: string
  // Additional Nginx config directories (e.g. sites-enabled/sites-available) that the candidate
  // main config includes and that must be cloned/rewritten so nginx -t -c validates the candidate
  // active include instead of the live one.
  readonly stagedDirs?: readonly StagedConfigDir[]
}

export type DeployStage =
  | "before-start"
  | "after-ready"
  | "before-candidate-test"
  | "after-candidate-test"
  | "before-rename"
  | "after-rename"
  | "before-active-test"
  | "after-active-test"
  | "before-reload"
  | "after-reload"
  | "before-generation"
  | "after-generation"
  | "before-wait-workers"
  | "after-wait-workers"
  | "before-terminate"
  | "after-terminate"

export type DeployTiming = {
  readonly startupTimeoutMs: number
  readonly reloadTimeoutMs: number
  readonly generationTimeoutMs: number
  readonly retireTimeoutMs: number
  readonly alertAfterMs: number
  readonly terminationTimeoutMs?: number
}

export type EdgeDeployResult = {
  readonly service: EdgeService
  readonly mode: "promotion" | "rollback"
  readonly activeSlot: Slot
  readonly retired: boolean
  readonly drainingSlot: Slot | null
  readonly alert: boolean
  readonly generation: number
}

export type NginxAlert = {
  readonly service: EdgeService
  readonly slot: Slot
  readonly kind: "second-limit-exceeded"
  readonly drainingSince: string
  readonly secondDeadlineAt: string
  readonly observedAt: string
  readonly retireAttempts: number
}

export type NginxEdgeOptions = {
  readonly store: StateStore
  readonly paths: NginxPaths
  readonly controller: NginxController
  readonly runtime: EdgeSlotRuntime
  readonly timing: DeployTiming
  readonly pollIntervalMs?: number
  readonly hook?: (stage: DeployStage) => Promise<void> | void
  readonly atomicWriteHook?: (phase: "before-rename" | "after-rename", path: string) => void
  readonly onAlert?: (alert: NginxAlert) => void
  readonly onLog?: (entry: Readonly<Record<string, unknown>>) => void
}

const failure = (stage: string, error: unknown, details: Record<string, unknown> = {}) =>
  new OrchestratorError(
    "deployment_failed",
    `deploy failed at ${stage}: ${error instanceof Error ? error.message : String(error)}`,
    { stage, cause: error instanceof Error ? error.message : String(error), ...details }
  )

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const withTimeout = async <T,>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> => {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs} ms`)),
      timeoutMs
    )
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const writeBytesRaw = (path: string, bytes: Buffer): void => {
  const temporary = `${path}.${process.pid}.${randomBytes(5).toString("hex")}.tmp`
  try {
    const descriptor = openSync(temporary, "wx", 0o644)
    try {
      writeSync(descriptor, bytes)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

const writeAtomicBytes = (
  path: string,
  bytes: Buffer,
  hook?: (phase: "before-rename" | "after-rename", path: string) => void
): void => {
  const previous = existsSync(path) ? readFileSync(path) : undefined
  const temporary = `${path}.${process.pid}.${randomBytes(5).toString("hex")}.tmp`
  let renamed = false
  try {
    const descriptor = openSync(temporary, "wx", 0o644)
    try {
      writeSync(descriptor, bytes)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    hook?.("before-rename", path)
    renameSync(temporary, path)
    renamed = true
    hook?.("after-rename", path)
  } catch (error) {
    if (!renamed) {
      rmSync(temporary, { force: true })
      throw error
    }
    try {
      if (previous === undefined) rmSync(path, { force: true })
      else writeBytesRaw(path, previous)
    } catch {
      // Inspect the bytes actually on disk; a failed restoration may still have renamed the
      // previous include back before its directory fsync failed.
    }
    let actual: Buffer | undefined
    try {
      actual = readFileSync(path)
    } catch {
      actual = undefined
    }
    if (actual !== undefined && actual.equals(bytes)) return
    throw error
  }
}

const restoreBytes = (path: string, previous: Buffer): void => {
  if (existsSync(path) && readFileSync(path).equals(previous)) return
  writeAtomicBytes(path, previous)
}

const activeWorkerPidsOf = (generation: NginxWorkerGeneration): readonly number[] =>
  generation.activeWorkerPids ?? generation.workerPids

type PathRewrite = { readonly from: string; readonly to: string }

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const rewriteVirtualPaths = (text: string, rewrites: readonly PathRewrite[]): string => {
  const ordered = rewrites
    .filter((rewrite) => rewrite.from && rewrite.from !== rewrite.to)
    .sort((left, right) => right.from.length - left.from.length)
  if (ordered.length === 0) return text
  // One simultaneous pass: replacement output must never be rewritten again by a shorter prefix
  // (for example a candidate virtual path that itself starts with the live portfolio path).
  const replacements = new Map(ordered.map((rewrite) => [rewrite.from, rewrite.to]))
  const expression = new RegExp(ordered.map((rewrite) => escapeRegExp(rewrite.from)).join("|"), "g")
  return text.replace(expression, (matched) => replacements.get(matched) ?? matched)
}

const copyTreeRewritten = (
  source: string,
  destination: string,
  skip: string | undefined,
  rewrites: readonly PathRewrite[]
): void => {
  mkdirSync(destination, { recursive: true })
  for (const entry of readdirSync(source)) {
    const sourcePath = join(source, entry)
    const destinationPath = join(destination, entry)
    if (skip && (sourcePath === skip || sourcePath.startsWith(`${skip}/`))) continue
    const stats = statSync(sourcePath)
    if (stats.isDirectory()) {
      copyTreeRewritten(sourcePath, destinationPath, skip, rewrites)
    } else if (stats.isFile()) {
      const content = readFileSync(sourcePath)
      if (!content.includes(0)) {
        writeFileSync(destinationPath, rewriteVirtualPaths(content.toString("utf8"), rewrites), {
          mode: 0o644,
        })
      } else {
        writeFileSync(destinationPath, content)
      }
    }
  }
}

export class NginxEdgeOrchestrator {
  private readonly options: NginxEdgeOptions
  private readonly pollIntervalMs: number

  constructor(options: NginxEdgeOptions) {
    this.options = options
    this.pollIntervalMs = options.pollIntervalMs ?? 100
  }

  private get clock() {
    return this.options.store.clock
  }

  private get activeIncludePath(): string {
    return join(this.options.paths.portfolioDir, this.options.paths.activeIncludeName)
  }

  private stage(stage: DeployStage): Promise<void> | void {
    return this.options.hook?.(stage)
  }

  async ensureStates(): Promise<Record<EdgeService, ServiceState>> {
    const include = existsSync(this.activeIncludePath)
      ? readFileSync(this.activeIncludePath, "utf8")
      : ""
    const states = {} as Record<EdgeService, ServiceState>
    for (const service of ["web", "api", "rum"] as const) {
      let state: ServiceState
      try {
        state = await this.options.store.readService(service)
      } catch (error) {
        if (error instanceof OrchestratorError && error.code === STATE_MISSING) {
          throw new OrchestratorError(
            STATE_MISSING,
            `persistent slot state with real container IDs is required for ${service}; refusing to invent one`,
            { service }
          )
        }
        throw error
      }
      const activeSlot = activeSlotOf(state)
      if (include) {
        const includeSlot = parseActiveSlotFromUpstreams(include, service)
        if (includeSlot !== activeSlot) {
          throw new OrchestratorError(
            STATE_CORRUPT,
            `active include points ${service} slot ${includeSlot} but persistent state says ${activeSlot}`,
            { service, includeSlot, stateSlot: activeSlot }
          )
        }
      }
      const activeRecord = state.slots[activeSlot]
      if (!activeRecord.containerId || !activeRecord.digest) {
        throw new OrchestratorError(
          STATE_MISSING,
          `slot ${service}/${activeSlot} needs a persisted container ID and digest`,
          { service, slot: activeSlot }
        )
      }
      states[service] = state
    }
    return states
  }

  private async ensureServiceCoherent(service: EdgeService): Promise<ServiceState> {
    const include = existsSync(this.activeIncludePath)
      ? readFileSync(this.activeIncludePath, "utf8")
      : ""
    let state: ServiceState
    try {
      state = await this.options.store.readService(service)
    } catch (error) {
      if (error instanceof OrchestratorError && error.code === STATE_MISSING) {
        throw new OrchestratorError(
          STATE_MISSING,
          `persistent slot state with real container IDs is required for ${service}; refusing to invent one`,
          { service }
        )
      }
      throw error
    }
    const activeSlot = activeSlotOf(state)
    if (include) {
      const includeSlot = parseActiveSlotFromUpstreams(include, service)
      if (includeSlot !== activeSlot) {
        throw new OrchestratorError(
          STATE_CORRUPT,
          `active include points ${service} slot ${includeSlot} but persistent state says ${activeSlot}`,
          { service, includeSlot, stateSlot: activeSlot }
        )
      }
    }
    const activeRecord = state.slots[activeSlot]
    if (!activeRecord.containerId || !activeRecord.digest) {
      throw new OrchestratorError(
        STATE_MISSING,
        `slot ${service}/${activeSlot} needs a persisted container ID and digest`,
        { service, slot: activeSlot }
      )
    }
    return state
  }

  private async withLock<T>(purpose: string, run: () => Promise<T>): Promise<T> {
    const release = await this.options.store.acquireLock(purpose)
    try {
      return await run()
    } finally {
      await release()
    }
  }

  private renderCandidate(
    service: EdgeService,
    states: Record<EdgeService, ServiceState>,
    targetSlot: Slot
  ): string {
    const current = states[service]
    const previousOccupant = otherSlotOf(targetSlot)
    const desired: ServiceState = {
      service,
      slots: {
        ...current.slots,
        [targetSlot]: { ...current.slots[targetSlot], state: "active" },
        [previousOccupant]: { ...current.slots[previousOccupant], state: "retired" },
      } as Record<Slot, SlotRecord>,
    }
    return renderUpstreams({ ...states, [service]: desired })
  }

  private emptyCandidateDirectory(): void {
    const { candidateDir } = this.options.paths
    mkdirSync(candidateDir, { recursive: true })
    for (const entry of readdirSync(candidateDir)) {
      rmSync(join(candidateDir, entry), { recursive: true, force: true })
    }
  }

  private stageCandidate(content: string): string {
    const { paths } = this.options
    this.emptyCandidateDirectory()
    const rewrites: PathRewrite[] = [
      { from: paths.portfolioVirtualDir, to: paths.candidateVirtualDir },
      ...(paths.stagedDirs ?? []).map((directory) => ({
        from: directory.virtualDir,
        to: directory.candidateVirtualDir,
      })),
    ]
    copyTreeRewritten(paths.portfolioDir, paths.candidateDir, paths.candidateDir, rewrites)
    for (const directory of paths.stagedDirs ?? []) {
      const relativeCandidate = relative(paths.candidateVirtualDir, directory.candidateVirtualDir)
      if (relativeCandidate.startsWith("..") || relativeCandidate === "") {
        throw new OrchestratorError(
          STATE_CORRUPT,
          `staged config ${directory.virtualDir} must map inside the candidate directory`
        )
      }
      copyTreeRewritten(
        directory.hostDir,
        join(paths.candidateDir, relativeCandidate),
        undefined,
        rewrites
      )
    }
    const candidateInclude = join(paths.candidateDir, paths.activeIncludeName)
    mkdirSync(join(candidateInclude, ".."), { recursive: true })
    writeFileSync(candidateInclude, content, { mode: 0o644 })
    const main = readFileSync(paths.mainConfigPath)
    writeFileSync(
      join(paths.candidateDir, "nginx.conf"),
      rewriteVirtualPaths(main.toString("utf8"), rewrites),
      { mode: 0o644 }
    )
    this.options.onLog?.({
      event: "deploy.nginx.candidate-staged",
      candidate_config: `${paths.candidateVirtualDir}/nginx.conf`,
    })
    return `${paths.candidateVirtualDir}/nginx.conf`
  }

  private clearCandidate(): void {
    this.emptyCandidateDirectory()
  }

  private async waitForNewGeneration(
    previous: NginxWorkerGeneration,
    timeoutMs: number,
    expectedWorkerCount = Math.max(1, activeWorkerPidsOf(previous).length)
  ): Promise<NginxWorkerGeneration | undefined> {
    const deadline = Date.now() + timeoutMs
    const previousPids = new Set(previous.workerPids)
    for (;;) {
      try {
        const current = await this.options.controller.workers()
        const currentActive = activeWorkerPidsOf(current)
        const newActivePids = currentActive.filter((pid) => !previousPids.has(pid))
        if (
          current.masterPid === previous.masterPid &&
          newActivePids.length >= Math.max(1, expectedWorkerCount)
        ) {
          return current
        }
      } catch {
        // Observability failure follows the same timeout path as an unobserved new generation.
      }
      if (Date.now() >= deadline) return undefined
      await sleep(this.pollIntervalMs)
    }
  }

  private async waitForStableGeneration(
    previous: NginxWorkerGeneration,
    timeoutMs: number,
    expectedWorkerCount: number
  ): Promise<NginxWorkerGeneration | undefined> {
    const deadline = Date.now() + timeoutMs
    const previousPids = new Set(previous.workerPids)
    for (;;) {
      try {
        const current = await this.options.controller.workers()
        const currentActive = activeWorkerPidsOf(current)
        const newActivePids = currentActive.filter((pid) => !previousPids.has(pid))
        if (
          current.masterPid === previous.masterPid &&
          newActivePids.length >= Math.max(1, expectedWorkerCount) &&
          currentActive.length === expectedWorkerCount
        ) {
          return current
        }
      } catch {
        // keep polling until the deadline
      }
      if (Date.now() >= deadline) return undefined
      await sleep(this.pollIntervalMs)
    }
  }

  private async waitForOldWorkersGone(
    previousWorkerPids: readonly number[],
    timeoutMs: number
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      try {
        const current = await this.options.controller.workers()
        if (!current.workerPids.some((pid) => previousWorkerPids.includes(pid))) return true
      } catch {
        // Without an observation the PIDs are not proven absent.
      }
      if (Date.now() >= deadline) return false
      await sleep(this.pollIntervalMs)
    }
  }

  private instanceFromRecord(service: EdgeService, record: SlotRecord): EdgeSlotInstance {
    return {
      service,
      slot: record.slot,
      digest: record.digest ?? "",
      generation: record.generation,
      containerId:
        record.containerId ?? activeContainerIdFor(service, record.slot, record.generation),
    }
  }

  private nextGeneration(state: ServiceState): number {
    return (
      Math.max(
        state.slots.a.generation,
        state.slots.b.generation,
        ...(state.slots.a.drainingProcesses ?? []).map((entry) => entry.generation),
        ...(state.slots.b.drainingProcesses ?? []).map((entry) => entry.generation)
      ) + 1
    )
  }

  async promote(service: EdgeService, digest: string): Promise<EdgeDeployResult> {
    return this.withLock("promote", async () => {
      const states = await this.ensureStates()
      const state = states[service]
      const active = activeSlotOf(state)
      const target = otherSlotOf(active)
      assertPromotionAllowed(state, { kind: "promotion", targetSlot: target })
      return this.swapTo(service, states, {
        mode: "promotion",
        targetSlot: target,
        startNew: true,
        digest,
        generation: this.nextGeneration(state),
      })
    })
  }

  async rollback(service: EdgeService, digest?: string): Promise<EdgeDeployResult> {
    return this.withLock("rollback", async () => {
      const states = await this.ensureStates()
      const state = states[service]
      const active = activeSlotOf(state)
      const draining = (["a", "b"] as const).filter(
        (slot) => state.slots[slot].state === "draining"
      )
      if (draining.length > 0) {
        const target = draining[0]
        if (!target) throw new OrchestratorError("invalid_slot_state", "draining slot is missing")
        assertPromotionAllowed(state, { kind: "rollback", targetSlot: target })
        const record = state.slots[target]
        if (record.terminationSentAt) {
          throw new OrchestratorError(
            ROLLBACK_SLOT_SIGNALED,
            `cannot reactivate ${service} slot ${target}: SIGTERM was already sent to it`,
            {
              service,
              slot: target,
              containerId: record.containerId,
              terminationSentAt: record.terminationSentAt,
            }
          )
        }
        if (!record.containerId || !record.digest) {
          throw new OrchestratorError(
            STATE_MISSING,
            `cannot reactivate ${service} slot ${target} without a real container ID and digest`,
            { service, slot: target }
          )
        }
        const instance = this.instanceFromRecord(service, record)
        const alive = await this.options.runtime.isAlive(instance)
        if (!alive) {
          throw new OrchestratorError(
            "rollback_slot_not_alive",
            `cannot reactivate ${service} slot ${target}: the previous process is no longer alive`,
            { service, slot: target, containerId: instance.containerId }
          )
        }
        return this.swapTo(service, states, {
          mode: "rollback",
          targetSlot: target,
          startNew: false,
          existingInstance: instance,
          generation: record.generation,
          digest: record.digest,
        })
      }
      const target = otherSlotOf(active)
      assertPromotionAllowed(state, { kind: "rollback", targetSlot: target })
      const targetRecord = state.slots[target]
      const rollbackDigest = digest ?? targetRecord.digest
      if (!rollbackDigest) {
        throw new OrchestratorError(
          "rollback_digest_missing",
          `cannot roll back ${service} slot ${target} without its previous digest`,
          { service, slot: target }
        )
      }
      return this.swapTo(service, states, {
        mode: "rollback",
        targetSlot: target,
        startNew: true,
        digest: rollbackDigest,
        generation: this.nextGeneration(state),
      })
    })
  }

  private async swapTo(
    service: EdgeService,
    states: Record<EdgeService, ServiceState>,
    request:
      | {
          readonly mode: "promotion" | "rollback"
          readonly targetSlot: Slot
          readonly startNew: true
          readonly digest: string
          readonly generation: number
        }
      | {
          readonly mode: "rollback"
          readonly targetSlot: Slot
          readonly startNew: false
          readonly existingInstance: EdgeSlotInstance
          readonly generation: number
          readonly digest: string
        }
  ): Promise<EdgeDeployResult> {
    const state = states[service]
    const activeSlot = activeSlotOf(state)
    const previousActiveRecord = state.slots[activeSlot]
    const targetSlot = request.targetSlot
    const previousInclude = readFileSync(this.activeIncludePath)

    let createdTarget: EdgeSlotInstance | undefined
    let currentStage = "startup"
    let activeSwitched = false
    let reloadAttempted = false
    let committed = false
    let workersBeforeForCatch: NginxWorkerGeneration | undefined
    let observedGeneration: NginxWorkerGeneration | undefined
    // Workers still shutting down from any service (or observed externally) are not part of the
    // active generation. The Nginx master and its worker pool are shared by every vhost.
    const knownRetiringPids = new Set<number>(
      (Object.keys(states) as EdgeService[]).flatMap((knownService) =>
        (["a", "b"] as const).flatMap(
          (slot) => states[knownService].slots[slot].retiringWorkerPids ?? []
        )
      )
    )
    let expectedActiveWorkerCount = 1

    const step = async <T,>(stage: string, run: () => Promise<T> | T): Promise<T> => {
      currentStage = stage
      try {
        return await run()
      } catch (error) {
        if (
          error instanceof OrchestratorError &&
          (error.code === "deployment_failed" || error.code === ORPHAN_SLOT_CONTAINER)
        ) {
          throw error
        }
        throw failure(stage, error, { service, mode: request.mode, targetSlot, activeSlot })
      }
    }

    try {
      let targetInstance: EdgeSlotInstance
      if (request.startNew) {
        await step("before-start", () => this.stage("before-start"))
        targetInstance = await step("startup", () =>
          this.options.runtime.start({
            service,
            slot: targetSlot,
            digest: request.digest,
            generation: request.generation,
          })
        )
        createdTarget = targetInstance
        let ready: boolean
        try {
          ready = await step("readiness", () =>
            withTimeout(
              this.options.runtime.waitReady(targetInstance, this.options.timing.startupTimeoutMs),
              this.options.timing.startupTimeoutMs,
              "slot readiness"
            )
          )
        } catch (error) {
          if (error instanceof OrchestratorError) throw error
          ready = false
        }
        await step("readiness", () => this.stage("after-ready"))
        if (!ready) {
          throw failure(
            "readiness",
            new Error(`${service} slot ${targetSlot} did not become ready`),
            {
              service,
              mode: request.mode,
              targetSlot,
              activeSlot,
            }
          )
        }
      } else {
        targetInstance = request.existingInstance
      }

      const candidateContent = this.renderCandidate(service, states, targetSlot)
      const candidateConfigPath = this.stageCandidate(candidateContent)
      await step("before-candidate-test", () => this.stage("before-candidate-test"))
      const candidateTest = await step("candidate-validation", () =>
        this.options.controller.testCandidate(candidateConfigPath)
      )
      await step("after-candidate-test", () => this.stage("after-candidate-test"))
      if (!candidateTest.ok) {
        throw failure("candidate-validation", new Error(candidateTest.output), {
          service,
          mode: request.mode,
          targetSlot,
          activeSlot,
        })
      }

      const workersBefore = await step("worker-generation", () => this.options.controller.workers())
      workersBeforeForCatch = workersBefore
      expectedActiveWorkerCount = Math.max(
        1,
        activeWorkerPidsOf(workersBefore).filter((pid) => !knownRetiringPids.has(pid)).length
      )

      await step("rename", () => this.stage("before-rename"))
      await step("rename", async () => {
        writeAtomicBytes(
          this.activeIncludePath,
          Buffer.from(candidateContent, "utf8"),
          this.options.atomicWriteHook
        )
      })
      activeSwitched = true
      await step("rename", () => this.stage("after-rename"))

      await step("active-test", () => this.stage("before-active-test"))
      const activeTest = await step("active-test", () => this.options.controller.testActive())
      await step("active-test", () => this.stage("after-active-test"))
      if (!activeTest.ok) {
        throw failure("active-test", new Error(activeTest.output), {
          service,
          mode: request.mode,
          targetSlot,
          activeSlot,
        })
      }

      await step("reload", () => this.stage("before-reload"))
      if (!request.startNew) {
        await step("rollback-guard-save", async () => {
          const stateNow = await this.options.store.readService(service)
          const targetRecord = stateNow.slots[targetSlot]
          if (targetRecord.state === "draining") {
            const now = this.clock.now().toISOString()
            await this.options.store.saveSlot({
              ...targetRecord,
              retirementBlockedAt: now,
              retirementBaselinePids: [...workersBefore.workerPids],
              updatedAt: now,
            })
          }
        })
      }
      reloadAttempted = true
      const reload = await step("reload", () =>
        withTimeout(
          this.options.controller.reload(),
          this.options.timing.reloadTimeoutMs,
          "nginx reload"
        )
      )
      await step("reload", () => this.stage("after-reload"))
      if (!reload.ok) {
        throw failure("reload", new Error(reload.output), {
          service,
          mode: request.mode,
          targetSlot,
          activeSlot,
        })
      }

      await step("worker-generation", () => this.stage("before-generation"))
      const newGeneration = await step("worker-generation", () =>
        this.waitForNewGeneration(
          workersBefore,
          this.options.timing.generationTimeoutMs,
          expectedActiveWorkerCount
        )
      )
      observedGeneration = newGeneration
      await step("worker-generation", () => this.stage("after-generation"))
      if (!newGeneration) {
        throw failure(
          "worker-generation",
          new Error("new Nginx worker generation was not observed before the deadline"),
          { service, mode: request.mode, targetSlot, activeSlot }
        )
      }
      this.clearCandidate()

      // Persist the successful switch before waiting for the old workers. The old slot stays in
      // draining and keeps its process alive until every old Nginx worker PID is gone.
      const drainingSince = this.clock.now()
      const firstDeadlineAt = new Date(
        drainingSince.getTime() + this.options.timing.retireTimeoutMs
      )
      const secondDeadlineAt = new Date(
        firstDeadlineAt.getTime() + this.options.timing.alertAfterMs
      )
      const newActive: SlotRecord = {
        service,
        slot: targetSlot,
        state: "active",
        digest: request.digest,
        generation: request.generation,
        containerId: targetInstance.containerId,
        updatedAt: drainingSince.toISOString(),
        retireAttempts: 0,
      }
      const drainingRecord: SlotRecord = {
        service,
        slot: activeSlot,
        state: "draining",
        digest: previousActiveRecord.digest,
        generation: previousActiveRecord.generation,
        containerId: previousActiveRecord.containerId,
        updatedAt: drainingSince.toISOString(),
        drainingSince: drainingSince.toISOString(),
        firstDeadlineAt: firstDeadlineAt.toISOString(),
        secondDeadlineAt: secondDeadlineAt.toISOString(),
        alertedAt: null,
        retireAttempts: 0,
        retiringWorkerPids: [...workersBefore.workerPids],
      }
      const switched: ServiceState = {
        service,
        slots: {
          ...state.slots,
          [activeSlot]: drainingRecord,
          [targetSlot]: newActive,
        } as Record<Slot, SlotRecord>,
      }
      await step("state-save", () => this.options.store.saveService(switched))
      committed = true
      this.options.onLog?.({
        event: "deploy.nginx.reload",
        service,
        mode: request.mode,
        active_slot: targetSlot,
        draining_slot: activeSlot,
        old_worker_pids: workersBefore.workerPids,
        new_worker_pids: newGeneration.workerPids,
      })

      await step("before-wait-workers", () => this.stage("before-wait-workers"))
      const gone = await step("retire", () =>
        this.waitForOldWorkersGone(workersBefore.workerPids, this.options.timing.retireTimeoutMs)
      )
      await step("after-wait-workers", () => this.stage("after-wait-workers"))
      if (!gone) {
        const attempt = this.recordRetireAttempt(service, activeSlot, drainingRecord)
        await step("retire-deferred-save", () => this.options.store.saveSlot(attempt.record))
        return {
          service,
          mode: request.mode,
          activeSlot: targetSlot,
          retired: false,
          drainingSlot: activeSlot,
          alert: attempt.alert,
          generation: request.generation,
        }
      }

      const retirement = await this.retireOldSlot(service, activeSlot, drainingRecord)
      return {
        service,
        mode: request.mode,
        activeSlot: targetSlot,
        retired: retirement.retired,
        drainingSlot: retirement.retired ? null : activeSlot,
        alert: retirement.alert,
        generation: request.generation,
      }
    } catch (error) {
      if (committed) {
        // The active include already points to the new live slot and the state was persisted
        // atomically. Never restore the include to the old slot or terminate the loaded new slot.
        this.clearCandidate()
        if (error instanceof OrchestratorError && error.code === "deployment_failed") throw error
        throw failure(currentStage, error, {
          service,
          mode: request.mode,
          targetSlot,
          activeSlot,
        })
      }
      // A failed reload may have loaded new Nginx workers that serve the failed target or the
      // draining rollback slot. Record them before restore/termination so retire() can never
      // signal a slot that is still serving requests. Without fresh observation the PIDs stay
      // unknown and retirement/target cleanup remains blocked.
      const beforePids = workersBeforeForCatch
        ? new Set(workersBeforeForCatch.workerPids)
        : undefined
      let exposedPids: number[] | undefined
      if (reloadAttempted && beforePids) {
        try {
          const current = await this.options.controller.workers()
          exposedPids = current.workerPids.filter((pid) => !beforePids.has(pid))
        } catch {
          if (observedGeneration) {
            exposedPids = activeWorkerPidsOf(observedGeneration).filter(
              (pid) => !beforePids.has(pid)
            )
          }
        }
      }
      // Pre-commit failure: the old slot has never been signalled. Restore exact previous bytes
      // and confirm the previous configuration is loaded before stopping a failed new target.
      let restoreConfirmed = !reloadAttempted
      let restoredGeneration: NginxWorkerGeneration | undefined
      try {
        if (activeSwitched) restoreBytes(this.activeIncludePath, previousInclude)
        if (reloadAttempted) {
          restoreConfirmed = false
          let workersBeforeRestore: NginxWorkerGeneration | undefined
          try {
            workersBeforeRestore = await withTimeout(
              this.options.controller.workers(),
              this.options.timing.reloadTimeoutMs,
              "nginx workers before restore"
            )
            if (exposedPids === undefined && beforePids) {
              exposedPids = workersBeforeRestore.workerPids.filter((pid) => !beforePids.has(pid))
            }
          } catch {
            // best effort; restore reload still runs
          }
          try {
            await withTimeout(
              this.options.controller.testActive(),
              this.options.timing.reloadTimeoutMs,
              "restored nginx -t"
            )
          } catch {
            // best effort; the restore still runs
          }
          let restoredReload: CommandResult | undefined
          try {
            restoredReload = await withTimeout(
              this.options.controller.reload(),
              this.options.timing.reloadTimeoutMs,
              "restored nginx reload"
            )
          } catch {
            // best effort; keep the original failure
          }
          if (restoredReload?.ok && workersBeforeRestore) {
            try {
              restoredGeneration = await this.waitForStableGeneration(
                workersBeforeRestore,
                Math.max(
                  this.options.timing.generationTimeoutMs,
                  this.options.timing.reloadTimeoutMs
                ),
                expectedActiveWorkerCount
              )
              restoreConfirmed = restoredGeneration !== undefined
            } catch {
              restoreConfirmed = false
            }
          }
        }
      } catch {
        restoreConfirmed = false
      }
      if (!committed && reloadAttempted && !request.startNew && exposedPids !== undefined) {
        try {
          const stateNow = await this.options.store.readService(service)
          const targetRecord = stateNow.slots[targetSlot]
          if (targetRecord.state === "draining") {
            const merged = [
              ...new Set([...(targetRecord.retiringWorkerPids ?? []), ...exposedPids]),
            ]
            const recorded: SlotRecord = { ...targetRecord }
            Reflect.deleteProperty(recorded, "retirementBlockedAt")
            Reflect.deleteProperty(recorded, "retirementBaselinePids")
            await this.options.store.saveSlot({
              ...recorded,
              retiringWorkerPids: merged,
              updatedAt: this.clock.now().toISOString(),
            })
          }
        } catch (recordError) {
          this.options.onLog?.({
            event: "deploy.nginx.retiring-workers-save-failed",
            service,
            slot: targetSlot,
            error: recordError instanceof Error ? recordError.message : String(recordError),
          })
        }
      }
      this.clearCandidate()
      if (request.startNew && createdTarget) {
        let exposedGone = !reloadAttempted
        if (reloadAttempted) {
          const waitPids = new Set(exposedPids ?? [])
          if (restoredGeneration) {
            const restoredActive = new Set(activeWorkerPidsOf(restoredGeneration))
            for (const pid of restoredGeneration.workerPids) {
              // Only workers created by this promotion/rollback can have loaded the failed target;
              // unrelated slow workers that already existed before it stay out of the wait.
              if (!restoredActive.has(pid) && !beforePids?.has(pid)) waitPids.add(pid)
            }
          }
          if (restoredGeneration || exposedPids !== undefined) {
            exposedGone =
              waitPids.size === 0
                ? true
                : await this.waitForOldWorkersGone(
                    [...waitPids],
                    this.options.timing.retireTimeoutMs
                  )
          }
        }
        if (!reloadAttempted || (restoreConfirmed && exposedGone)) {
          try {
            await this.options.runtime.terminate(createdTarget, this.terminationTimeout())
          } catch {
            // keep original failure
          }
        } else {
          this.options.onLog?.({
            event: "deploy.nginx.restore-unconfirmed",
            service,
            mode: request.mode,
            target_slot: targetSlot,
            target_left_running: true,
          })
        }
      }
      if (
        error instanceof OrchestratorError &&
        (error.code === "deployment_failed" || error.code === ORPHAN_SLOT_CONTAINER)
      ) {
        throw error
      }
      throw failure(currentStage, error, {
        service,
        mode: request.mode,
        targetSlot,
        activeSlot,
      })
    }
  }

  async retire(service: EdgeService): Promise<{
    readonly service: EdgeService
    readonly slot: Slot | null
    readonly retired: boolean
    readonly alert: boolean
    readonly retireAttempts: number
  }> {
    return this.withLock("retire", async () => {
      const state = await this.ensureServiceCoherent(service)
      const draining = (["a", "b"] as const).filter(
        (slot) => state.slots[slot].state === "draining"
      )
      if (draining.length === 0) {
        return { service, slot: null, retired: true, alert: false, retireAttempts: 0 }
      }
      const slot = draining[0]
      if (!slot) throw new OrchestratorError("invalid_slot_state", "draining slot is missing")
      let record = state.slots[slot]
      let gone = false
      if (record.retirementBlockedAt) {
        try {
          const current = await this.options.controller.workers()
          const baseline = new Set(record.retirementBaselinePids ?? [])
          const suspects = current.workerPids.filter((pid) => !baseline.has(pid))
          const merged = [...new Set([...(record.retiringWorkerPids ?? []), ...suspects])]
          const cleared: SlotRecord = { ...record }
          Reflect.deleteProperty(cleared, "retirementBlockedAt")
          Reflect.deleteProperty(cleared, "retirementBaselinePids")
          const recorded: SlotRecord = {
            ...cleared,
            retiringWorkerPids: merged,
            updatedAt: this.clock.now().toISOString(),
          }
          await this.options.store.saveSlot(recorded)
          record = recorded
          gone = !current.workerPids.some((pid) => merged.includes(pid))
        } catch {
          gone = false
        }
      } else {
        const oldPids = record.retiringWorkerPids ?? []
        if (oldPids.length > 0) {
          try {
            const current = await this.options.controller.workers()
            gone = !current.workerPids.some((pid) => oldPids.includes(pid))
          } catch {
            gone = false
          }
        }
      }
      if (gone) {
        const retirement = await this.retireOldSlot(service, slot, {
          ...record,
          retireAttempts: record.retireAttempts + 1,
        })
        return {
          service,
          slot,
          retired: retirement.retired,
          alert: retirement.alert,
          retireAttempts: record.retireAttempts + 1,
        }
      }
      const attempt = this.recordRetireAttempt(service, slot, record)
      await this.options.store.saveSlot(attempt.record)
      if (!attempt.alert) {
        this.options.onLog?.({
          event: "deploy.nginx.retire-deferred",
          service,
          slot,
          reason: record.terminationSentAt ? "termination_pending" : "old_worker_pids_alive",
          attempt: attempt.record.retireAttempts,
          alert: false,
        })
      }
      return {
        service,
        slot,
        retired: false,
        alert: attempt.alert,
        retireAttempts: attempt.record.retireAttempts,
      }
    })
  }

  private terminationTimeout(): number {
    return this.options.timing.terminationTimeoutMs ?? 10_000
  }

  private recordRetireAttempt(
    service: EdgeService,
    slot: Slot,
    record: SlotRecord
  ): { readonly record: SlotRecord; readonly alert: boolean } {
    const now = this.clock.now()
    const observedAt = now.toISOString()
    const deadline = record.secondDeadlineAt ? Date.parse(record.secondDeadlineAt) : Number.NaN
    const alertNow =
      record.alertedAt == null && Number.isFinite(deadline) && now.getTime() >= deadline
    const attempt = record.retireAttempts + 1
    if (alertNow) {
      this.options.onAlert?.({
        service,
        slot,
        kind: "second-limit-exceeded",
        drainingSince: record.drainingSince ?? record.updatedAt,
        secondDeadlineAt: record.secondDeadlineAt ?? observedAt,
        observedAt,
        retireAttempts: attempt,
      })
      this.options.onLog?.({
        event: "deploy.nginx.alert",
        service,
        slot,
        reason: "second_limit_exceeded",
        attempt,
      })
      this.options.onLog?.({
        event: "deploy.nginx.retire-deferred",
        service,
        slot,
        reason: record.terminationSentAt ? "termination_pending" : "old_worker_pids_alive",
        attempt,
        alert: true,
      })
    }
    return {
      alert: alertNow,
      record: {
        ...record,
        updatedAt: observedAt,
        retireAttempts: attempt,
        ...(alertNow ? { alertedAt: observedAt } : {}),
      },
    }
  }

  private async retireOldSlot(
    service: EdgeService,
    slot: Slot,
    initialRecord: SlotRecord
  ): Promise<{ readonly retired: boolean; readonly alert: boolean }> {
    const instance = this.instanceFromRecord(service, initialRecord)
    if (initialRecord.terminationSentAt) {
      // A SIGNAL already went to this draining process. Never send a second SIGTERM and never let
      // rollback reactivate it; only observe whether it finished exiting.
      let alive: boolean
      try {
        alive = await this.options.runtime.isAlive(instance)
      } catch {
        alive = true
      }
      if (alive) {
        try {
          const state = await this.options.store.readService(service)
          const current = state.slots[slot]
          const attempt = this.recordRetireAttempt(service, slot, current)
          await this.options.store.saveSlot(attempt.record)
          return { retired: false, alert: attempt.alert }
        } catch (error) {
          throw failure("retire-state-save", error, { service, slot })
        }
      }
      try {
        const retired = await this.markRetired(service, slot, initialRecord)
        return { retired, alert: false }
      } catch (error) {
        throw failure("retired-state-save", error, { service, slot })
      }
    }

    try {
      await this.stage("before-terminate")
    } catch (error) {
      throw failure("before-terminate", error, { service, slot })
    }
    const signaledAt = this.clock.now().toISOString()
    const marked: SlotRecord = {
      ...initialRecord,
      terminationSentAt: signaledAt,
      updatedAt: signaledAt,
    }
    // Record the signal durably before sending it: a crash or failed later write can never make a
    // retry signal the old slot twice, and a failed write here aborts before any SIGTERM.
    try {
      await this.options.store.saveSlot(marked)
    } catch (error) {
      throw failure("signal-state-save", error, { service, slot })
    }
    let exited: boolean
    let terminateError: unknown
    try {
      exited = await this.options.runtime.terminate(instance, this.terminationTimeout())
    } catch (error) {
      terminateError = error
      exited = false
    }
    if (terminateError !== undefined) {
      this.options.onLog?.({
        event: "deploy.nginx.terminate-failed",
        service,
        slot,
        container_id: instance.containerId,
        error: terminateError instanceof Error ? terminateError.message : String(terminateError),
      })
    }
    let afterTerminateError: unknown
    try {
      await this.stage("after-terminate")
    } catch (error) {
      afterTerminateError = error
    }
    if (!exited) {
      let attempt: { readonly record: SlotRecord; readonly alert: boolean }
      try {
        const state = await this.options.store.readService(service)
        const current = state.slots[slot]
        attempt = this.recordRetireAttempt(service, slot, current)
        await this.options.store.saveSlot(attempt.record)
      } catch (error) {
        throw failure("retire-state-save", error, { service, slot })
      }
      if (afterTerminateError) {
        throw failure("after-terminate", afterTerminateError, {
          service,
          slot,
          alert: attempt.alert,
        })
      }
      return { retired: false, alert: attempt.alert }
    }
    let retired: boolean
    try {
      retired = await this.markRetired(service, slot, marked)
    } catch (error) {
      throw failure("retired-state-save", error, { service, slot })
    }
    if (afterTerminateError) {
      throw failure("after-terminate", afterTerminateError, { service, slot, retired })
    }
    return { retired, alert: false }
  }

  private async markRetired(
    service: EdgeService,
    slot: Slot,
    drainingRecord: SlotRecord
  ): Promise<boolean> {
    const state = await this.options.store.readService(service)
    const now = this.clock.now().toISOString()
    const retired: SlotRecord = {
      service,
      slot,
      state: "retired",
      digest: drainingRecord.digest,
      generation: drainingRecord.generation,
      containerId: drainingRecord.containerId,
      updatedAt: now,
      retireAttempts: drainingRecord.retireAttempts + 1,
      ...(drainingRecord.terminationSentAt
        ? { terminationSentAt: drainingRecord.terminationSentAt }
        : {}),
    }
    const nextState: ServiceState = {
      service,
      slots: { ...state.slots, [slot]: retired } as Record<Slot, SlotRecord>,
    }
    await this.options.store.saveService(nextState)
    this.options.onLog?.({
      event: "deploy.nginx.retired",
      service,
      slot,
      retire_attempts: retired.retireAttempts,
    })
    return true
  }
}
