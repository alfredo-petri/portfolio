// Nginx edge promotion, rollback and retirement orchestrator (Spec 004, 3.1 and 8.4; T15/T32).
// It owns only the generated active include under the dedicated portfolio directory, validates a
// staged candidate tree with `nginx -t -c <config-candidata>` before touching active bytes, switches
// the include with tmp+rename in the same directory, runs `nginx -t` and reload, proves which worker
// generation loaded it and waits for every previous worker PID to disappear before SIGTERM.
//
// SIGHUP is asynchronous: the master may read or apply a reload long after `nginx -s reload`
// returned, so a new worker PID alone never tells which include it loaded. The only accepted proof
// is ordered (proveLoadedInclude): write the include; observe the idle master, which means every
// reload that could have read the older bytes has finished; list the workers; reload; observe the
// idle master again with all active workers replaced. Whatever was in the list, or is leaving, may
// hold older bytes. Every active worker loaded the bytes on disk.
import {
  chmodSync,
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
  RECOVERY_SLOT_NOT_ALIVE,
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
  // True only when the master had applied (or rejected) every reload signal sent before this
  // observation and forked the resulting workers, which are therefore part of it.
  readonly masterIdle: boolean
  readonly workerPids: readonly number[]
  // Workers still accepting/fulfilling new requests, excluding workers marked "is shutting down"
  // from a previous reload (possibly triggered by another service or externally).
  readonly activeWorkerPids?: readonly number[]
}

