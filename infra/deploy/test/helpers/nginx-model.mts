// Model of the Nginx master and of the slot containers for the ordering and crash tests. As in the
// real master, SIGHUPs only set a flag: one configuration cycle runs at a time, reads the include
// when it starts and creates its workers when it ends, which may be long after the reload command
// returned. Each worker remembers the slots it loaded, so a SIGTERM to a slot that some living
// worker may still use is always recorded as a violation. With `file`, the state outlives the
// process that drives it.
import { existsSync, readFileSync, writeFileSync } from "node:fs"

import type {
  EdgeSlotInstance,
  EdgeSlotRuntime,
  NginxController,
  NginxWorkerGeneration,
} from "../../nginx.mts"
import { parseActiveSlotFromUpstreams, type EdgeService, type Slot } from "../../state.mts"

const EDGE_SERVICES = ["web", "api", "rum"] as const

type ModelWorker = {
  readonly pid: number
  readonly slots: Readonly<Record<EdgeService, Slot>>
  leaving: boolean
}

type ModelState = {
  workers: ModelWorker[]
  nextPid: number
  containers: (EdgeSlotInstance & { alive: boolean })[]
  signals: string[]
  violations: string[]
}

export type NginxModelOptions = {
  readonly includePath: string
  readonly file?: string
  readonly workerCount?: number
  // Duration of the n-th configuration cycle (from 1), between reading the include and creating the
  // workers.
  readonly cycleMs?: (cycle: number) => number
  readonly reloadResult?: (call: number) => boolean
  // False when the master rejects the n-th cycle after the reload command already succeeded.
  readonly cycleApplies?: (cycle: number) => boolean
}

export class NginxModel {
  private readonly options: NginxModelOptions
  private state: ModelState
  private hangupPending = false
  private cycling = false
  private cycles = 0
  private disposed = false
  // While true, a worker that is told to leave keeps serving its open streams.
  keepStreams = false
  // While true, a worker told to leave has not handled the message yet and still looks active.
  leavingLooksActive = false
  reloadCalls = 0

  constructor(options: NginxModelOptions) {
    this.options = options
    this.state =
      options.file && existsSync(options.file)
        ? (JSON.parse(readFileSync(options.file, "utf8")) as ModelState)
        : { workers: [], nextPid: 100, containers: [], signals: [], violations: [] }
    if (this.state.workers.length === 0) this.forkWorkers(this.readInclude())
    this.save()
  }

  // Ignores whatever a cycle still running would do after the test.
  dispose(): void {
    this.disposed = true
  }

  private save(): void {
    if (this.options.file) writeFileSync(this.options.file, JSON.stringify(this.state))
  }

  private readInclude(): Record<EdgeService, Slot> {
    const include = readFileSync(this.options.includePath, "utf8")
    return Object.fromEntries(
      EDGE_SERVICES.map((service) => [service, parseActiveSlotFromUpstreams(include, service)])
    ) as Record<EdgeService, Slot>
  }

  private forkWorkers(slots: Record<EdgeService, Slot>): void {
    for (let index = 0; index < (this.options.workerCount ?? 2); index++) {
      this.state.workers.push({ pid: this.state.nextPid++, slots, leaving: false })
    }
  }

  private finishCycle(slots: Record<EdgeService, Slot>): void {
    for (const worker of this.state.workers) worker.leaving = true
    this.forkWorkers(slots)
    if (!this.keepStreams) this.finishStreams()
    this.save()
  }

  private async runCycles(): Promise<void> {
    this.cycling = true
    while (this.hangupPending) {
      this.hangupPending = false
      const slots = this.readInclude()
      const cycle = ++this.cycles
      const duration = this.options.cycleMs?.(cycle) ?? 0
      if (duration > 0) await new Promise((resolve) => setTimeout(resolve, duration))
      if (this.disposed) return
      if (this.options.cycleApplies?.(cycle) !== false) this.finishCycle(slots)
    }
    this.cycling = false
  }

