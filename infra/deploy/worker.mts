// Worker promotion and rollback orchestrator (Spec 004, 8.4; T43). The new worker must answer
// /health/ready before the old one receives SIGTERM. Rollback while the old worker is draining
// starts a new container with the previous digest and its own container ID/generation; the
// previously signalled process is never reactivated or signalled again.
import {
  activeContainerIdFor,
  activeSlotOf,
  assertPromotionAllowed,
  otherSlotOf,
  OrchestratorError,
  ORPHAN_SLOT_CONTAINER,
  STATE_MISSING,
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
  isAlive(instance: WorkerInstance): Promise<boolean>
  // Stops a newly started container that failed readiness before it ever received traffic.
  discard(instance: WorkerInstance): Promise<void>
  // Removes an already retired container, treating an absent container as already removed.
  removeContainer(containerId: string): Promise<void>
}

export type WorkerTiming = {
  readonly startupTimeoutMs: number
  readonly drainTimeoutMs: number
  readonly alertAfterMs?: number
}

export type WorkerAlert = {
  readonly service: "worker"
  readonly slot: Slot
  readonly containerId?: string
  readonly kind: "second-limit-exceeded"
  readonly drainingSince?: string
  readonly secondDeadlineAt: string
  readonly observedAt: string
  readonly retireAttempts: number
}

