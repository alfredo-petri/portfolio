import type {
  CommandResult,
  EdgeSlotInstance,
  EdgeSlotRuntime,
  NginxController,
  NginxWorkerGeneration,
} from "../../nginx.mts"
import type { WorkerInstance, WorkerRuntime } from "../../worker.mts"
import type { EdgeService, Slot } from "../../state.mts"

export type FakeRuntimeCall = {
  readonly action: "start" | "ready" | "alive" | "terminate" | "lookup"
  readonly service: EdgeService
  readonly slot: Slot
  readonly containerId?: string
}

export type FakeRuntimeOptions = {
  ready?: boolean
  alive?: boolean
  terminateExits?: boolean
}

export const fakeEdgeRuntime = (options: FakeRuntimeOptions = {}) => {
  const calls: FakeRuntimeCall[] = []
  const started: EdgeSlotInstance[] = []
  const terminated: EdgeSlotInstance[] = []
  const removed: string[] = []
  const instances = new Map<string, EdgeSlotInstance>()
  const flags = {
    ready: options.ready ?? true,
    alive: options.alive ?? true,
    terminateExits: options.terminateExits ?? true,
  }
  const runtime: EdgeSlotRuntime = {
    start: async ({ service, slot, digest, generation }) => {
      calls.push({ action: "start", service, slot })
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
      return flags.ready
    },
    liveInSlot: async ({ service, slot }) => {
      calls.push({ action: "lookup", service, slot })
      return [...instances.values()].filter(
        (instance) => instance.service === service && instance.slot === slot
      )
    },
    isAlive: async (instance) => {
      calls.push({
        action: "alive",
        service: instance.service,
        slot: instance.slot,
        containerId: instance.containerId,
      })
      return flags.alive
    },
    terminate: async (instance) => {
      calls.push({
        action: "terminate",
        service: instance.service,
        slot: instance.slot,
        containerId: instance.containerId,
      })
      terminated.push(instance)
      if (flags.terminateExits) instances.delete(instance.containerId)
      return flags.terminateExits
    },
    diagnose: async (instance) => `container=${instance.containerId}`,
    // Started instances leave the map only when they stop, so the ones still there are running.
    removeStopped: async ({ keep, recorded }) => {
      const stopped = recorded.filter((id) => !keep.includes(id) && !instances.has(id))
      removed.push(...stopped)
      return { removed: stopped, failures: [] }
    },
  }
  return { runtime, calls, started, terminated, removed, instances, flags }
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
  const discarded: WorkerInstance[] = []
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
  }
  const runtime: WorkerRuntime = {
    start: async ({ slot, digest, generation }) => {
      calls.push({ action: "start", slot })
      const instance: WorkerInstance = {
        service: "worker",
        slot,
        digest,
        generation,
        containerId: `worker-${slot}-g${generation}-fake`,
      }
      started.push(instance)
      instances.set(instance.containerId, instance)
      return instance
    },
    waitReady: async (instance, timeoutMs) => {
      void timeoutMs
      calls.push({ action: "ready", slot: instance.slot, containerId: instance.containerId })
      return flags.ready
    },
    signalTerm: async (instance) => {
      calls.push({ action: "signal", slot: instance.slot, containerId: instance.containerId })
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
      if (exited.has(instance.containerId)) {
        return { exited: true, code: flags.exitCode, signal: null }
      }
      return { exited: false, code: null, signal: null }
    },
    isAlive: async (instance) => {
      calls.push({ action: "alive", slot: instance.slot, containerId: instance.containerId })
      return !exited.has(instance.containerId)
    },
    discard: async (instance) => {
      calls.push({ action: "discard", slot: instance.slot, containerId: instance.containerId })
      discarded.push(instance)
      exited.add(instance.containerId)
    },
    removeStopped: async ({ keep, recorded }) => {
      const stopped = [...new Set([...exited, ...recorded])].filter(
        (id) => !keep.includes(id) && exited.has(id) && !gone.has(id)
      )
      for (const id of stopped) gone.add(id)
      removed.push(...stopped)
      return { removed: stopped, failures: [] }
    },
  }
  return {
    runtime,
    calls,
    started,
    signals,
    discarded,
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
