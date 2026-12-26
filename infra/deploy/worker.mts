// Worker promotion and rollback orchestrator (Spec 004, 8.4; T43). The new worker must answer
// /health/ready before the old one receives SIGTERM. Rollback while the old worker is draining
// starts a new container with the previous digest and its own container ID/generation; the
// previously signalled process is never reactivated or signalled again.
import {
  READINESS_DIAGNOSTIC_ALLOWANCE_MS,
  messageOf,
  observeHealth,
  withTimeout,
  type Unavailable,
  type UnavailableAlert,
} from "./health.mts"
import { ownedBy, ownsInstance } from "./owned.mts"
import {
  activeContainerIdFor,
  activeSlotOf,
  assertPromotionAllowed,
  otherSlotOf,
  OrchestratorError,
  ORPHAN_SLOT_CONTAINER,
  SLOT_OBSERVATION_FAILED,
  STATE_MISSING,
  type ContainerCleanup,
  type DrainingProcessRecord,
  type ServiceState,
  type Slot,
  type SlotRecord,
  type StateStore,
} from "./state.mts"

export type WorkerInstance = {
  readonly service: "worker"
  readonly slot: Slot
  readonly digest: string
  readonly generation: number
  readonly containerId: string
  readonly managed?: boolean
}

export type WorkerExit = {
  readonly exited: boolean
  readonly code: number | null
  readonly signal: string | null
}

export interface WorkerRuntime {
  start(input: {
    slot: Slot
    digest: string
    generation: number
    knownContainerIds?: readonly string[]
  }): Promise<WorkerInstance>
  waitReady(instance: WorkerInstance, timeoutMs: number): Promise<boolean>
  // Sends SIGTERM once. The orchestrator guarantees it is never called twice for one container.
  signalTerm(instance: WorkerInstance): Promise<void>
  waitExited(instance: WorkerInstance, timeoutMs: number): Promise<WorkerExit>
  // Every container of the slot that has not ended, whoever started it, `except` the ones that these
  // recorded IDs name. One that was created and not started yet counts.
  liveInSlot(input: { slot: Slot; except?: readonly string[] }): Promise<string[]>
  // Throws when the container cannot be observed: that is never reported as a stopped container.
  isAlive(instance: WorkerInstance): Promise<boolean>
  // Removes the stopped worker containers except `keep`, plus the `recorded` ones. Never removes a
  // container that is not stopped.
  removeStopped(input: {
    keep: readonly string[]
    recorded: readonly string[]
    intentSlots?: readonly Slot[]
  }): Promise<ContainerCleanup>
}

export type WorkerTiming = {
  readonly startupTimeoutMs: number
  readonly drainTimeoutMs: number
  readonly alertAfterMs?: number
}

export type WorkerAlert =
  | {
      readonly service: "worker"
      readonly slot: Slot
      readonly containerId?: string
      readonly kind: "second-limit-exceeded"
      readonly drainingSince?: string
      readonly secondDeadlineAt: string
      readonly observedAt: string
      readonly retireAttempts: number
    }
  | {
      // The new worker of a failed switch did not stop. Its ID must be handled by the operator.
      readonly service: "worker"
      readonly slot: Slot
      readonly containerId: string
      readonly kind: "failed-target-left-running"
      readonly observedAt: string
    }
  // No ready worker is registered at the end of an operation, whatever the operation returned.
  | UnavailableAlert<"worker">

export type WorkerDeployResult = {
  readonly service: "worker"
  readonly mode: "promotion" | "rollback"
  readonly activeSlot: Slot
  readonly digest: string
  readonly generation: number
  readonly retired: boolean
  readonly drainingSlots: readonly Slot[]
  readonly drainFailures: number
  // True when this operation raised an alert.
  readonly alert: boolean
  // Not empty when the active worker was not ready at the very end.
  readonly unavailable: readonly Unavailable<"worker">[]
}

export type WorkerOrchestratorOptions = {
  readonly store: StateStore
  readonly runtime: WorkerRuntime
  readonly timing: WorkerTiming
  readonly pollIntervalMs?: number
  readonly hook?: (stage: string) => Promise<void> | void
  readonly onAlert?: (alert: WorkerAlert) => void
  readonly onLog?: (entry: Readonly<Record<string, unknown>>) => void
}

const failure = (stage: string, error: unknown, details: Record<string, unknown> = {}) =>
  new OrchestratorError(
    "deployment_failed",
    `worker deploy failed at ${stage}: ${error instanceof Error ? error.message : String(error)}`,
    { stage, cause: error instanceof Error ? error.message : String(error), ...details }
  )

