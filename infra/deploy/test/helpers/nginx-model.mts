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
import {
  ORPHAN_SLOT_CONTAINER,
  OrchestratorError,
  SLOT_OBSERVATION_FAILED,
  parseActiveSlotFromUpstreams,
  type EdgeService,
  type Slot,
} from "../../state.mts"
import { dockerIdOf, isAmong, refersTo } from "./container-reference.mts"
import type { VirtualTime } from "./virtual-time.mts"

const EDGE_SERVICES = ["web", "api", "rum"] as const

type ModelWorker = {
  readonly pid: number
  readonly slots: Readonly<Record<EdgeService, Slot>>
  leaving: boolean
}

// Every one but "stopped" is alive for Docker. "unavailable" is a container that serves while the
// daemon fails to run the probe.
export type ContainerHealth =
  | "ready"
  | "unready"
  | "restarting"
  | "paused"
  | "unavailable"
  | "stopped"

type ModelState = {
  workers: ModelWorker[]
  nextPid: number
  masterPid: number
  containers: (EdgeSlotInstance & { health: ContainerHealth })[]
  signals: string[]
  violations: string[]
  // Services whose new requests are answered at this moment.
  serving: EdgeService[]
}

export type NginxModelOptions = {
  readonly includePath: string
  readonly time: VirtualTime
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
  // Containers whose state Docker fails to report, and whether it fails to remove or list any.
  readonly unobservable = new Set<string>()
  removalFails = false
  listingFails = false
  // Health of the containers created from now on.
  nextHealth: ContainerHealth = "ready"
  // While true, a worker told to leave has not handled the message yet and still looks active.
  leavingLooksActive = false
  reloadCalls = 0

  constructor(options: NginxModelOptions) {
    this.options = options
    this.state =
      options.file && existsSync(options.file)
        ? (JSON.parse(readFileSync(options.file, "utf8")) as ModelState)
        : {
            workers: [],
            nextPid: 100,
            masterPid: 1,
            containers: [],
            signals: [],
            violations: [],
            serving: [],
          }
    if (this.state.workers.length === 0) this.forkWorkers(this.readInclude())
    this.save("test")
  }

  // Ignores whatever a cycle still running would do after the test.
  dispose(): void {
    this.disposed = true
  }

  // Every change passes here, so the route is measured at each transition and not only sampled.
  // A service that stops answering is a violation unless the test itself broke it.
  private save(cause: "orchestrator" | "test" = "orchestrator"): void {
    const serving = EDGE_SERVICES.filter((service) => this.answers(service))
    if (cause === "orchestrator") {
      for (const service of this.state.serving) {
        if (!serving.includes(service)) this.state.violations.push(`${service} stopped answering`)
      }
    }
    this.state.serving = serving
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
      if (duration > 0) await this.options.time.sleep(duration)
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

  // For tests of the containers alone.
  detachWorkers(): void {
    this.state.workers = []
    this.save("test")
  }

  // Another master took over, as after a restart of the Nginx service: its workers loaded the
  // include that was on disk at that moment.
  replaceMaster(): void {
    this.state.masterPid = this.state.nextPid++
    this.state.workers = []
    this.forkWorkers(this.readInclude())
    this.save("test")
  }

  // Reproduces the master replacing a crashed worker: a new PID with the configuration in force.
  crashWorkers(): void {
    this.state.workers = this.state.workers.map((worker) =>
      worker.leaving ? worker : { ...worker, pid: this.state.nextPid++ }
    )
  }

  addContainer(instance: EdgeSlotInstance): void {
    this.state.containers.push({ ...instance, health: this.nextHealth })
    this.save("test")
  }

  private find(containerId: string) {
    return this.state.containers.find((entry) => refersTo(containerId, entry.containerId))
  }

  private require(containerId: string) {
    const container = this.find(containerId)
    if (!container) throw new Error(`unknown container ${containerId}`)
    return container
  }

  healthOf(containerId: string): ContainerHealth {
    return this.find(containerId)?.health ?? "stopped"
  }

  // What happens to a container without the orchestrator: a crash, `docker pause`, `docker stop`.
  setHealth(containerId: string, health: ContainerHealth): void {
    this.require(containerId).health = health
    this.save("test")
  }

  // `docker rm -f` by someone else.
  forgetContainer(containerId: string): void {
    this.state.containers = this.state.containers.filter(
      (entry) => entry.containerId !== containerId
    )
    this.save("test")
  }

  // Containers of a service, as `docker ps -a` lists them.
  containersOf(service: EdgeService): { readonly containerId: string; readonly alive: boolean }[] {
    return this.state.containers
      .filter((entry) => entry.service === service)
      .map(({ containerId, health }) => ({ containerId, alive: health !== "stopped" }))
  }

  signal(containerId: string): void {
    const container = this.require(containerId)
    const users = this.usersOf(container.service, container.slot)
    if (users.length > 0) {
      this.state.violations.push(`${containerId} signalled while loaded by ${users.join(",")}`)
    }
    this.state.signals.push(containerId)
    container.health = "stopped"
    this.save()
  }

  usersOf(service: EdgeService, slot: Slot): number[] {
    return this.state.workers
      .filter((worker) => worker.slots[service] === slot)
      .map((worker) => worker.pid)
  }

  // Slot that answers every new request, or undefined when some get no answer.
  routedTo(service: EdgeService): Slot | undefined {
    const slots = new Set(
      this.state.workers.filter((worker) => !worker.leaving).map((worker) => worker.slots[service])
    )
    const answered = [...slots].every((slot) =>
      this.state.containers.some(
        (entry) =>
          entry.service === service &&
          entry.slot === slot &&
          (entry.health === "ready" || entry.health === "unavailable")
      )
    )
    return answered && slots.size === 1 ? [...slots][0] : undefined
  }

  answers(service: EdgeService): boolean {
    return this.routedTo(service) !== undefined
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
      masterPid: this.state.masterPid,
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
      const live = await this.runtime.liveInSlot(input)
      if (live.length > 0) {
        throw new OrchestratorError(ORPHAN_SLOT_CONTAINER, "slot already in use", {
          containerIds: live.map((entry) => entry.containerId),
        })
      }
      this.addContainer(instance)
      return instance
    },
    waitReady: async (instance, timeoutMs) => {
      const { time } = this.options
      const deadline = time.now() + timeoutMs
      for (;;) {
        const health = this.unobservable.has(instance.containerId)
          ? "unavailable"
          : (this.find(instance.containerId)?.health ?? "stopped")
        if (health === "stopped") throw new Error("edge container exited before readiness")
        if (health === "ready") return true
        if (time.now() >= deadline) {
          if (health !== "unavailable") {
            throw new Error(`edge container did not become ready: ${health}`)
          }
          throw new OrchestratorError(SLOT_OBSERVATION_FAILED, "could not probe the edge container")
        }
        await time.spend(5)
      }
    },
    isAlive: async ({ containerId }) => {
      if (this.unobservable.has(containerId)) throw new Error("docker inspect failed: daemon error")
      return (this.find(containerId)?.health ?? "stopped") !== "stopped"
    },
    liveInSlot: async ({ service, slot, except = [] }) => {
      if (this.listingFails) throw new Error("docker ps failed: daemon error")
      return this.state.containers
        .filter(
          (entry) =>
            entry.service === service &&
            entry.slot === slot &&
            entry.health !== "stopped" &&
            !isAmong(except, entry.containerId)
        )
        .map(({ containerId, digest, generation }) => ({
          service,
          slot,
          containerId,
          dockerId: dockerIdOf(containerId),
          digest,
          generation,
        }))
    },
    terminate: async ({ containerId }) => {
      if (this.unobservable.has(containerId)) throw new Error("docker inspect failed: daemon error")
      if ((this.find(containerId)?.health ?? "stopped") !== "stopped") this.signal(containerId)
      return true
    },
    removeStopped: async ({ service, keep, recorded, intentSlots = [] }) => {
      const removed: { containerId: string; diagnostic: string }[] = []
      const failures: { containerId: string; error: string }[] = []
      const leftBehind: { containerId: string; name: string; slot?: string }[] = []
      const listed = this.containersOf(service)
        .filter((entry) => !entry.alive)
        .map((entry) => entry.containerId)
      for (const container of new Set([...listed, ...recorded].map((name) => this.find(name)))) {
        if (!container || isAmong(keep, container.containerId)) continue
        const { containerId } = container
        const proved = isAmong(recorded, containerId) || intentSlots.includes(container.slot)
        if (!proved) {
          leftBehind.push({ containerId, name: containerId, slot: container.slot })
          continue
        }
        const alive = container.health !== "stopped"
        if (alive || this.removalFails) {
          failures.push({ containerId, error: alive ? "is running" : "daemon error" })
          continue
        }
        this.state.containers = this.state.containers.filter((entry) => entry !== container)
        this.save()
        removed.push({ containerId, diagnostic: `output of ${containerId}` })
      }
      return { removed, failures, leftBehind }
    },
  }
}
