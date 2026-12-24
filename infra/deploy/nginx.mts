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
import { join } from "node:path"

import {
  activeContainerIdFor,
  activeSlotOf,
  assertPromotionAllowed,
  otherSlotOf,
  OrchestratorError,
  parseActiveSlotFromUpstreams,
  renderUpstreams,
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

export type NginxPaths = {
  readonly portfolioDir: string
  readonly portfolioVirtualDir: string
  readonly activeIncludeName: string
  readonly mainConfigPath: string
  readonly candidateDir: string
  readonly candidateVirtualDir: string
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

const writeAtomicBytes = (path: string, bytes: Buffer): void => {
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

const restoreBytes = (path: string, previous: Buffer): void => {
  if (existsSync(path) && readFileSync(path).equals(previous)) return
  writeAtomicBytes(path, previous)
}

const rewriteVirtualPaths = (text: string, from: string, to: string): string => {
  if (!from || from === to) return text
  return text.split(from).join(to)
}

const copyTreeRewritten = (
  source: string,
  destination: string,
  skip: string | undefined,
  from: string,
  to: string
): void => {
  mkdirSync(destination, { recursive: true })
  for (const entry of readdirSync(source)) {
    const sourcePath = join(source, entry)
    const destinationPath = join(destination, entry)
    if (skip && (sourcePath === skip || sourcePath.startsWith(`${skip}/`))) continue
    const stats = statSync(sourcePath)
    if (stats.isDirectory()) {
      copyTreeRewritten(sourcePath, destinationPath, skip, from, to)
    } else if (stats.isFile()) {
      const content = readFileSync(sourcePath)
      if (entry.endsWith(".conf")) {
        writeFileSync(destinationPath, rewriteVirtualPaths(content.toString("utf8"), from, to), {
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
      const activeSlot = include ? parseActiveSlotFromUpstreams(include, service) : "a"
      states[service] = await this.options.store.ensureService(service, {
        activeSlot,
        activeDigest: null,
        activeContainerId: activeContainerIdFor(service, activeSlot, 1),
        generation: 1,
      })
    }
    return states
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
    copyTreeRewritten(
      paths.portfolioDir,
      paths.candidateDir,
      paths.candidateDir,
      paths.portfolioVirtualDir,
      paths.candidateVirtualDir
    )
    const candidateInclude = join(paths.candidateDir, paths.activeIncludeName)
    mkdirSync(join(candidateInclude, ".."), { recursive: true })
    writeFileSync(candidateInclude, content, { mode: 0o644 })
    const main = readFileSync(paths.mainConfigPath)
    writeFileSync(
      join(paths.candidateDir, "nginx.conf"),
      rewriteVirtualPaths(
        main.toString("utf8"),
        paths.portfolioVirtualDir,
        paths.candidateVirtualDir
      ),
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
    timeoutMs: number
  ): Promise<NginxWorkerGeneration | undefined> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      try {
        const current = await this.options.controller.workers()
        if (
          current.masterPid === previous.masterPid &&
          current.workerPids.length > 0 &&
          current.workerPids.some((pid) => !previous.workerPids.includes(pid))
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
  }

  async rollback(service: EdgeService, digest?: string): Promise<EdgeDeployResult> {
    const states = await this.ensureStates()
    const state = states[service]
    const active = activeSlotOf(state)
    const draining = (["a", "b"] as const).filter((slot) => state.slots[slot].state === "draining")
    if (draining.length > 0) {
      const target = draining[0]
      if (!target) throw new OrchestratorError("invalid_slot_state", "draining slot is missing")
      assertPromotionAllowed(state, { kind: "rollback", targetSlot: target })
      const record = state.slots[target]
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
        digest: record.digest ?? "",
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

    const step = async <T,>(stage: string, run: () => Promise<T> | T): Promise<T> => {
      currentStage = stage
      try {
        return await run()
      } catch (error) {
        if (error instanceof OrchestratorError && error.code === "deployment_failed") throw error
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
      await step("startup", () => this.stage("before-candidate-test"))
      const candidateTest = await step("candidate-validation", () =>
        this.options.controller.testCandidate(candidateConfigPath)
      )
      await step("candidate-validation", () => this.stage("after-candidate-test"))
      if (!candidateTest.ok) {
        throw failure("candidate-validation", new Error(candidateTest.output), {
          service,
          mode: request.mode,
          targetSlot,
          activeSlot,
        })
      }

      const workersBefore = await step("worker-generation", () => this.options.controller.workers())

      await step("rename", () => this.stage("before-rename"))
      await step("rename", async () => {
        writeAtomicBytes(this.activeIncludePath, Buffer.from(candidateContent, "utf8"))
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
        this.waitForNewGeneration(workersBefore, this.options.timing.generationTimeoutMs)
      )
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
      await this.options.store.saveService(switched)
      this.options.onLog?.({
        event: "deploy.nginx.reload",
        service,
        mode: request.mode,
        active_slot: targetSlot,
        draining_slot: activeSlot,
        old_worker_pids: workersBefore.workerPids,
        new_worker_pids: newGeneration.workerPids,
      })

      await step("retire", () => this.stage("before-wait-workers"))
      const gone = await step("retire", () =>
        this.waitForOldWorkersGone(workersBefore.workerPids, this.options.timing.retireTimeoutMs)
      )
      await step("retire", () => this.stage("after-wait-workers"))
      if (!gone) {
        const deferred: SlotRecord = {
          ...drainingRecord,
          updatedAt: this.clock.now().toISOString(),
          retireAttempts: 1,
        }
        await this.options.store.saveSlot(deferred)
        this.options.onLog?.({
          event: "deploy.nginx.retire-deferred",
          service,
          slot: activeSlot,
          reason: "old_worker_pids_alive",
          attempt: 1,
          alert: false,
        })
        return {
          service,
          mode: request.mode,
          activeSlot: targetSlot,
          retired: false,
          drainingSlot: activeSlot,
          alert: false,
          generation: request.generation,
        }
      }

      const retired = await this.retireOldSlot(service, activeSlot, drainingRecord)
      return {
        service,
        mode: request.mode,
        activeSlot: targetSlot,
        retired,
        drainingSlot: retired ? null : activeSlot,
        alert: false,
        generation: request.generation,
      }
    } catch (error) {
      // Restore exact previous include bytes and the previously loaded Nginx configuration on
      // validation, rename, active test, reload or generation failure. Never signal the old slot.
      try {
        if (activeSwitched) restoreBytes(this.activeIncludePath, previousInclude)
        if (reloadAttempted) {
          let workersBeforeRestore: NginxWorkerGeneration | undefined
          try {
            workersBeforeRestore = await withTimeout(
              this.options.controller.workers(),
              this.options.timing.reloadTimeoutMs,
              "nginx workers before restore"
            )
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
              await this.waitForNewGeneration(
                workersBeforeRestore,
                Math.max(
                  this.options.timing.generationTimeoutMs,
                  this.options.timing.reloadTimeoutMs
                )
              )
            } catch {
              // best effort; the original failure is preserved
            }
          }
        }
      } catch {
        // keep original failure; previous bytes may already be intact
      }
      this.clearCandidate()
      if (request.startNew && createdTarget) {
        try {
          await this.options.runtime.terminate(createdTarget, this.terminationTimeout())
        } catch {
          // keep original failure
        }
      }
      if (error instanceof OrchestratorError && error.code === "deployment_failed") {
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
    const state = await this.options.store.readService(service)
    const draining = (["a", "b"] as const).filter((slot) => state.slots[slot].state === "draining")
    if (draining.length === 0) {
      return { service, slot: null, retired: true, alert: false, retireAttempts: 0 }
    }
    const slot = draining[0]
    if (!slot) throw new OrchestratorError("invalid_slot_state", "draining slot is missing")
    const record = state.slots[slot]
    const oldPids = record.retiringWorkerPids ?? []
    let gone = false
    if (oldPids.length > 0) {
      try {
        const current = await this.options.controller.workers()
        gone = !current.workerPids.some((pid) => oldPids.includes(pid))
      } catch {
        gone = false
      }
    }
    if (gone) {
      const retired = await this.retireOldSlot(service, slot, {
        ...record,
        retireAttempts: record.retireAttempts + 1,
      })
      return {
        service,
        slot,
        retired,
        alert: false,
        retireAttempts: record.retireAttempts + 1,
      }
    }
    const now = this.clock.now()
    const attempts = record.retireAttempts + 1
    let alerted = record.alertedAt != null
    const alertNow =
      record.secondDeadlineAt !== undefined &&
      now.getTime() >= new Date(record.secondDeadlineAt).getTime() &&
      !alerted
    if (alertNow) {
      alerted = true
      this.options.onAlert?.({
        service,
        slot,
        kind: "second-limit-exceeded",
        drainingSince: record.drainingSince ?? record.updatedAt,
        secondDeadlineAt: record.secondDeadlineAt ?? now.toISOString(),
        observedAt: now.toISOString(),
        retireAttempts: attempts,
      })
      this.options.onLog?.({
        event: "deploy.nginx.alert",
        service,
        slot,
        reason: "second_limit_exceeded",
        attempt: attempts,
      })
    }
    const updated: SlotRecord = {
      ...record,
      updatedAt: now.toISOString(),
      retireAttempts: attempts,
      ...(alerted ? { alertedAt: record.alertedAt ?? now.toISOString() } : {}),
    }
    await this.options.store.saveSlot(updated)
    this.options.onLog?.({
      event: "deploy.nginx.retire-deferred",
      service,
      slot,
      reason: "old_worker_pids_alive",
      attempt: attempts,
      alert: alertNow,
    })
    return { service, slot, retired: false, alert: alertNow, retireAttempts: attempts }
  }

  private terminationTimeout(): number {
    return this.options.timing.terminationTimeoutMs ?? 10_000
  }

  private async retireOldSlot(
    service: EdgeService,
    slot: Slot,
    drainingRecord: SlotRecord
  ): Promise<boolean> {
    const instance = this.instanceFromRecord(service, drainingRecord)
    await this.stage("before-terminate")
    let exited: boolean
    try {
      exited = await this.options.runtime.terminate(instance, this.terminationTimeout())
    } catch {
      exited = false
    }
    await this.stage("after-terminate")
    if (!exited) {
      const updated: SlotRecord = {
        ...drainingRecord,
        updatedAt: this.clock.now().toISOString(),
        retireAttempts: drainingRecord.retireAttempts + 1,
      }
      await this.options.store.saveSlot(updated)
      return false
    }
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
