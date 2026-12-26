import type {
  CommandResult,
  EdgeSlotInstance,
  EdgeSlotRuntime,
  NginxController,
  NginxWorkerGeneration,
} from "../../nginx.mts"
import type { WorkerInstance, WorkerRuntime } from "../../worker.mts"
import {
  ORPHAN_SLOT_CONTAINER,
  OrchestratorError,
  SLOT_OBSERVATION_FAILED,
  type ContainerCleanup,
  type EdgeService,
  type Slot,
} from "../../state.mts"
import { dockerIdOf, isAmong } from "./container-reference.mts"

const cleanupOf = (ids: readonly string[]): ContainerCleanup => ({
  removed: ids.map((containerId) => ({ containerId, diagnostic: `output of ${containerId}` })),
  failures: [],
})

export type FakeRuntimeCall = {
  readonly action: "start" | "ready" | "alive" | "terminate" | "lookup"
  readonly service: EdgeService
  readonly slot: Slot
  readonly containerId?: string
}

export type FakeRuntimeOptions = {
  ready?: boolean
  alive?: boolean
  observable?: boolean
  terminateExits?: boolean
}

export const fakeEdgeRuntime = (options: FakeRuntimeOptions = {}) => {
  const calls: FakeRuntimeCall[] = []
  const started: EdgeSlotInstance[] = []
  const terminated: EdgeSlotInstance[] = []
  const removed: string[] = []
  // Containers that this runtime started and did not see stop. Any other ID stands for a container
  // of the initial state, alive while flags.alive holds.
  const instances = new Map<string, EdgeSlotInstance>()
  const stopped = new Set<string>()
  const requireObservable = () => {
    if (!flags.observable) throw new Error("docker failed: daemon error")
  }
  const alive = (containerId: string) => flags.alive && !stopped.has(containerId)
  const flags = {
    ready: options.ready ?? true,
    alive: options.alive ?? true,
    // False when Docker answers nothing about any container.
    observable: options.observable ?? true,
    terminateExits: options.terminateExits ?? true,
  }
  const runtime: EdgeSlotRuntime = {
    start: async ({ service, slot, digest, generation }) => {
      calls.push({ action: "start", service, slot })
      const occupied = [...instances.values()].some(
        (entry) => entry.service === service && entry.slot === slot
      )
      if (occupied) throw new OrchestratorError(ORPHAN_SLOT_CONTAINER, "slot already in use")
      const instance: EdgeSlotInstance = {
        service,
        slot,
        digest,
        generation,
        containerId: `${service}-${slot}-g${generation}-fake`,
      }
      started.push(instance)
      instances.set(instance.containerId, instance)
      return instance
    },
    waitReady: async (instance) => {
      calls.push({
        action: "ready",
        service: instance.service,
        slot: instance.slot,
        containerId: instance.containerId,
      })
      if (!flags.observable) {
        throw new OrchestratorError(SLOT_OBSERVATION_FAILED, "could not probe the edge container")
      }
      if (!alive(instance.containerId)) throw new Error("edge container exited before readiness")
      if (!flags.ready) throw new Error("edge container did not become ready")
      return true
    },
    liveInSlot: async ({ service, slot, except = [] }) => {
      calls.push({ action: "lookup", service, slot })
      requireObservable()
      return [...instances.values()]
        .filter(
          (instance) =>
            instance.service === service &&
            instance.slot === slot &&
            !isAmong(except, instance.containerId)
        )
        .map((instance) => ({ ...instance, dockerId: dockerIdOf(instance.containerId) }))
    },
    isAlive: async (instance) => {
      calls.push({
        action: "alive",
        service: instance.service,
        slot: instance.slot,
        containerId: instance.containerId,
      })
      requireObservable()
      return alive(instance.containerId)
    },
    terminate: async (instance) => {
      calls.push({
        action: "terminate",
        service: instance.service,
        slot: instance.slot,
        containerId: instance.containerId,
      })
      terminated.push(instance)
      requireObservable()
      if (flags.terminateExits) {
        instances.delete(instance.containerId)
        stopped.add(instance.containerId)
      }
      return flags.terminateExits
    },
    removeStopped: async ({ keep, recorded, intentSlots = [] }) => {
      const leftBehind: { containerId: string; name: string; slot?: string }[] = []
      const targets: string[] = []
      for (const id of new Set([...stopped, ...recorded])) {
        if (isAmong(keep, id) || (removed.includes(id) && !stopped.has(id))) continue
        const instance = instances.get(id)
        const proved =
          isAmong(recorded, id) || (instance !== undefined && intentSlots.includes(instance.slot))
        if (!proved) {
          if (instance) leftBehind.push({ containerId: id, name: id, slot: instance.slot })
          continue
        }
        if (stopped.has(id)) targets.push(id)
      }
      removed.push(...targets)
      const cleanup = cleanupOf(targets)
      return { ...cleanup, leftBehind }
    },
  }
  const crash = (containerId: string) => {
    instances.delete(containerId)
    stopped.add(containerId)
  }
  return { runtime, calls, started, terminated, removed, instances, flags, crash }
}