const stripDraining = (record: SlotRecord): SlotRecord => {
  if (record.drainingProcesses === undefined) return record
  const copy = { ...record }
  Reflect.deleteProperty(copy, "drainingProcesses")
  return copy
}

type SwapRequest = {
  readonly state: ServiceState
  readonly mode: "promotion" | "rollback"
  readonly targetSlot: Slot
  readonly digest: string
  readonly generation: number
}

export class WorkerOrchestrator {
  private readonly options: WorkerOrchestratorOptions
  private readonly pollIntervalMs: number

  constructor(options: WorkerOrchestratorOptions) {
    this.options = options
    this.pollIntervalMs = options.pollIntervalMs ?? 100
  }

  private get clock() {
    return this.options.store.clock
  }

  private alertAfterMs(): number {
    return this.options.timing.alertAfterMs ?? this.options.timing.drainTimeoutMs
  }

  private emitSlotAlert(
    slot: Slot,
    record: SlotRecord,
    now: Date
  ): { readonly record: SlotRecord; readonly alert: boolean } {
    if (record.alertedAt != null || !record.secondDeadlineAt) {
      return { record, alert: false }
    }
    if (now.getTime() < Date.parse(record.secondDeadlineAt)) {
      return { record, alert: false }
    }
    const observedAt = now.toISOString()
    const attempt = record.retireAttempts + 1
    this.options.onAlert?.({
      service: "worker",
      slot,
      ...(record.containerId ? { containerId: record.containerId } : {}),
      kind: "second-limit-exceeded",
      ...(record.drainingSince ? { drainingSince: record.drainingSince } : {}),
      secondDeadlineAt: record.secondDeadlineAt,
      observedAt,
      retireAttempts: attempt,
    })
    this.options.onLog?.({
      event: "deploy.worker.alert",
      slot,
      container_id: record.containerId,
      reason: "second_limit_exceeded",
      attempt,
    })
    return { record: { ...record, alertedAt: observedAt }, alert: true }
  }

  private emitProcessAlert(
    slot: Slot,
    process: DrainingProcessRecord,
    now: Date
  ): { readonly record: DrainingProcessRecord; readonly alert: boolean } {
    if (process.alertedAt != null || !process.secondDeadlineAt) {
      return { record: process, alert: false }
    }
    if (now.getTime() < Date.parse(process.secondDeadlineAt)) {
      return { record: process, alert: false }
    }
    const observedAt = now.toISOString()
    const attempt = process.retireAttempts + 1
    this.options.onAlert?.({
      service: "worker",
      slot,
      containerId: process.containerId,
      kind: "second-limit-exceeded",
      drainingSince: process.drainingSince,
      secondDeadlineAt: process.secondDeadlineAt,
      observedAt,
      retireAttempts: attempt,
    })
    this.options.onLog?.({
      event: "deploy.worker.alert",
      slot,
      container_id: process.containerId,
      kind: "history",
      reason: "second_limit_exceeded",
      attempt,
    })
    return { record: { ...process, alertedAt: observedAt }, alert: true }
  }