  hangup(): void {
    this.hangupPending = true
    if (!this.cycling) void this.runCycles()
  }

  finishStreams(): void {
    this.state.workers = this.state.workers.filter((worker) => !worker.leaving)
    this.save()
  }

  // Reproduces the master replacing a crashed worker: a new PID with the configuration in force.
  crashWorkers(): void {
    this.state.workers = this.state.workers.map((worker) =>
      worker.leaving ? worker : { ...worker, pid: this.state.nextPid++ }
    )
  }

  addContainer(instance: EdgeSlotInstance): void {
    this.state.containers.push({ ...instance, alive: true })
    this.save()
  }

  failContainer(containerId: string): void {
    const container = this.state.containers.find((entry) => entry.containerId === containerId)
    if (container) container.alive = false
    this.save()
  }

  signal(containerId: string): void {
    const container = this.state.containers.find((entry) => entry.containerId === containerId)
    if (!container) throw new Error(`unknown container ${containerId}`)
    const users = this.usersOf(container.service, container.slot)
    if (users.length > 0) {
      this.state.violations.push(`${containerId} signalled while loaded by ${users.join(",")}`)
    }
    this.state.signals.push(containerId)
    container.alive = false
    this.save()
  }

  usersOf(service: EdgeService, slot: Slot): number[] {
    return this.state.workers
      .filter((worker) => worker.slots[service] === slot)
      .map((worker) => worker.pid)
  }

  // Slot that a new request reaches, or undefined when it would get a 502.
  routedTo(service: EdgeService): Slot | undefined {
    const slots = new Set(
      this.state.workers.filter((worker) => !worker.leaving).map((worker) => worker.slots[service])
    )
    const served = [...slots].every((slot) =>
      this.state.containers.some(
        (entry) => entry.service === service && entry.slot === slot && entry.alive
      )
    )
    return served && slots.size === 1 ? [...slots][0] : undefined
  }

  get signals(): readonly string[] {
    return this.state.signals
  }

  get violations(): readonly string[] {
    return this.state.violations
  }

  readonly controller: NginxController = {
    testCandidate: async () => ({ ok: true, output: "ok" }),
    testActive: async () => ({ ok: true, output: "ok" }),
    reload: async () => {
      this.reloadCalls++
      if (this.options.reloadResult?.(this.reloadCalls) === false) {
        return { ok: false, output: "injected reload failure" }
      }
      this.hangup()
      return { ok: true, output: "signal process started" }
    },
    workers: async (): Promise<NginxWorkerGeneration> => ({
      masterPid: 1,
      masterIdle: !this.hangupPending && !this.cycling,
      workerPids: this.state.workers.map((worker) => worker.pid),
      activeWorkerPids: this.state.workers
        .filter((worker) => !worker.leaving || this.leavingLooksActive)
        .map((worker) => worker.pid),
    }),
  }

  readonly runtime: EdgeSlotRuntime = {
    start: async (input) => {
      const instance = {
        ...input,
        containerId: `${input.service}-${input.slot}-g${input.generation}`,
      }
      if ((await this.runtime.liveInSlot(input)).length > 0) throw new Error("slot already in use")
      this.addContainer(instance)
      return instance
    },
    waitReady: async () => true,
    isAlive: async ({ containerId }) =>
      this.state.containers.some((entry) => entry.containerId === containerId && entry.alive),
    liveInSlot: async ({ service, slot }) =>
      this.state.containers
        .filter((entry) => entry.service === service && entry.slot === slot && entry.alive)
        .map(({ containerId, digest, generation }) => ({
          service,
          slot,
          containerId,
          digest,
          generation,
        })),
    terminate: async ({ containerId }) => {
      const container = this.state.containers.find((entry) => entry.containerId === containerId)
      if (container?.alive) this.signal(containerId)
      return true
    },
    removeContainer: async (containerId) => {
      this.state.containers = this.state.containers.filter(
        (entry) => entry.containerId !== containerId
      )
      this.save()
    },
  }
}