export type FakeNginxOptions = {
  workerPids?: number[]
  exitingWorkerPids?: number[]
  testCandidate?: boolean
  testActive?: boolean
  reload?: boolean
  reloadDelayMs?: number
  workersObserved?: boolean
  newWorkersAfterReload?: boolean
  activeTestFailure?: boolean
  keepOldWorkers?: boolean
  firstReloadHangs?: boolean
}

export const fakeWorkerRuntime = (
  options: {
    ready?: boolean
    exitOnSignal?: boolean
    exitCode?: number
    signalFailureOnce?: boolean
  } = {}
) => {
  const calls: { action: string; slot?: Slot; containerId?: string }[] = []
  const started: WorkerInstance[] = []
  const signals: WorkerInstance[] = []
  const removed: string[] = []
  const instances = new Map<string, WorkerInstance>()
  const exited = new Set<string>()
  const gone = new Set<string>()
  const keepAlive = new Set<string>()
  const flags = {
    ready: options.ready ?? true,
    exitOnSignal: options.exitOnSignal ?? true,
    exitCode: options.exitCode ?? 0,
    signalFailureOnce: options.signalFailureOnce ?? false,
    // False when Docker answers nothing about any container.
    observable: true,
  }
  const requireObservable = () => {
    if (!flags.observable) throw new Error("docker failed: daemon error")
  }
  const runtime: WorkerRuntime = {
    start: async ({ slot, digest, generation, knownContainerIds = [] }) => {
      calls.push({ action: "start", slot })
      const occupied = [...instances.values()].some(
        (entry) =>
          entry.slot === slot &&
          !exited.has(entry.containerId) &&
          !isAmong(knownContainerIds, entry.containerId)
      )
      if (occupied) throw new OrchestratorError(ORPHAN_SLOT_CONTAINER, "slot already in use")
      const instance: WorkerInstance = {
        service: "worker",
        slot,
        digest,
        generation,
        containerId: `worker-${slot}-g${generation}-fake`,
      }
      started.push(instance)
      instances.set(instance.containerId, instance)
      exited.delete(instance.containerId)
      gone.delete(instance.containerId)
      return instance
    },
    waitReady: async (instance, timeoutMs) => {
      void timeoutMs
      calls.push({ action: "ready", slot: instance.slot, containerId: instance.containerId })
      if (!flags.observable) {
        throw new OrchestratorError(SLOT_OBSERVATION_FAILED, "could not probe the worker container")
      }
      if (exited.has(instance.containerId)) {
        throw new Error("worker container exited before readiness")
      }
      if (!flags.ready) throw new Error("worker container did not become ready")
      return true
    },
    signalTerm: async (instance) => {
      calls.push({ action: "signal", slot: instance.slot, containerId: instance.containerId })
      if (exited.has(instance.containerId)) return
      requireObservable()
      signals.push(instance)
      if (flags.signalFailureOnce) {
        flags.signalFailureOnce = false
        throw new Error("injected signal failure")
      }
      if (flags.exitOnSignal && !keepAlive.has(instance.containerId)) {
        exited.add(instance.containerId)
      }
    },
    waitExited: async (instance, timeoutMs) => {
      void timeoutMs
      calls.push({ action: "wait-exit", slot: instance.slot, containerId: instance.containerId })
      requireObservable()
      if (exited.has(instance.containerId)) {
        return { exited: true, code: flags.exitCode, signal: null }
      }
      return { exited: false, code: null, signal: null }
    },
    liveInSlot: async ({ slot, except = [] }) => {
      calls.push({ action: "lookup", slot })
      requireObservable()
      return [...instances.values()]
        .filter((entry) => entry.slot === slot && !exited.has(entry.containerId))
        .map(({ containerId }) => containerId)
        .filter((id) => !isAmong(except, id))
    },
    isAlive: async (instance) => {
      calls.push({ action: "alive", slot: instance.slot, containerId: instance.containerId })
      requireObservable()
      return !exited.has(instance.containerId)
    },
    removeStopped: async ({ keep, recorded, intentSlots = [] }) => {
      const leftBehind: { containerId: string; name: string; slot?: string }[] = []
      const stopped: string[] = []
      for (const id of new Set([...exited, ...recorded])) {
        const instance = instances.get(id)
        if (isAmong(keep, id)) continue
        const proved =
          isAmong(recorded, id) || (instance !== undefined && intentSlots.includes(instance.slot))
        if (!proved) {
          if (instance) leftBehind.push({ containerId: id, name: id, slot: instance.slot })
          continue
        }
        if (exited.has(id) && !gone.has(id)) stopped.push(id)
      }
      for (const id of stopped) {
        calls.push({ action: "remove", containerId: id })
        gone.add(id)
      }
      removed.push(...stopped)
      return { ...cleanupOf(stopped), leftBehind }
    },
  }
  return {
    runtime,
    calls,
    started,
    signals,
    removed,
    instances,
    flags,
    keepAlive: (containerId: string) => keepAlive.add(containerId),
    release: (containerId: string) => {
      keepAlive.delete(containerId)
      exited.add(containerId)
    },
  }
}
export const fakeNginxController = (options: FakeNginxOptions = {}) => {
  const calls: string[] = []
  let activeWorkerPids = [...(options.workerPids ?? [10, 11])]
  let exitingWorkerPids = [...(options.exitingWorkerPids ?? [])]
  let workerPids = [...exitingWorkerPids, ...activeWorkerPids]
  let nextWorker = Math.max(...workerPids, 0) + 1
  const flags = {
    testCandidate: options.testCandidate ?? true,
    testActive: options.testActive ?? true,
    reload: options.reload ?? true,
    workersObserved: options.workersObserved ?? true,
    masterIdle: true,
    newWorkersAfterReload: options.newWorkersAfterReload ?? true,
    reloadDelayMs: options.reloadDelayMs ?? 0,
    keepOldWorkers: options.keepOldWorkers ?? false,
    firstReloadHangs: options.firstReloadHangs ?? false,
  }
  let reloads = 0
  let reloadCalls = 0
  let hungReload = false
  const controller: NginxController = {
    testCandidate: async (path) => {
      calls.push(`test-candidate:${path}`)
      return { ok: flags.testCandidate, output: flags.testCandidate ? "ok" : "candidate failed" }
    },
    testActive: async () => {
      calls.push("test-active")
      return { ok: flags.testActive, output: flags.testActive ? "ok" : "active failed" }
    },
    reload: async () => {
      calls.push("reload")
      reloadCalls++
      if (flags.firstReloadHangs && !hungReload) {
        hungReload = true
        return new Promise<CommandResult>(() => {})
      }
      if (flags.reloadDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, flags.reloadDelayMs))
      }
      if (!flags.reload) return { ok: false, output: "reload failed" }
      reloads++
      if (flags.newWorkersAfterReload) {
        const fresh = Array.from(
          { length: Math.max(1, activeWorkerPids.length) },
          () => nextWorker++
        )
        if (flags.keepOldWorkers) {
          // Old workers are shutting down while keeping their connections open.
          exitingWorkerPids = [...exitingWorkerPids, ...activeWorkerPids]
          activeWorkerPids = fresh
          workerPids = [...exitingWorkerPids, ...activeWorkerPids]
        } else {
          exitingWorkerPids = []
          activeWorkerPids = fresh
          workerPids = [...fresh]
        }
      }
      return { ok: true, output: "reloaded" }
    },
    workers: async (): Promise<NginxWorkerGeneration> => {
      calls.push("workers")
      if (!flags.workersObserved) throw new Error("cannot observe workers")
      return {
        masterPid: 1,
        masterIdle: flags.masterIdle,
        workerPids: [...workerPids],
        activeWorkerPids: [...activeWorkerPids],
      }
    },
  }
  return {
    controller,
    calls,
    flags,
    setWorkers: (pids: number[], active?: number[]) => {
      activeWorkerPids = [...(active ?? pids)]
      workerPids = [...pids]
      exitingWorkerPids = workerPids.filter((pid) => !activeWorkerPids.includes(pid))
      nextWorker = Math.max(nextWorker, ...pids.map((pid) => pid + 1))
    },
    get workers() {
      return [...workerPids]
    },
    get activeWorkers() {
      return [...activeWorkerPids]
    },
    get exitingWorkers() {
      return [...exitingWorkerPids]
    },
    get reloads() {
      return reloads
    },
    get reloadCalls() {
      return reloadCalls
    },
  }
}