  private async ensureState(): Promise<ServiceState> {
    let state: ServiceState
    try {
      state = await this.options.store.readService("worker")
    } catch (error) {
      if (error instanceof OrchestratorError && error.code === STATE_MISSING) {
        throw new OrchestratorError(
          STATE_MISSING,
          "persistent worker state with a real container ID and digest is required; refusing to invent one",
          { service: "worker" }
        )
      }
      throw error
    }
    const active = activeSlotOf(state)
    const activeRecord = state.slots[active]
    if (!activeRecord.containerId || !activeRecord.digest) {
      throw new OrchestratorError(
        STATE_MISSING,
        `worker slot ${active} needs a persisted container ID and digest`,
        { service: "worker", slot: active }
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

  // Every operation starts by removing what earlier ones could not, and ends by removing what it
  // stopped. A failure is logged and never changes the outcome: the next operation tries again while
  // the state still records the container or the intent of its slot is there.
  private async removeStopped(alsoRecorded: readonly string[] = []): Promise<void> {
    let cleanup: ContainerCleanup
    try {
      const records = Object.values((await this.options.store.readService("worker")).slots)
      const ids = (retired: boolean) =>
        records
          .filter((record) => (record.state === "retired") === retired)
          .flatMap((record) => (record.containerId ? [record.containerId] : []))
      const history = records.flatMap((record) =>
        (record.drainingProcesses ?? []).map((entry) => entry.containerId)
      )
      const ownership = ownedBy(await this.options.store.readService("worker"), alsoRecorded)
      cleanup = await this.options.runtime.removeStopped({
        keep: [...ids(false), ...history],
        recorded: [...new Set([...ids(true), ...alsoRecorded])],
        ...(ownership.intentSlots.length > 0 ? { intentSlots: ownership.intentSlots } : {}),
      })
    } catch (error) {
      cleanup = {
        removed: [],
        failures: [
          { containerId: null, error: error instanceof Error ? error.message : String(error) },
        ],
      }
    }
    for (const { containerId, diagnostic } of cleanup.removed) {
      this.options.onLog?.({
        event: "deploy.worker.container-removed",
        container_id: containerId,
        diagnostic,
      })
    }
    for (const { containerId, error } of cleanup.failures) {
      this.options.onLog?.({
        event: "deploy.worker.container-remove-failed",
        container_id: containerId,
        error,
      })
    }
    for (const entry of cleanup.leftBehind ?? []) {
      this.options.onLog?.({
        event: "deploy.worker.container-unproven",
        container_id: entry.containerId,
        ...(entry.slot ? { slot: entry.slot } : {}),
      })
    }
  }

  private async signalOwned(instance: WorkerInstance): Promise<void> {
    const state = await this.options.store.readService("worker")
    const ownership = ownedBy(state)
    if (!ownsInstance(ownership, instance)) return
    await this.options.runtime.signalTerm(instance)
  }

  // The state is only true while each slot has the containers that it records and no other: a second
  // worker would claim jobs, and no operation would ever stop it. When there is any, the ones that do
  // not run are removed before the answer: the lock is held, so the operation that created them is
  // dead, and what Docker removed cannot be started by a client that outlived it.
  private async refuseUnrecorded(state: ServiceState): Promise<void> {
    for (const { slot, ...record } of Object.values(state.slots)) {
      const except = [
        ...(record.state !== "retired" && record.containerId ? [record.containerId] : []),
        ...(record.drainingProcesses ?? []).map(({ containerId }) => containerId),
      ]
      const find = () =>
        this.options.runtime.liveInSlot({ slot, except }).catch((error: unknown) => {
          throw new OrchestratorError(
            SLOT_OBSERVATION_FAILED,
            `could not list the containers of worker slot ${slot}: ${messageOf(error)}`,
            { service: "worker", slot }
          )
        })
      if ((await find()).length === 0) continue
      await this.removeStopped()
      const containerIds = await find()
      if (containerIds.length === 0) continue
      throw new OrchestratorError(
        ORPHAN_SLOT_CONTAINER,
        `worker slot ${slot} has container(s) that the state does not record: ${containerIds.join(", ")}; stop them first`,
        { service: "worker", slot, containerIds }
      )
    }
  }

  // Before a container is created: from here on this process may die at any point, and the slot itself
  // says so. The state that records the new worker replaces it.
  private async saveIntent(slot: Slot): Promise<void> {
    const record = (await this.options.store.readService("worker")).slots[slot]
    const retirementBlockedAt = this.clock.now().toISOString()
    await this.options.store.saveSlot({ ...record, retirementBlockedAt })
  }

  // Only once nothing unrecorded is seen in the slots.
  private async clearIntent(): Promise<ServiceState> {
    const state = await this.options.store.readService("worker")
    if (Object.values(state.slots).every((record) => !record.retirementBlockedAt)) return state
    await this.refuseUnrecorded(state)
    // The intent still in the state proves the stopped leftovers of its slot are ours.
    await this.removeStopped()
    const current = await this.options.store.readService("worker")
    for (const record of Object.values(current.slots)) {
      if (!record.retirementBlockedAt) continue
      const ended = { ...record }
      Reflect.deleteProperty(ended, "retirementBlockedAt")
      await this.options.store.saveSlot(ended)
    }
    return this.options.store.readService("worker")
  }

  // The new worker may already have claimed jobs, so it is only removed once it is seen stopped.
  private async stopUnusedNew(instance: WorkerInstance): Promise<void> {
    const { containerId, slot } = instance
    let stopped = false
    let cause = "it did not exit in time"
    try {
      if (await this.options.runtime.isAlive(instance)) {
        await this.signalOwned(instance)
      }
      const { drainTimeoutMs } = this.options.timing
      stopped = (await this.options.runtime.waitExited(instance, drainTimeoutMs)).exited
    } catch (error) {
      cause = error instanceof Error ? error.message : String(error)
    }
    if (stopped) {
      await this.removeStopped([containerId])
      return
    }
    this.options.onLog?.({
      event: "deploy.worker.unused-left-running",
      slot,
      container_id: containerId,
      error: cause,
    })
    this.options.onAlert?.({
      service: "worker",
      slot,
      kind: "failed-target-left-running",
      containerId,
      observedAt: this.clock.now().toISOString(),
    })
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

  private instanceFromRecord(record: SlotRecord): WorkerInstance {
    return {
      service: "worker",
      slot: record.slot,
      digest: record.digest ?? "",
      generation: record.generation,
      containerId:
        record.containerId ?? activeContainerIdFor("worker", record.slot, record.generation),
    }
  }

  private instanceFromProcess(slot: Slot, process: DrainingProcessRecord): WorkerInstance {
    return {
      service: "worker",
      slot,
      digest: process.digest ?? "",
      generation: process.generation,
      containerId: process.containerId,
    }
  }

  private processFromRecord(record: SlotRecord, now: Date): DrainingProcessRecord {
    return {
      containerId:
        record.containerId ?? activeContainerIdFor("worker", record.slot, record.generation),
      digest: record.digest,
      generation: record.generation,
      signaledAt: record.drainingSince ?? now.toISOString(),
      drainingSince: record.drainingSince ?? now.toISOString(),
      ...(record.firstDeadlineAt ? { firstDeadlineAt: record.firstDeadlineAt } : {}),
      ...(record.secondDeadlineAt ? { secondDeadlineAt: record.secondDeadlineAt } : {}),
      ...(record.alertedAt !== undefined ? { alertedAt: record.alertedAt } : {}),
      retireAttempts: record.retireAttempts,
    }
  }

  private drainingSlotsOf(state: ServiceState): Slot[] {
    return (["a", "b"] as const).filter(
      (slot) =>
        state.slots[slot].state === "draining" ||
        (state.slots[slot].drainingProcesses?.length ?? 0) > 0
    )
  }

  async promote(digest: string): Promise<WorkerDeployResult> {
    return this.withLock("worker-promote", async () => {
      const state = await this.ensureState()
      const active = activeSlotOf(state)
      const target = otherSlotOf(active)
      assertPromotionAllowed(state, { kind: "promotion", targetSlot: target })
      return this.swapTo({
        state,
        mode: "promotion",
        targetSlot: target,
        digest,
        generation: this.nextGeneration(state),
      })
    })
  }

  async rollback(digest?: string): Promise<WorkerDeployResult> {
    return this.withLock("worker-rollback", async () => {
      const state = await this.ensureState()
      const draining = (["a", "b"] as const).filter(
        (slot) => state.slots[slot].state === "draining"
      )
      if (draining.length > 0) {
        const target = draining[0]
        if (!target) throw new OrchestratorError("invalid_slot_state", "draining slot is missing")
        assertPromotionAllowed(state, { kind: "rollback", targetSlot: target })
        const previousDigest = state.slots[target].digest
        if (!previousDigest) {
          throw new OrchestratorError(
            "rollback_digest_missing",
            `cannot roll back worker slot ${target} without its previous digest`,
            { service: "worker", slot: target }
          )
        }
        return this.swapTo({
          state,
          mode: "rollback",
          targetSlot: target,
          digest: previousDigest,
          generation: this.nextGeneration(state),
        })
      }
      const active = activeSlotOf(state)
      const target = otherSlotOf(active)
      assertPromotionAllowed(state, { kind: "rollback", targetSlot: target })
      const previousDigest = digest ?? state.slots[target].digest
      if (!previousDigest) {
        throw new OrchestratorError(
          "rollback_digest_missing",
          `cannot roll back worker slot ${target} without its previous digest`,
          { service: "worker", slot: target }
        )
      }
      return this.swapTo({
        state,
        mode: "rollback",
        targetSlot: target,
        digest: previousDigest,
        generation: this.nextGeneration(state),
      })
    })
  }

  private async step<T>(stage: string, run: () => Promise<T> | T): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (
        error instanceof OrchestratorError &&
        (error.code === "deployment_failed" || error.code === ORPHAN_SLOT_CONTAINER)
      ) {
        throw error
      }
      throw failure(stage, error)
    }
  }

  // The last word of every operation: the new worker may stop at any moment after its last probe,
  // also while the old one drains.
  private async closing<T extends { readonly alert: boolean }>(
    run: () => Promise<T>
  ): Promise<T & { readonly unavailable: readonly Unavailable<"worker">[] }> {
    let result: T
    try {
      result = await run()
    } catch (error) {
      await this.reportUnavailable().catch(() => undefined)
      throw error
    }
    const unavailable = await this.reportUnavailable()
    return { ...result, alert: result.alert || unavailable.length > 0, unavailable }
  }

  private async reportUnavailable(): Promise<readonly Unavailable<"worker">[]> {
    const state = await this.options.store.readService("worker")
    const instance = this.instanceFromRecord(state.slots[activeSlotOf(state)])
    const { health } = await this.observe(instance)
    if (health === "ready") return []
    const { slot, containerId } = instance
    const entry = { service: "worker", slot, containerId, reason: health } as const
    this.options.onLog?.({ event: "deploy.worker.service-unavailable", ...entry })
    const observedAt = this.clock.now().toISOString()
    this.options.onAlert?.({ ...entry, kind: "service-unavailable", observedAt })
    return [entry]
  }

  private observe(instance: WorkerInstance) {
    const { runtime, timing } = this.options
    return observeHealth(runtime, instance, timing.startupTimeoutMs)
  }

  private async swapTo(request: SwapRequest): Promise<WorkerDeployResult> {
    await this.refuseUnrecorded(request.state)
    return this.closing(() =>
      this.swap(request).catch(async (error: unknown) => {
        // A container that is still there, or that cannot be looked for, keeps the intent.
        await this.clearIntent().catch((cause: unknown) => {
          const event = "deploy.worker.intent-kept"
          this.options.onLog?.({ event, slot: request.targetSlot, error: messageOf(cause) })
        })
        throw error
      })
    )
  }

  private async swap({
    state,
    mode,
    targetSlot,
    digest,
    generation,
  }: SwapRequest): Promise<Omit<WorkerDeployResult, "unavailable">> {
    const activeSlot = activeSlotOf(state)
    const previousActiveRecord = state.slots[activeSlot]
    const priorTargetRecord = state.slots[targetSlot]
    const now = this.clock.now()

    await this.step("startup", () => this.options.hook?.("before-start"))
    const knownContainerIds =
      priorTargetRecord.state === "draining"
        ? [
            ...(priorTargetRecord.containerId ? [priorTargetRecord.containerId] : []),
            ...(priorTargetRecord.drainingProcesses ?? []).map((entry) => entry.containerId),
          ]
        : []
    // The new record replaces the retired one, so what it still names is removed first.
    await this.removeStopped()
    await this.step("intent-save", () => this.saveIntent(targetSlot))
    const newInstance = await this.step("startup", () =>
      this.options.runtime.start({
        slot: targetSlot,
        digest,
        generation,
        ...(knownContainerIds.length > 0 ? { knownContainerIds } : {}),
      })
    )
    // A container that another dead operation left created in this slot is ours by the intent saved
    // above; while it is only created it is removed here, before it could be started.
    await this.removeStopped()
    let ready: boolean
    let readinessError: unknown
    try {
      ready = await this.step("readiness", () =>
        withTimeout(
          this.options.runtime.waitReady(newInstance, this.options.timing.startupTimeoutMs),
          this.options.timing.startupTimeoutMs + READINESS_DIAGNOSTIC_ALLOWANCE_MS,
          "worker readiness"
        )
      )
    } catch (error) {
      if (
        error instanceof OrchestratorError &&
        error.code === "deployment_failed" &&
        error.details["stage"] !== "readiness"
      ) {
        throw error
      }
      readinessError = error
      ready = false
    }
    await this.step("readiness", () => this.options.hook?.("after-ready"))
    if (!ready) {
      await this.stopUnusedNew(newInstance)
      const detail = readinessError instanceof Error ? `: ${readinessError.message}` : ""
      throw failure(
        "readiness",
        new Error(`worker slot ${targetSlot} did not become ready${detail}`),
        {
          service: "worker",
          mode,
          targetSlot,
          activeSlot,
        }
      )
    }

    const inheritedHistory: DrainingProcessRecord[] = [
      ...(priorTargetRecord.drainingProcesses ?? []),
      ...(priorTargetRecord.state === "draining"
        ? [this.processFromRecord(priorTargetRecord, now)]
        : []),
    ]
    const newActive: SlotRecord = {
      service: "worker",
      slot: targetSlot,
      state: "active",
      digest,
      generation,
      containerId: newInstance.containerId,
      updatedAt: now.toISOString(),
      retireAttempts: 0,
      ...(inheritedHistory.length > 0 ? { drainingProcesses: inheritedHistory } : {}),
    }
    const oldInstance = this.descriptorFor(previousActiveRecord)
    let oldAlive: boolean
    try {
      oldAlive = await this.options.runtime.isAlive(oldInstance)
    } catch {
      oldAlive = true
    }
    const drainingSince = this.clock.now()
    const stopDeadline = new Date(drainingSince.getTime() + this.options.timing.drainTimeoutMs)
    const alertDeadline = new Date(stopDeadline.getTime() + this.alertAfterMs())
    const drainingOld: SlotRecord = {
      service: "worker",
      slot: activeSlot,
      state: "draining",
      digest: previousActiveRecord.digest,
      generation: previousActiveRecord.generation,
      containerId: oldInstance.containerId,
      updatedAt: drainingSince.toISOString(),
      drainingSince: drainingSince.toISOString(),
      firstDeadlineAt: stopDeadline.toISOString(),
      secondDeadlineAt: alertDeadline.toISOString(),
      alertedAt: null,
      retireAttempts: 0,
      terminationSentAt: drainingSince.toISOString(),
      ...(previousActiveRecord.drainingProcesses
        ? { drainingProcesses: previousActiveRecord.drainingProcesses }
        : {}),
    }
    const retiredOld: SlotRecord = {
      service: "worker",
      slot: activeSlot,
      state: "retired",
      digest: previousActiveRecord.digest,
      generation: previousActiveRecord.generation,
      containerId: oldInstance.containerId,
      updatedAt: drainingSince.toISOString(),
      retireAttempts: previousActiveRecord.retireAttempts + 1,
      ...(previousActiveRecord.terminationSentAt
        ? { terminationSentAt: previousActiveRecord.terminationSentAt }
        : {}),
      ...(previousActiveRecord.drainingProcesses
        ? { drainingProcesses: previousActiveRecord.drainingProcesses }
        : {}),
    }
    const nextState: ServiceState = {
      service: "worker",
      slots: {
        ...state.slots,
        [activeSlot]: oldAlive ? drainingOld : retiredOld,
        [targetSlot]: newActive,
      } as Record<Slot, SlotRecord>,
    }
    try {
      await this.step("state-save", () => this.options.store.saveService(nextState))
    } catch (error) {
      await this.stopUnusedNew(newInstance)
      throw error
    }
    if (oldAlive) {
      // State already records the new active worker and the old draining marker before SIGTERM.
      // If signalling fails, the new worker stays registered as active (never an unregistered
      // orphan) and a retry/retire never sends a second SIGTERM.
      // The new worker is probed as the last thing before the signal: until then the old one still
      // works and the previous state is still true.
      const { health, cause } = await this.observe(newInstance)
      if (health !== "ready") {
        const retirementBlockedAt = this.clock.now().toISOString()
        const target = { ...priorTargetRecord, retirementBlockedAt }
        const slots = { ...state.slots, [targetSlot]: target } as Record<Slot, SlotRecord>
        await this.step("state-restore", () => this.options.store.saveService({ ...state, slots }))
        await this.stopUnusedNew(newInstance)
        throw failure(
          "readiness",
          new Error(
            `worker slot ${targetSlot} is no longer ready, so slot ${activeSlot} was not signalled: ${cause}`
          ),
          { service: "worker", mode, targetSlot, activeSlot }
        )
      }
      await this.step("shutdown", () => this.signalOwned(oldInstance))
    }
    this.options.onLog?.({
      event: "deploy.worker.promoted",
      mode,
      active_slot: targetSlot,
      draining_slot: oldAlive ? activeSlot : null,
      digest,
      generation,
      container_id: newInstance.containerId,
      old_container_id: oldInstance.containerId,
      old_alive: oldAlive,
    })

    const drained = await this.waitAndRetire(nextState)
    const finalState = await this.options.store.readService("worker")
    const drainingSlots = this.drainingSlotsOf(finalState)
    return {
      service: "worker",
      mode,
      activeSlot: targetSlot,
      digest,
      generation,
      retired: drainingSlots.length === 0,
      drainingSlots,
      drainFailures: drained.failures,
      alert: drained.alert,
    }
  }

  private descriptorFor(record: SlotRecord): WorkerInstance {
    return this.instanceFromRecord(record)
  }

  private async waitAndRetire(state: ServiceState): Promise<{ failures: number; alert: boolean }> {
    const now = this.clock.now()
    const activeSlot = activeSlotOf(state)
    let failures = 0
    let alertNow = false
    const pending: {
      slot: Slot
      kind: "slot" | "history"
      instance: WorkerInstance
      timeoutMs: number
      containerId: string
    }[] = []

    for (const slot of ["a", "b"] as const) {
      const record = state.slots[slot]
      if (record.state === "draining") {
        const deadline = record.firstDeadlineAt
          ? Date.parse(record.firstDeadlineAt)
          : Date.parse(record.drainingSince ?? now.toISOString()) +
            this.options.timing.drainTimeoutMs
        pending.push({
          slot,
          kind: "slot",
          instance: this.instanceFromRecord(record),
          timeoutMs: Math.max(0, deadline - now.getTime()),
          containerId:
            record.containerId ?? activeContainerIdFor("worker", slot, record.generation),
        })
      }
      for (const process of record.drainingProcesses ?? []) {
        const deadline = process.firstDeadlineAt
          ? Date.parse(process.firstDeadlineAt)
          : Date.parse(process.drainingSince) + this.options.timing.drainTimeoutMs
        pending.push({
          slot,
          kind: "history",
          instance: this.instanceFromProcess(slot, process),
          timeoutMs: Math.max(0, deadline - now.getTime()),
          containerId: process.containerId,
        })
      }
    }

    const exits = await Promise.all(
      pending.map(async (entry) => {
        try {
          return await this.options.runtime.waitExited(entry.instance, entry.timeoutMs)
        } catch {
          return { exited: false, code: null, signal: null } as WorkerExit
        }
      })
    )
    const exitedIds = new Set<string>()
    pending.forEach((entry, index) => {
      const exit = exits[index] ?? { exited: false, code: null, signal: null }
      if (exit.exited) {
        exitedIds.add(entry.containerId)
        if (exit.code !== 0 && exit.code !== null) failures++
        this.options.onLog?.({
          event: "deploy.worker.retired",
          slot: entry.slot,
          container_id: entry.containerId,
          kind: entry.kind,
          exit_code: exit.code,
          signal: exit.signal,
          outcome: exit.code === 0 ? "exited" : "failed",
        })
      } else {
        this.options.onLog?.({
          event: "deploy.worker.retire-deferred",
          // Every worker that drains was signalled when it left the active slot.
          reason: "termination_pending",
          slot: entry.slot,
          container_id: entry.containerId,
          kind: entry.kind,
        })
      }
    })

    const updated: ServiceState = {
      service: "worker",
      slots: {
        ...state.slots,
        ...Object.fromEntries(
          (["a", "b"] as const).map((slot) => {
            const record = state.slots[slot]
            const alertHistory = (entries: readonly DrainingProcessRecord[]) =>
              entries.map((entry) => {
                const result = this.emitProcessAlert(slot, entry, now)
                if (result.alert) alertNow = true
                return result.record
              })
            if (exitedIds.has(record.containerId ?? "")) {
              const remainingHistory = alertHistory(
                (record.drainingProcesses ?? []).filter(
                  (entry) => !exitedIds.has(entry.containerId)
                )
              )
              const retired: SlotRecord = {
                service: "worker",
                slot,
                state: "retired",
                digest: record.digest,
                generation: record.generation,
                containerId: record.containerId,
                updatedAt: this.clock.now().toISOString(),
                retireAttempts: record.retireAttempts + 1,
                ...(record.terminationSentAt
                  ? { terminationSentAt: record.terminationSentAt }
                  : {}),
                ...(remainingHistory.length > 0 ? { drainingProcesses: remainingHistory } : {}),
              }
              return [slot, retired]
            }
            if (record.state === "draining") {
              const alerted = this.emitSlotAlert(slot, record, now)
              if (alerted.alert) alertNow = true
              const remainingHistory = alertHistory(
                (record.drainingProcesses ?? []).filter(
                  (entry) => !exitedIds.has(entry.containerId)
                )
              )
              const next: SlotRecord = {
                ...alerted.record,
                updatedAt: this.clock.now().toISOString(),
                retireAttempts: record.retireAttempts + 1,
                ...(remainingHistory.length > 0 ? { drainingProcesses: remainingHistory } : {}),
              }
              if (remainingHistory.length === 0) {
                Reflect.deleteProperty(next, "drainingProcesses")
              }
              return [slot, next]
            }
            const remainingHistory = alertHistory(
              (record.drainingProcesses ?? []).filter((entry) => !exitedIds.has(entry.containerId))
            )
            if (remainingHistory.length === 0) {
              return [slot, stripDraining({ ...record, updatedAt: this.clock.now().toISOString() })]
            }
            return [
              slot,
              {
                ...record,
                updatedAt: this.clock.now().toISOString(),
                drainingProcesses: remainingHistory,
              },
            ]
          })
        ),
      } as Record<Slot, SlotRecord>,
    }
    await this.options.store.saveService(updated)
    await this.removeStopped([...exitedIds])
    void activeSlot
    return { failures, alert: alertNow }
  }

  async retire(): Promise<{
    readonly service: "worker"
    readonly retired: boolean
    readonly drainingSlots: readonly Slot[]
    readonly alert: boolean
    readonly unavailable: readonly Unavailable<"worker">[]
  }> {
    return this.withLock("worker-retire", async () => {
      const state = await this.ensureState()
      await this.refuseUnrecorded(state)
      const settled = await this.clearIntent()
      return this.closing(() => this.retireDraining(settled))
    })
  }

  private async retireDraining(state: ServiceState): Promise<{
    readonly service: "worker"
    readonly retired: boolean
    readonly drainingSlots: readonly Slot[]
    readonly alert: boolean
  }> {
    const activeSlot = activeSlotOf(state)
    const now = this.clock.now()
    const exitedIds = new Set<string>()
    let alertNow = false
    for (const slot of ["a", "b"] as const) {
      const record = state.slots[slot]
      if (record.state === "draining") {
        const instance = this.instanceFromRecord(record)
        const alive = await this.options.runtime.isAlive(instance).catch(() => true)
        if (!alive) exitedIds.add(instance.containerId)
      }
      for (const process of record.drainingProcesses ?? []) {
        const instance = this.instanceFromProcess(slot, process)
        const alive = await this.options.runtime.isAlive(instance).catch(() => true)
        if (!alive) {
          exitedIds.add(process.containerId)
          continue
        }
        this.options.onLog?.({
          event: "deploy.worker.retire-deferred",
          reason: "termination_pending",
          slot,
          container_id: process.containerId,
          kind: "history",
          attempt: process.retireAttempts + 1,
        })
      }
    }
    const updated: ServiceState = {
      service: "worker",
      slots: {
        ...state.slots,
        ...Object.fromEntries(
          (["a", "b"] as const).map((slot) => {
            const record = state.slots[slot]
            const recordId =
              record.containerId ?? activeContainerIdFor("worker", slot, record.generation)
            const alertHistory = (entries: readonly DrainingProcessRecord[]) =>
              entries.map((entry) => {
                const result = this.emitProcessAlert(slot, entry, now)
                if (result.alert) alertNow = true
                return result.record
              })
            const aliveHistory = alertHistory(
              (record.drainingProcesses ?? []).filter((entry) => !exitedIds.has(entry.containerId))
            )
            if (record.state === "draining" && exitedIds.has(recordId)) {
              const retired: SlotRecord = {
                service: "worker",
                slot,
                state: "retired",
                digest: record.digest,
                generation: record.generation,
                containerId: record.containerId,
                updatedAt: now.toISOString(),
                retireAttempts: record.retireAttempts + 1,
                ...(record.terminationSentAt
                  ? { terminationSentAt: record.terminationSentAt }
                  : {}),
                ...(aliveHistory.length > 0 ? { drainingProcesses: aliveHistory } : {}),
              }
              this.options.onLog?.({
                event: "deploy.worker.retired",
                slot,
                container_id: record.containerId,
                kind: "slot",
                outcome: "retired",
                attempt: retired.retireAttempts,
              })
              return [slot, retired]
            }
            if (record.state === "draining") {
              const alerted = this.emitSlotAlert(slot, record, now)
              if (alerted.alert) alertNow = true
              this.options.onLog?.({
                event: "deploy.worker.retire-deferred",
                reason: "termination_pending",
                slot,
                container_id: record.containerId,
                kind: "slot",
                attempt: record.retireAttempts + 1,
                alert: alerted.alert,
              })
              const next: SlotRecord = {
                ...alerted.record,
                updatedAt: now.toISOString(),
                retireAttempts: record.retireAttempts + 1,
                ...(aliveHistory.length > 0 ? { drainingProcesses: aliveHistory } : {}),
              }
              if (aliveHistory.length === 0) {
                Reflect.deleteProperty(next, "drainingProcesses")
              }
              return [slot, next]
            }
            if (aliveHistory.length === 0 && record.drainingProcesses === undefined) {
              return [slot, record]
            }
            if (aliveHistory.length === 0) {
              return [slot, stripDraining(record)]
            }
            return [
              slot,
              {
                ...record,
                updatedAt: now.toISOString(),
                drainingProcesses: aliveHistory,
              },
            ]
          })
        ),
      } as Record<Slot, SlotRecord>,
    }
    await this.options.store.saveService(updated)
    await this.removeStopped([...exitedIds])
    void activeSlot
    const drainingSlots = this.drainingSlotsOf(updated)
    if (drainingSlots.length === 0) {
      this.options.onLog?.({ event: "deploy.worker.retire-complete" })
    }
    return {
      service: "worker",
      retired: drainingSlots.length === 0,
      drainingSlots,
      alert: alertNow,
    }
  }
}