// Every command must give up after timeoutMs. A reload abandoned this way may still be delivered
// later; the ordered proof tolerates it.
export interface NginxController {
  testCandidate(configPath: string, timeoutMs?: number): Promise<CommandResult>
  testActive(timeoutMs?: number): Promise<CommandResult>
  reload(timeoutMs?: number): Promise<CommandResult>
  workers(timeoutMs?: number): Promise<NginxWorkerGeneration>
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
  // Every live container of the slot, including one that no state file records.
  liveInSlot(input: { service: EdgeService; slot: Slot }): Promise<EdgeSlotInstance[]>
  // Signals SIGTERM once and waits until the process/container is gone, up to timeoutMs.
  terminate(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean>
  // Removes an already retired container, treating an absent container as already removed.
  removeContainer(containerId: string): Promise<void>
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
  | "after-retired"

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

export type LeftRunningReason =
  | "loaded_include_unproven"
  | "suspect_workers_alive"
  | "termination_failed"

export type NginxAlert =
  | {
      readonly service: EdgeService
      readonly slot: Slot
      readonly kind: "second-limit-exceeded"
      readonly drainingSince: string
      readonly secondDeadlineAt: string
      readonly observedAt: string
      readonly retireAttempts: number
    }
  | {
      // The target of a failed switch was left running and needs recover() or retire().
      readonly service: EdgeService
      readonly slot: Slot
      readonly kind: "failed-target-left-running"
      readonly containerId: string
      readonly reason: LeftRunningReason
      readonly observedAt: string
    }

export type EdgeRecoveryResult = {
  readonly includeRestored: boolean
  // Containers that no state file records, found in slots that are not in use.
  readonly orphans: readonly (EdgeSlotInstance & { readonly terminated: boolean })[]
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

// Runtime readiness diagnostics run after the readiness deadline; the outer safety timeout must
// leave room for them to finish before it wins with a generic error.
const READINESS_DIAGNOSTIC_ALLOWANCE_MS = 30_000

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

// A controller that tells leaving workers apart is authoritative. Otherwise the workers already
// recorded as retiring are discounted.
const activeWorkerPidsOf = (
  generation: NginxWorkerGeneration,
  retiring?: ReadonlySet<number>
): readonly number[] =>
  generation.activeWorkerPids ?? generation.workerPids.filter((pid) => !retiring?.has(pid))

type LoadedIncludeProof = {
  // The only workers that may have loaded an include older than the one on disk.
  readonly suspectPids: readonly number[]
  readonly generation: NginxWorkerGeneration
}

type RestoreOutcome =
  // No worker was created since before the include changed: nothing can have loaded the target.
  | { readonly kind: "unexposed" }
  | { readonly kind: "proven"; readonly suspectPids: readonly number[] }
  | { readonly kind: "unproven"; readonly observedPids: readonly number[] }

const retiringPidsOf = (states: Record<EdgeService, ServiceState>): ReadonlySet<number> =>
  new Set(
    Object.values(states).flatMap((state) =>
      (["a", "b"] as const).flatMap((slot) => state.slots[slot].retiringWorkerPids ?? [])
    )
  )

const withoutGuard = (record: SlotRecord): SlotRecord => {
  const copy = { ...record }
  Reflect.deleteProperty(copy, "retirementBlockedAt")
  return copy
}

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
  mkdirSync(destination, { recursive: true, mode: 0o700 })
  chmodSync(destination, 0o700)
  for (const entry of readdirSync(source)) {
    const sourcePath = join(source, entry)
    const destinationPath = join(destination, entry)
    if (skip && (sourcePath === skip || sourcePath.startsWith(`${skip}/`))) continue
    const stats = statSync(sourcePath)
    if (stats.isDirectory()) {
      copyTreeRewritten(sourcePath, destinationPath, skip, rewrites)
    } else if (stats.isFile()) {
      const mode = stats.mode & 0o777
      const content = readFileSync(sourcePath)
      if (!content.includes(0)) {
        writeFileSync(destinationPath, rewriteVirtualPaths(content.toString("utf8"), rewrites), {
          mode,
        })
      } else {
        writeFileSync(destinationPath, content, { mode })
      }
      // writeFileSync's mode is filtered by umask; restore the exact source permissions.
      chmodSync(destinationPath, mode)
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
    mkdirSync(candidateDir, { recursive: true, mode: 0o700 })
    chmodSync(candidateDir, 0o700)
    for (const entry of readdirSync(candidateDir)) {
      rmSync(join(candidateDir, entry), { recursive: true, force: true })
    }
  }

  private safeClearCandidate(context: Readonly<Record<string, unknown>> = {}): void {
    try {
      this.emptyCandidateDirectory()
    } catch (error) {
      this.options.onLog?.({
        event: "deploy.nginx.candidate-cleanup-failed",
        ...context,
        error: error instanceof Error ? error.message : String(error),
      })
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

  // Every Nginx command respects the configured limit, in the adapter and here.
  private command<T>(label: string, run: (timeoutMs: number) => Promise<T>): Promise<T> {
    const { reloadTimeoutMs } = this.options.timing
    return withTimeout(run(reloadTimeoutMs), reloadTimeoutMs, label)
  }

  private observeWorkers(): Promise<NginxWorkerGeneration> {
    return this.command("nginx worker observation", (timeoutMs) =>
      this.options.controller.workers(timeoutMs)
    )
  }

  private reloadNginx(label: string): Promise<CommandResult> {
    return this.command(label, (timeoutMs) => this.options.controller.reload(timeoutMs))
  }

  private get settleTimeoutMs(): number {
    return Math.max(this.options.timing.generationTimeoutMs, this.options.timing.reloadTimeoutMs)
  }

  // Waits for an idle master in two consecutive readings: a worker told to leave right before the
  // first one still looks active until it handles the message.
  private async settledWorkers(): Promise<NginxWorkerGeneration | undefined> {
    const deadline = Date.now() + this.settleTimeoutMs
    let previous: NginxWorkerGeneration | undefined
    for (;;) {
      try {
        const current = await this.observeWorkers()
        if (
          previous?.masterIdle === true &&
          current.masterIdle === true &&
          previous.masterPid === current.masterPid
        ) {
          return current
        }
        previous = current
      } catch {
        // An observability failure proves nothing.
        previous = undefined
      }
      if (Date.now() >= deadline) return undefined
      await sleep(this.pollIntervalMs)
    }
  }

  // After a reload sent once `settled` was observed, proves that all active workers were replaced.
  private async waitForReplacement(
    settled: NginxWorkerGeneration,
    timeoutMs: number,
    retiring: ReadonlySet<number>
  ): Promise<LoadedIncludeProof | undefined> {
    const expectedWorkers = Math.max(1, activeWorkerPidsOf(settled, retiring).length)
    const deadline = Date.now() + timeoutMs
    for (;;) {
      try {
        const current = await this.observeWorkers()
        const active = activeWorkerPidsOf(current, retiring)
        if (
          current.masterIdle === true &&
          current.masterPid === settled.masterPid &&
          active.length === expectedWorkers &&
          !active.some((pid) => settled.workerPids.includes(pid))
        ) {
          const leaving = current.workerPids.filter((pid) => !active.includes(pid))
          return {
            suspectPids: [...new Set([...settled.workerPids, ...leaving])],
            generation: current,
          }
        }
      } catch {
        // Observability failure follows the same timeout path as an unobserved new generation.
      }
      if (Date.now() >= deadline) return undefined
      await sleep(this.pollIntervalMs)
    }
  }

  // Proves that the include already on disk is the one loaded. Must be called after writing it.
  private async proveLoadedInclude(
    retiring: ReadonlySet<number>
  ): Promise<LoadedIncludeProof | undefined> {
    const settled = await this.settledWorkers()
    if (!settled) return undefined
    const reload = await this.reloadNginx("nginx reload")
    if (!reload.ok) return undefined
    return this.waitForReplacement(settled, this.settleTimeoutMs, retiring)
  }

  // Puts the previous include back and finds out which workers may have loaded the failed target.
  private async restorePrevious(input: {
    readonly previousInclude: Buffer
    readonly before: NginxWorkerGeneration
    readonly reloadAttempted: boolean
    readonly retiring: ReadonlySet<number>
  }): Promise<RestoreOutcome> {
    const { before, retiring } = input
    const suspects = (pids: readonly number[]) =>
      pids.filter((pid) => !before.workerPids.includes(pid))
    try {
      restoreBytes(this.activeIncludePath, input.previousInclude)
      if (!input.reloadAttempted) {
        const settled = await this.settledWorkers()
        if (settled?.masterPid === before.masterPid && suspects(settled.workerPids).length === 0) {
          return { kind: "unexposed" }
        }
      }
      try {
        await this.command("restored nginx -t", (timeoutMs) =>
          this.options.controller.testActive(timeoutMs)
        )
      } catch {
        // best effort; the restore still runs
      }
      // The restored bytes must be loaded even when a slow master prevents the proof, so the first
      // round reloads regardless. The second one proves it once the master catches up.
      for (let round = 0; round < 2; round++) {
        const settled = await this.settledWorkers()
        const reload = await this.reloadNginx("restored nginx reload")
        if (!reload.ok) break
        if (!settled) continue
        const proof = await this.waitForReplacement(settled, this.settleTimeoutMs, retiring)
        if (!proof) break
        return { kind: "proven", suspectPids: suspects(proof.suspectPids) }
      }
    } catch {
      // The original failure is reported; without proof the target stays untouched.
    }
    const observed = await this.observeWorkers().catch(() => undefined)
    return { kind: "unproven", observedPids: suspects(observed?.workerPids ?? []) }
  }

  private async waitForOldWorkersGone(
    previousWorkerPids: readonly number[],
    timeoutMs: number
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      try {
        const current = await this.observeWorkers()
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
    let includeTouched = false
    let reloadAttempted = false
    let committed = false
    let workersBefore: NginxWorkerGeneration | undefined
    // Workers still leaving because of any service are not part of the active generation: the Nginx
    // master and its worker pool are shared by every vhost.
    const retiring = retiringPidsOf(states)
    // Whether the draining target already lacked a proof: this operation must not hide that.
    const guardedBefore = state.slots[targetSlot].retirementBlockedAt
    const unprovenBefore =
      guardedBefore !== undefined || !state.slots[targetSlot].retiringWorkerPids?.length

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
              this.options.timing.startupTimeoutMs + READINESS_DIAGNOSTIC_ALLOWANCE_MS,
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
        this.command("candidate nginx -t", (timeoutMs) =>
          this.options.controller.testCandidate(candidateConfigPath, timeoutMs)
        )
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

      // Workers that exist before the include changes cannot have loaded the target through it.
      workersBefore = await step("worker-generation", () => this.observeWorkers())
      if (!request.startNew) {
        // From here on a crash or an unrelated reload may load the draining slot again, so its
        // retirement needs a new proof.
        await step("rollback-guard-save", async () => {
          const current = (await this.options.store.readService(service)).slots[targetSlot]
          const now = this.clock.now().toISOString()
          await this.options.store.saveSlot({
            ...current,
            retirementBlockedAt: guardedBefore ?? now,
            updatedAt: now,
          })
        })
      }

      await step("rename", () => this.stage("before-rename"))
      includeTouched = true
      await step("rename", async () => {
        writeAtomicBytes(
          this.activeIncludePath,
          Buffer.from(candidateContent, "utf8"),
          this.options.atomicWriteHook
        )
      })
      await step("rename", () => this.stage("after-rename"))

      await step("active-test", () => this.stage("before-active-test"))
      const activeTest = await step("active-test", () =>
        this.command("active nginx -t", (timeoutMs) =>
          this.options.controller.testActive(timeoutMs)
        )
      )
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
      const settled = await step("worker-generation", () => this.settledWorkers())
      if (!settled) {
        throw failure(
          "worker-generation",
          new Error("the Nginx master did not finish earlier reloads before the deadline"),
          { service, mode: request.mode, targetSlot, activeSlot }
        )
      }
      reloadAttempted = true
      const reload = await step("reload", () => this.reloadNginx("nginx reload"))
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
      const proof = await step("worker-generation", () =>
        this.waitForReplacement(settled, this.options.timing.generationTimeoutMs, retiring)
      )
      await step("worker-generation", () => this.stage("after-generation"))
      if (!proof) {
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
        retiringWorkerPids: proof.suspectPids,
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
        old_worker_pids: proof.suspectPids,
        new_worker_pids: activeWorkerPidsOf(proof.generation),
      })

      await step("before-wait-workers", () => this.stage("before-wait-workers"))
      const gone = await step("retire", () =>
        this.waitForOldWorkersGone(proof.suspectPids, this.options.timing.retireTimeoutMs)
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
        this.safeClearCandidate({ service, mode: request.mode, stage: currentStage })
        if (error instanceof OrchestratorError && error.code === "deployment_failed") throw error
        throw failure(currentStage, error, {
          service,
          mode: request.mode,
          targetSlot,
          activeSlot,
        })
      }
      // Pre-commit failure: the old slot has never been signalled. Restore the exact previous bytes
      // and only stop the failed target, or allow a draining one to retire again, with proof of the
      // workers that may have loaded it.
      const outcome: RestoreOutcome =
        includeTouched && workersBefore
          ? await this.restorePrevious({
              previousInclude,
              before: workersBefore,
              reloadAttempted,
              retiring,
            })
          : { kind: "unexposed" }
      this.safeClearCandidate({ service, mode: request.mode, stage: currentStage })
      if (request.startNew) {
        if (createdTarget) await this.stopFailedTarget(createdTarget, request.mode, outcome)
      } else if (workersBefore) {
        await this.settleFailedRollback(
          request.existingInstance,
          outcome,
          unprovenBefore ? workersBefore.workerPids : undefined
        )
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
      await this.cleanupRetiredSlots(state)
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
      try {
        const recordedPids = record.retiringWorkerPids ?? []
        if (record.terminationSentAt) {
          // The workers were proven absent before the marker was written.
          gone = true
        } else if (record.retirementBlockedAt || recordedPids.length === 0) {
          // Nothing proves which workers may use this slot. The proof lists every living worker that
          // is not of the coherent include just loaded, so it replaces any older list.
          const states = await this.ensureStates()
          const proof = await this.proveLoadedInclude(retiringPidsOf(states))
          if (proof) {
            const proven: SlotRecord = {
              ...withoutGuard(record),
              retiringWorkerPids: proof.suspectPids,
              updatedAt: this.clock.now().toISOString(),
            }
            await this.options.store.saveSlot(proven)
            record = proven
            gone = await this.waitForOldWorkersGone(
              proof.suspectPids,
              this.options.timing.retireTimeoutMs
            )
          }
        } else {
          const current = await this.observeWorkers()
          gone = !current.workerPids.some((pid) => recordedPids.includes(pid))
        }
      } catch {
        gone = false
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
      if (!attempt.alert) this.logDeferred(service, slot, attempt.record)
      return {
        service,
        slot,
        retired: false,
        alert: attempt.alert,
        retireAttempts: attempt.record.retireAttempts,
      }
    })
  }

  // Repairs what a killed operation left behind, using the persisted state as the only authority:
  // rewrites the include from it when they differ, proves which workers may hold anything else and
  // stops containers that no state records. A draining slot is left ready for retire().
  //
  // Interrupted rollback exception: when the include already points the draining slot (the rollback
  // renamed it before dying) and the persisted active slot is dead, the draining slot is the only
  // healthy recorded process. If it is alive, unsignalled and ready, the interrupted rollback is
  // completed: that slot becomes active and the dead one retired. Any other dead active slot is
  // refused before rewriting or signalling anything.
  async recover(): Promise<EdgeRecoveryResult> {
    return this.withLock("recover", async () => {
      const states = {} as Record<EdgeService, ServiceState>
      for (const service of ["web", "api", "rum"] as const) {
        states[service] = await this.options.store.readService(service)
      }
      const include = existsSync(this.activeIncludePath)
        ? readFileSync(this.activeIncludePath, "utf8")
        : ""
      let includeNeedsWrite = false
      const checkedAlive = new Set<EdgeService>()
      for (const service of ["web", "api", "rum"] as const) {
        const state = states[service]
        const activeSlot = activeSlotOf(state)
        const activeRecord = state.slots[activeSlot]
        const otherSlot = otherSlotOf(activeSlot)
        let includeSlot: Slot | undefined
        try {
          includeSlot = include ? parseActiveSlotFromUpstreams(include, service) : undefined
        } catch {
          includeSlot = undefined
        }
        const recordedActiveAlive = async (): Promise<boolean> =>
          activeRecord.containerId !== null &&
          this.options.runtime
            .isAlive(this.instanceFromRecord(service, activeRecord))
            .catch(() => false)
        if (includeSlot === activeSlot) {
          continue
        }
        const candidateRecord = includeSlot === otherSlot ? state.slots[otherSlot] : undefined
        if (
          candidateRecord &&
          candidateRecord.state === "draining" &&
          candidateRecord.containerId &&
          candidateRecord.digest &&
          !candidateRecord.terminationSentAt &&
          !(await recordedActiveAlive())
        ) {
          const candidate = this.instanceFromRecord(service, candidateRecord)
          const candidateAlive = await this.options.runtime.isAlive(candidate).catch(() => false)
          let candidateReady = false
          if (candidateAlive) {
            candidateReady = await withTimeout(
              this.options.runtime.waitReady(candidate, this.options.timing.startupTimeoutMs),
              this.options.timing.startupTimeoutMs + READINESS_DIAGNOSTIC_ALLOWANCE_MS,
              "recovery readiness"
            ).catch(() => false)
          }
          if (candidateReady) {
            const now = this.clock.now().toISOString()
            const adoptedActive: SlotRecord = {
              service,
              slot: otherSlot,
              state: "active",
              digest: candidateRecord.digest,
              generation: candidateRecord.generation,
              containerId: candidateRecord.containerId,
              updatedAt: now,
              retireAttempts: 0,
            }
            const retiredPrevious: SlotRecord = {
              service,
              slot: activeSlot,
              state: "retired",
              digest: activeRecord.digest,
              generation: activeRecord.generation,
              containerId: activeRecord.containerId,
              updatedAt: now,
              retireAttempts: activeRecord.retireAttempts + 1,
              ...(activeRecord.terminationSentAt
                ? { terminationSentAt: activeRecord.terminationSentAt }
                : {}),
            }
            const adopted: ServiceState = {
              service,
              slots: {
                ...state.slots,
                [otherSlot]: adoptedActive,
                [activeSlot]: retiredPrevious,
              } as Record<Slot, SlotRecord>,
            }
            await this.options.store.saveService(adopted)
            states[service] = adopted
            checkedAlive.add(service)
            this.options.onLog?.({
              event: "deploy.nginx.recovered-rollback",
              service,
              active_slot: otherSlot,
              retired_slot: activeSlot,
              container_id: candidate.containerId,
            })
            continue
          }
        }
        if (!(await recordedActiveAlive())) {
          throw new OrchestratorError(
            RECOVERY_SLOT_NOT_ALIVE,
            `cannot route ${service} back to slot ${activeSlot}: start its recorded container first`,
            { service, slot: activeSlot, containerId: activeRecord.containerId }
          )
        }
        checkedAlive.add(service)
        const other = state.slots[otherSlot]
        if (other.state === "draining" && !other.terminationSentAt) {
          await this.options.store.saveSlot({
            ...other,
            retirementBlockedAt: other.retirementBlockedAt ?? this.clock.now().toISOString(),
          })
          states[service] = await this.options.store.readService(service)
        }
        includeNeedsWrite = true
      }
      for (const service of ["web", "api", "rum"] as const) {
        if (checkedAlive.has(service)) continue
        const state = states[service]
        const activeSlot = activeSlotOf(state)
        const activeRecord = state.slots[activeSlot]
        const alive =
          activeRecord.containerId !== null &&
          (await this.options.runtime
            .isAlive(this.instanceFromRecord(service, activeRecord))
            .catch(() => false))
        if (!alive) {
          throw new OrchestratorError(
            RECOVERY_SLOT_NOT_ALIVE,
            `cannot route ${service} back to slot ${activeSlot}: start its recorded container first`,
            { service, slot: activeSlot, containerId: activeRecord.containerId }
          )
        }
      }
      if (includeNeedsWrite) {
        writeAtomicBytes(
          this.activeIncludePath,
          Buffer.from(renderUpstreams(states), "utf8"),
          this.options.atomicWriteHook
        )
      }
      this.safeClearCandidate({ stage: "recover" })
      const test = await this.command("active nginx -t", (timeoutMs) =>
        this.options.controller.testActive(timeoutMs)
      )
      if (!test.ok) throw failure("active-test", new Error(test.output))
      const proof = await this.proveLoadedInclude(retiringPidsOf(states))
      if (!proof) {
        throw failure(
          "recover-generation",
          new Error(
            "could not prove that Nginx loaded the recovered include; nothing was signalled"
          )
        )
      }
      const orphans: EdgeSlotInstance[] = []
      for (const service of ["web", "api", "rum"] as const) {
        const { slots } = await this.options.store.readService(service)
        const other = slots[otherSlotOf(activeSlotOf(states[service]))]
        if (other.state === "retired") {
          orphans.push(...(await this.options.runtime.liveInSlot({ service, slot: other.slot })))
        } else if (!other.terminationSentAt) {
          await this.options.store.saveSlot({
            ...withoutGuard(other),
            retiringWorkerPids: proof.suspectPids,
            updatedAt: this.clock.now().toISOString(),
          })
        }
      }
      const workersGone =
        orphans.length === 0 ||
        (await this.waitForOldWorkersGone(proof.suspectPids, this.options.timing.retireTimeoutMs))
      const handled: (EdgeSlotInstance & { terminated: boolean })[] = []
      for (const orphan of orphans) {
        const terminated =
          workersGone &&
          (await this.options.runtime
            .terminate(orphan, this.terminationTimeout())
            .catch(() => false))
        if (terminated) {
          await this.options.runtime.removeContainer(orphan.containerId).catch((error) => {
            this.options.onLog?.({
              event: "deploy.nginx.container-remove-failed",
              service: orphan.service,
              slot: orphan.slot,
              container_id: orphan.containerId,
              error: error instanceof Error ? error.message : String(error),
            })
          })
        }
        handled.push({ ...orphan, terminated })
      }
      const result: EdgeRecoveryResult = {
        includeRestored: includeNeedsWrite,
        orphans: handled,
      }
      this.options.onLog?.({
        event: "deploy.nginx.recovered",
        include_restored: result.includeRestored,
        orphans: handled.map(({ containerId, terminated }) => ({ containerId, terminated })),
      })
      return result
    })
  }

  private reportLeftRunning(
    instance: EdgeSlotInstance,
    mode: "promotion" | "rollback",
    reason: LeftRunningReason,
    workerPids: readonly number[]
  ): void {
    this.options.onLog?.({
      event: "deploy.nginx.restore-unconfirmed",
      service: instance.service,
      mode,
      target_slot: instance.slot,
      container_id: instance.containerId,
      target_left_running: true,
      reason,
      worker_pids: workerPids,
    })
    this.options.onAlert?.({
      service: instance.service,
      slot: instance.slot,
      kind: "failed-target-left-running",
      containerId: instance.containerId,
      reason,
      observedAt: this.clock.now().toISOString(),
    })
  }

  private async stopFailedTarget(
    target: EdgeSlotInstance,
    mode: "promotion" | "rollback",
    outcome: RestoreOutcome
  ): Promise<void> {
    if (outcome.kind === "unproven") {
      this.reportLeftRunning(target, mode, "loaded_include_unproven", outcome.observedPids)
      return
    }
    if (
      outcome.kind === "proven" &&
      !(await this.waitForOldWorkersGone(outcome.suspectPids, this.options.timing.retireTimeoutMs))
    ) {
      this.reportLeftRunning(target, mode, "suspect_workers_alive", outcome.suspectPids)
      return
    }
    const terminated = await this.options.runtime
      .terminate(target, this.terminationTimeout())
      .catch(() => false)
    if (!terminated) this.reportLeftRunning(target, mode, "termination_failed", [])
  }

  // unprovenPids: the workers that existed before the rollback, when the slot already lacked a proof
  // by then. Any of them may be an unregistered user of the slot, so none is taken as innocent.
  private async settleFailedRollback(
    target: EdgeSlotInstance,
    outcome: RestoreOutcome,
    unprovenPids: readonly number[] | undefined
  ): Promise<void> {
    const suspectPids = [
      ...(outcome.kind === "proven" ? outcome.suspectPids : []),
      ...(outcome.kind === "unproven" ? outcome.observedPids : []),
      ...(unprovenPids ?? []),
    ]
    const cleared = outcome.kind === "proven" || (outcome.kind === "unexposed" && !unprovenPids)
    try {
      const record = (await this.options.store.readService(target.service)).slots[target.slot]
      await this.options.store.saveSlot({
        ...(cleared ? withoutGuard(record) : record),
        retiringWorkerPids: [...new Set([...(record.retiringWorkerPids ?? []), ...suspectPids])],
        updatedAt: this.clock.now().toISOString(),
      })
    } catch (error) {
      // The guard saved before the switch is still there, so retire() asks for a new proof.
      this.options.onLog?.({
        event: "deploy.nginx.retiring-workers-save-failed",
        service: target.service,
        slot: target.slot,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    if (outcome.kind === "unproven") {
      this.reportLeftRunning(target, "rollback", "loaded_include_unproven", outcome.observedPids)
    }
  }

  private logDeferred(service: EdgeService, slot: Slot, record: SlotRecord, alert = false): void {
    const pending = record.retirementBlockedAt ? "loaded_include_unproven" : "old_worker_pids_alive"
    this.options.onLog?.({
      event: "deploy.nginx.retire-deferred",
      service,
      slot,
      container_id: record.containerId,
      reason: record.terminationSentAt ? "termination_pending" : pending,
      attempt: record.retireAttempts,
      alert,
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
      this.logDeferred(service, slot, { ...record, retireAttempts: attempt }, true)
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

  private async removeRetiredContainer(
    service: EdgeService,
    slot: Slot,
    record: SlotRecord
  ): Promise<void> {
    if (!record.containerId) return
    const instance = this.instanceFromRecord(service, record)
    try {
      await this.options.runtime.removeContainer(instance.containerId)
      this.options.onLog?.({
        event: "deploy.nginx.container-removed",
        service,
        slot,
        container_id: instance.containerId,
      })
    } catch (error) {
      this.options.onLog?.({
        event: "deploy.nginx.container-remove-failed",
        service,
        slot,
        container_id: instance.containerId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async cleanupRetiredSlots(state: ServiceState): Promise<void> {
    const service = state.service as EdgeService
    for (const slot of ["a", "b"] as const) {
      const record = state.slots[slot]
      if (record.state === "retired") {
        await this.removeRetiredContainer(service, slot, record)
      }
    }
  }

  private async afterRetired(service: EdgeService, slot: Slot, record: SlotRecord): Promise<void> {
    try {
      await this.stage("after-retired")
    } catch (error) {
      throw failure("after-retired", error, { service, slot })
    }
    // Removal happens after the retired state is durable. A failure is logged and retried by a
    // later retire() or promote() cleanup; it never reverts the retired state.
    await this.removeRetiredContainer(service, slot, record)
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
          if (!attempt.alert) this.logDeferred(service, slot, attempt.record)
          return { retired: false, alert: attempt.alert }
        } catch (error) {
          throw failure("retire-state-save", error, { service, slot })
        }
      }
      try {
        const retired = await this.markRetired(service, slot, initialRecord)
        if (retired) await this.afterRetired(service, slot, initialRecord)
        return { retired, alert: false }
      } catch (error) {
        if (error instanceof OrchestratorError && error.code === "deployment_failed") throw error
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
    if (retired) await this.afterRetired(service, slot, marked)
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