export type WorkerDeployResult = {
  readonly service: "worker"
  readonly mode: "promotion" | "rollback"
  readonly activeSlot: Slot
  readonly digest: string
  readonly generation: number
  readonly retired: boolean
  readonly drainingSlots: readonly Slot[]
  readonly drainFailures: number
  readonly alert: boolean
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

// Runtime readiness diagnostics run after the readiness deadline; the outer safety timeout must
// leave room for them to finish before it wins with a generic error.
const READINESS_DIAGNOSTIC_ALLOWANCE_MS = 30_000

const stripDraining = (record: SlotRecord): SlotRecord => {
  if (record.drainingProcesses === undefined) return record
  const copy = { ...record }
  Reflect.deleteProperty(copy, "drainingProcesses")
  return copy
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

  // Removes retired containers and records failed removals in pendingRemovals so a later retire()
  // or promote() retries them. Removal failure never reverts a retired state.
  private async cleanupRetiredContainers(
    state: ServiceState,
    candidates: readonly { readonly slot: Slot; readonly containerId: string }[]
  ): Promise<void> {
    const targets = new Map<string, { readonly slot: Slot; readonly containerId: string }>()
    for (const slot of ["a", "b"] as const) {
      const record = state.slots[slot]
      if (record.state === "retired" && record.containerId) {
        targets.set(`${slot}:${record.containerId}`, { slot, containerId: record.containerId })
      }
      for (const containerId of record.pendingRemovals ?? []) {
        targets.set(`${slot}:${containerId}`, { slot, containerId })
      }
    }
    for (const candidate of candidates) {
      if (candidate.containerId)
        targets.set(`${candidate.slot}:${candidate.containerId}`, candidate)
    }
    if (targets.size === 0) return
    const pending: Record<Slot, Set<string>> = {
      a: new Set(state.slots.a.pendingRemovals ?? []),
      b: new Set(state.slots.b.pendingRemovals ?? []),
    }
    let changed = false
    for (const target of targets.values()) {
      try {
        await this.options.runtime.removeContainer(target.containerId)
        this.options.onLog?.({
          event: "deploy.worker.container-removed",
          slot: target.slot,
          container_id: target.containerId,
        })
        if (pending[target.slot].delete(target.containerId)) changed = true
      } catch (error) {
        this.options.onLog?.({
          event: "deploy.worker.container-remove-failed",
          slot: target.slot,
          container_id: target.containerId,
          error: error instanceof Error ? error.message : String(error),
        })
        if (!pending[target.slot].has(target.containerId)) {
          pending[target.slot].add(target.containerId)
          changed = true
        }
      }
    }
    if (
      !changed &&
      state.slots.a.pendingRemovals === undefined &&
      state.slots.b.pendingRemovals === undefined
    ) {
      return
    }
    const nextSlots = { ...state.slots } as Record<Slot, SlotRecord>
    let pendingChanged = false
    for (const slot of ["a", "b"] as const) {
      const current = state.slots[slot].pendingRemovals ?? []
      const next = [...pending[slot]]
      const same =
        current.length === next.length && current.every((id, index) => next[index] === id)
      if (same) continue
      pendingChanged = true
      const copy = { ...state.slots[slot] }
      if (next.length > 0) copy.pendingRemovals = next
      else Reflect.deleteProperty(copy, "pendingRemovals")
      nextSlots[slot] = copy
    }
    if (!pendingChanged) return
    try {
      await this.options.store.saveService({ service: "worker", slots: nextSlots })
    } catch (error) {
      this.options.onLog?.({
        event: "deploy.worker.remove-pending-save-failed",
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async stopUnusedNew(instance: WorkerInstance): Promise<void> {
    try {
      const alive = await this.options.runtime.isAlive(instance).catch(() => true)
      if (alive) {
        await this.options.runtime.signalTerm(instance)
        await this.options.runtime.waitExited(instance, this.options.timing.drainTimeoutMs)
      }
    } catch {
      // discard still removes the container below
    } finally {
      try {
        await this.options.runtime.discard(instance)
      } catch {
        // keep the original failure
      }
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
      return this.swap({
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
        return this.swap({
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
      return this.swap({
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

  private async swap({
    state,
    mode,
    targetSlot,
    digest,
    generation,
  }: {
    state: ServiceState
    mode: "promotion" | "rollback"
    targetSlot: Slot
    digest: string
    generation: number
  }): Promise<WorkerDeployResult> {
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
    const newInstance = await this.step("startup", () =>
      this.options.runtime.start({
        slot: targetSlot,
        digest,
        generation,
        ...(knownContainerIds.length > 0 ? { knownContainerIds } : {}),
      })
    )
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
    if (!oldAlive) {
      try {
        await this.options.runtime.discard(oldInstance)
      } catch {
        // old container is already gone or exited; cleanup is best effort
      }
    } else {
      // State already records the new active worker and the old draining marker before SIGTERM.
      // If signalling fails, the new worker stays registered as active (never an unregistered
      // orphan) and a retry/retire never sends a second SIGTERM.
      await this.step("shutdown", () => this.options.runtime.signalTerm(oldInstance))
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
    const retiredContainers: { readonly slot: Slot; readonly containerId: string }[] = []
    pending.forEach((entry, index) => {
      const exit = exits[index] ?? { exited: false, code: null, signal: null }
      if (exit.exited) {
        exitedIds.add(entry.containerId)
        retiredContainers.push({ slot: entry.slot, containerId: entry.containerId })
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
                ...(record.pendingRemovals ? { pendingRemovals: record.pendingRemovals } : {}),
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
    await this.cleanupRetiredContainers(updated, retiredContainers)
    void activeSlot
    return { failures, alert: alertNow }
  }

  async retire(): Promise<{
    readonly service: "worker"
    readonly retired: boolean
    readonly drainingSlots: readonly Slot[]
    readonly alert: boolean
  }> {
    return this.withLock("worker-retire", async () => {
      const state = await this.ensureState()
      const activeSlot = activeSlotOf(state)
      const now = this.clock.now()
      const exitedIds = new Set<string>()
      const retiredContainers: { readonly slot: Slot; readonly containerId: string }[] = []
      let alertNow = false
      for (const slot of ["a", "b"] as const) {
        const record = state.slots[slot]
        if (record.state === "draining") {
          const instance = this.instanceFromRecord(record)
          const alive = await this.options.runtime.isAlive(instance).catch(() => true)
          if (!alive) {
            exitedIds.add(instance.containerId)
            retiredContainers.push({ slot, containerId: instance.containerId })
          }
        }
        for (const process of record.drainingProcesses ?? []) {
          const instance = this.instanceFromProcess(slot, process)
          const alive = await this.options.runtime.isAlive(instance).catch(() => true)
          if (!alive) {
            exitedIds.add(process.containerId)
            retiredContainers.push({ slot, containerId: process.containerId })
          }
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
                (record.drainingProcesses ?? []).filter(
                  (entry) => !exitedIds.has(entry.containerId)
                )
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
                  ...(record.pendingRemovals ? { pendingRemovals: record.pendingRemovals } : {}),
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
      await this.cleanupRetiredContainers(updated, retiredContainers)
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
    })
  }
}
