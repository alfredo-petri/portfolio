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
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { randomBytes } from "node:crypto"
import { join, relative } from "node:path"

import { clearCandidateDirectory } from "./candidate.mts"
import { ownedBy, ownsInstance, type Ownership } from "./owned.mts"
import {
  READINESS_DIAGNOSTIC_ALLOWANCE_MS,
  messageOf,
  observeHealth,
  realTime,
  withTimeout,
  type SlotHealth,
  type Time,
  type Unavailable,
  type UnavailableAlert,
} from "./health.mts"
import {
  activeContainerIdFor,
  activeSlotOf,
  assertPromotionAllowed,
  otherSlotOf,
  OrchestratorError,
  parseActiveSlotFromUpstreams,
  renderUpstreams,
  IMAGE_REFUSED,
  ORPHAN_SLOT_CONTAINER,
  RECOVERY_REQUIRED,
  RECOVERY_SLOT_NOT_READY,
  ROLLBACK_SLOT_SIGNALED,
  SLOT_OBSERVATION_FAILED,
  STATE_CORRUPT,
  STATE_MISSING,
  readIfExists,
  writeDurably,
  type ContainerCleanup,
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
  // The full ID, when Docker listed the container; containerId is then its name.
  readonly dockerId?: string
  // False for a container of Compose, which this orchestrator did not create.
  readonly managed?: boolean
}

export interface EdgeSlotRuntime {
  start(input: {
    service: EdgeService
    slot: Slot
    digest: string
    generation: number
  }): Promise<EdgeSlotInstance>
  // Works for any slot container, including one started by another process. Throws
  // SLOT_OBSERVATION_FAILED when the probe could not run, which says nothing about the slot.
  waitReady(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean>
  // Throws when the container cannot be observed: that is never reported as a stopped container.
  isAlive(instance: EdgeSlotInstance): Promise<boolean>
  // Every container of the slot that has not ended, whoever started it, `except` the ones that these
  // recorded IDs name. One that was created and not started yet counts.
  liveInSlot(input: {
    service: EdgeService
    slot: Slot
    except?: readonly string[]
  }): Promise<EdgeSlotInstance[]>
  // Signals SIGTERM once and waits until the process/container is gone, up to timeoutMs.
  terminate(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean>
  // Removes the stopped containers of the service except `keep`, plus the `recorded` ones. Never
  // removes a container that is not stopped.
  removeStopped(input: {
    service: EdgeService
    keep: readonly string[]
    recorded: readonly string[]
    // Slots whose durable intent still claims the unrecorded containers in them.
    intentSlots?: readonly Slot[]
  }): Promise<ContainerCleanup>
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
  // True when this operation raised an alert.
  readonly alert: boolean
  readonly generation: number
  // Not empty when, at the very end, the active slot was not ready for the service, for another one
  // that the reload may have moved, or for one that was ready when the operation started.
  readonly unavailable: readonly Unavailable<EdgeService>[]
}

export type LeftRunningReason =
  | "loaded_include_unproven"
  | "suspect_workers_alive"
  | "termination_failed"
  | "previous_slot_not_ready"
  | "recovery_required"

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
  // Nothing serves this service at the end of an operation, whatever the operation returned.
  | UnavailableAlert<EdgeService>

// Why recover() did not end a container that no state records. `not_recorded` is only given once the
// active slot is ready and no Nginx worker may use the container, or when it has already stopped: the
// operator can end it.
export type OrphanReason =
  | "active_slot_not_ready"
  | "old_worker_pids_alive"
  | "not_recorded"
  | "termination_failed"

export type EdgeRecoveryResult = {
  readonly includeRestored: boolean
  // Slots that became active because they were ready and the recorded one was not on the air.
  readonly adopted: readonly EdgeSlotInstance[]
  // Services that no ready slot serves. Never empty when some active slot is not ready.
  readonly unavailable: readonly Unavailable<EdgeService>[]
  // True when this operation raised an alert.
  readonly alert: boolean
  // Containers that no state file records. The ones that were not terminated are still there.
  readonly orphans: readonly RecoveredOrphan[]
}
type RecoveredOrphan = EdgeSlotInstance & {
  readonly terminated: boolean
  // Missing when the container appeared during this recover(): the next one tells.
  readonly reason?: OrphanReason
}

export type NginxEdgeOptions = {
  readonly store: StateStore
  readonly paths: NginxPaths
  readonly controller: NginxController
  readonly runtime: EdgeSlotRuntime
  // Called with a container that may get traffic without being started now, before anything changes:
  // the draining one that a rollback reactivates, or the one that a reload would send the traffic to
  // when nothing proves that it already has it. It throws to refuse it.
  readonly admit?: (instance: EdgeSlotInstance) => Promise<void>
  readonly timing: DeployTiming
  readonly pollIntervalMs?: number
  // For tests: what the deadlines of `timing` run on.
  readonly time?: Time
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

const writeBytesRaw = (path: string, bytes: Buffer): void => {
  const temporary = `${path}.${process.pid}.${randomBytes(5).toString("hex")}.tmp`
  try {
    writeDurably(temporary, bytes)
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
  const previous = readIfExists(path)
  const temporary = `${path}.${process.pid}.${randomBytes(5).toString("hex")}.tmp`
  let renamed = false
  try {
    writeDurably(temporary, bytes)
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
  if (readIfExists(path)?.equals(previous)) return
  writeAtomicBytes(path, previous)
}

// A controller that tells leaving workers apart is authoritative. Otherwise the workers already
// recorded as retiring are discounted.
const activeWorkerPidsOf = (
  generation: NginxWorkerGeneration,
  retiring?: ReadonlySet<number>
): readonly number[] =>
  generation.activeWorkerPids ?? generation.workerPids.filter((pid) => !retiring?.has(pid))

const EDGE_SERVICES = ["web", "api", "rum"] as const

type DeferralReason =
  | "termination_pending"
  | "loaded_include_unproven"
  | "old_worker_pids_alive"
  | "active_slot_not_ready"
  | "slot_unobservable"
  | "recovery_required"

type Deferral = {
  readonly reason?: DeferralReason
  // The service whose repair the retirement waits for.
  readonly blockingService?: string
}

type ObservedSlot = {
  readonly instance: EdgeSlotInstance | undefined
  readonly health: SlotHealth
  readonly cause: string
}

// Where the traffic of a service must go, decided before anything is changed.
type RoutePlan = {
  readonly service: EdgeService
  readonly includeSlot: Slot | undefined
  readonly destination: Slot
  readonly instance: EdgeSlotInstance | undefined
  readonly health: SlotHealth
  // Whether every worker is known to route as the include says, so that a reload changes nothing.
  readonly certain: boolean
  // A running container of the other slot that no state records and the plan does not use.
  readonly orphan: EdgeSlotInstance | undefined
}

const includeSlotOf = (include: string, service: EdgeService): Slot | undefined => {
  try {
    return parseActiveSlotFromUpstreams(include, service)
  } catch {
    return undefined
  }
}

type LoadedIncludeProof = {
  // The only workers that may have loaded an include older than the one on disk.
  readonly suspectPids: readonly number[]
  readonly generation: NginxWorkerGeneration
}

type RestoreOutcome =
  // No worker was created since before the include changed: nothing can have loaded the target.
  | { readonly kind: "unexposed" }
  | { readonly kind: "proven"; readonly suspectPids: readonly number[] }
  | {
      readonly kind: "unproven"
      readonly reason: LeftRunningReason
      readonly observedPids: readonly number[]
    }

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

type SwapRequest =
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

// Errors that already say what happened and keep their code for the operator.
const isReported = (error: unknown): error is OrchestratorError =>
  error instanceof OrchestratorError &&
  ["deployment_failed", ORPHAN_SLOT_CONTAINER, RECOVERY_REQUIRED].includes(error.code)

export class NginxEdgeOrchestrator {
  private readonly options: NginxEdgeOptions
  private readonly pollIntervalMs: number
  private readonly time: Time
  // False in recover() on behalf of init: no container outside the recorded state is touched.
  private trustUnrecorded = true

  constructor(options: NginxEdgeOptions) {
    this.options = options
    this.time = options.time ?? realTime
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
    const include = readIfExists(this.activeIncludePath)?.toString("utf8") ?? ""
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
    const include = readIfExists(this.activeIncludePath)?.toString("utf8") ?? ""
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

  private async withLock<T>(
    purpose: string,
    run: () => Promise<T>,
    onFailure?: () => Promise<void>
  ): Promise<T> {
    const release = await this.options.store.acquireLock(purpose)
    try {
      return await run()
    } catch (error) {
      // The original failure is what matters.
      await onFailure?.().catch(() => undefined)
      throw error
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

  private safeClearCandidate(context: Readonly<Record<string, unknown>> = {}): void {
    try {
      this.clearCandidate()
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
    this.clearCandidate()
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
    clearCandidateDirectory(this.options.paths.candidateDir)
  }

  private nextPoll(): Promise<void> {
    return new Promise((resolve) => this.time.after(this.pollIntervalMs, resolve))
  }

  // Every Nginx command respects the configured limit, in the adapter and here.
  private command<T>(label: string, run: (timeoutMs: number) => Promise<T>): Promise<T> {
    const { reloadTimeoutMs } = this.options.timing
    return withTimeout(run(reloadTimeoutMs), reloadTimeoutMs, label, this.time)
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
    const deadline = this.time.now() + this.settleTimeoutMs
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
      if (this.time.now() >= deadline) return undefined
      await this.nextPoll()
    }
  }

  // After a reload sent once `settled` was observed, proves that all active workers were replaced.
  private async waitForReplacement(
    settled: NginxWorkerGeneration,
    timeoutMs: number,
    retiring: ReadonlySet<number>
  ): Promise<LoadedIncludeProof | undefined> {
    const expectedWorkers = Math.max(1, activeWorkerPidsOf(settled, retiring).length)
    const deadline = this.time.now() + timeoutMs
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
      if (this.time.now() >= deadline) return undefined
      await this.nextPoll()
    }
  }

  // Proves that the include already on disk is the one loaded. Must be called after writing it.
  // `confirm` checks again, right before the reload, what the caller decided from; it may throw.
  private async proveLoadedInclude(
    retiring: ReadonlySet<number>,
    confirm: () => Promise<void>
  ): Promise<LoadedIncludeProof | undefined> {
    const settled = await this.settledWorkers()
    if (!settled) return undefined
    await confirm()
    const reload = await this.reloadNginx("nginx reload")
    if (!reload.ok) return undefined
    return this.waitForReplacement(settled, this.settleTimeoutMs, retiring)
  }

  // Puts the previous include back and finds out which workers may have loaded the failed target.
  private async restorePrevious(input: {
    readonly previousInclude: Buffer
    readonly before: NginxWorkerGeneration
    readonly reloadAttempted: boolean
    // The previous slot is not ready and the target is, or cannot be told not to be: nothing may be
    // reloaded, and an include that Nginx may have loaded stays on disk for recover() to decide.
    readonly previousIsWorse: boolean
    readonly retiring: ReadonlySet<number>
    // Refuses when loading the include would take another service off the air.
    readonly assertNeighboursSafe: () => Promise<void>
  }): Promise<RestoreOutcome> {
    const { before, retiring } = input
    const suspects = (pids: readonly number[]) =>
      pids.filter((pid) => !before.workerPids.includes(pid))
    const unproven = async (reason: LeftRunningReason): Promise<RestoreOutcome> => {
      const observed = await this.observeWorkers().catch(() => undefined)
      return { kind: "unproven", reason, observedPids: suspects(observed?.workerPids ?? []) }
    }
    if (input.previousIsWorse && input.reloadAttempted) return unproven("previous_slot_not_ready")
    try {
      restoreBytes(this.activeIncludePath, input.previousInclude)
      if (!input.reloadAttempted) {
        const settled = await this.settledWorkers()
        if (settled?.masterPid === before.masterPid && suspects(settled.workerPids).length === 0) {
          return { kind: "unexposed" }
        }
        if (input.previousIsWorse) return await unproven("previous_slot_not_ready")
        // The failed reload would already have moved the neighbours to where this one does. Without
        // it, this is the first that may, and the service itself can wait for recover().
        try {
          await input.assertNeighboursSafe()
        } catch {
          return await unproven("recovery_required")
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
    return unproven("loaded_include_unproven")
  }

  private async waitForOldWorkersGone(
    previousWorkerPids: readonly number[],
    timeoutMs: number
  ): Promise<boolean> {
    const deadline = this.time.now() + timeoutMs
    for (;;) {
      try {
        const current = await this.observeWorkers()
        if (!current.workerPids.some((pid) => previousWorkerPids.includes(pid))) return true
      } catch {
        // Without an observation the PIDs are not proven absent.
      }
      if (this.time.now() >= deadline) return false
      await this.nextPoll()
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

  private async observeSlot(instance: EdgeSlotInstance | undefined): Promise<ObservedSlot> {
    if (!instance?.containerId) {
      return { instance: undefined, health: "stopped", cause: "no container" }
    }
    const { runtime, timing } = this.options
    return {
      instance,
      ...(await observeHealth(runtime, instance, timing.startupTimeoutMs, this.time)),
    }
  }

  // The last word of every operation: whatever was checked on the way may have changed since, and
  // the last probe before a reload or a signal always leaves a window. `touched` are the services
  // whose traffic the operation may have moved, and `standing` the neighbours that served when it
  // started: one that was already down is not news of this operation. After a failure that left a
  // target running, another alert already names it, and which slot of `service` is on the air is
  // unknown.
  private async closing<T extends { readonly alert: boolean }>(
    service: EdgeService,
    touched: ReadonlySet<EdgeService>,
    standing: readonly EdgeService[],
    run: () => Promise<T>
  ): Promise<T & { readonly unavailable: readonly Unavailable<EdgeService>[] }> {
    let result: T
    try {
      result = await run()
    } catch (error) {
      try {
        const neighbours = new Set([...touched, ...standing].filter((entry) => entry !== service))
        this.alertUnavailable(await this.unavailableNow([...neighbours]))
        const include = readFileSync(this.activeIncludePath, "utf8")
        const state = await this.options.store.readService(service)
        if ((await this.loadedRoute(service, state, include)).certain) {
          this.alertUnavailable(await this.unavailableNow([service]))
        }
      } catch {
        // The original failure is what matters.
      }
      throw error
    }
    const unavailable = await this.unavailableNow([...new Set([...touched, ...standing])])
    this.alertUnavailable(unavailable)
    return { ...result, alert: result.alert || unavailable.length > 0, unavailable }
  }

  private async readyNeighbours(service: EdgeService): Promise<readonly EdgeService[]> {
    const ready = await Promise.all(
      EDGE_SERVICES.filter((entry) => entry !== service).map(async (entry) => {
        const down = await this.unavailableNow([entry]).catch(() => undefined)
        return down?.length === 0 ? [entry] : []
      })
    )
    return ready.flat()
  }

  private async unavailableNow(
    services: readonly EdgeService[]
  ): Promise<readonly Unavailable<EdgeService>[]> {
    const found = await Promise.all(
      services.map(async (service) => {
        const state = await this.options.store.readService(service)
        const instance = this.instanceFromRecord(service, state.slots[activeSlotOf(state)])
        const { slot, containerId } = instance
        const { health } = await this.observeSlot(instance)
        return health === "ready" ? [] : [{ service, slot, containerId, reason: health }]
      })
    )
    return found.flat()
  }

  private alertUnavailable(entries: readonly Unavailable<EdgeService>[]): void {
    for (const entry of entries) {
      const observedAt = this.clock.now().toISOString()
      this.options.onLog?.({ event: "deploy.nginx.service-unavailable", ...entry })
      this.options.onAlert?.({ ...entry, kind: "service-unavailable", observedAt })
    }
  }

  // The containers of a slot that nothing accounts for: neither the record, unless it is retired, nor
  // `target`. When there is any, the ones that do not run are removed before the answer. The lock is
  // held, so the operation that created them is dead, and what Docker removed cannot be started by a
  // client that outlived it. Whatever appears later was only created, and nothing will start it.
  private async unrecorded(
    service: EdgeService,
    record: SlotRecord,
    target?: EdgeSlotInstance
  ): Promise<EdgeSlotInstance[]> {
    const { slot, state, containerId } = record
    const except = [
      ...(state !== "retired" && containerId ? [containerId] : []),
      ...(target ? [target.containerId] : []),
    ]
    const find = () => this.options.runtime.liveInSlot({ service, slot, except })
    try {
      if ((await find()).length === 0) return []
      if (this.trustUnrecorded) await this.removeStopped(service)
      return await find()
    } catch (error) {
      throw this.observationFailure(this.instanceFromRecord(service, record), error)
    }
  }

  // The state is only true while each slot has the container that it records and no other. Two on one
  // socket answer for each other, so not even a probe tells which one serves.
  private async refuseUnrecorded(
    service: EdgeService,
    records: readonly SlotRecord[],
    target?: EdgeSlotInstance
  ): Promise<void> {
    for (const record of records) {
      const containerIds = (await this.unrecorded(service, record, target)).map(
        (entry) => entry.containerId
      )
      if (containerIds.length === 0) continue
      const { slot } = record
      throw new OrchestratorError(
        ORPHAN_SLOT_CONTAINER,
        `${service} slot ${slot} has container(s) that the state does not record: ${containerIds.join(", ")}`,
        { service, slot, containerIds }
      )
    }
  }

  private async unrecordedInstance(
    service: EdgeService,
    record: SlotRecord
  ): Promise<EdgeSlotInstance | undefined> {
    if (record.state !== "retired") return undefined
    const live = await this.unrecorded(service, record)
    if (live.length > 1) {
      throw new OrchestratorError(
        ORPHAN_SLOT_CONTAINER,
        `more than one container runs in ${service} slot ${record.slot}; stop the wrong one first`,
        { service, slot: record.slot, containerIds: live.map((entry) => entry.containerId) }
      )
    }
    return live[0]
  }

  // Every operation that may leave Nginx on something else than the include leaves one of these
  // traces: an include that contradicts the state, an unrecorded container or a guarded record.
  private async loadedRoute(
    service: EdgeService,
    state: ServiceState,
    include: string
  ): Promise<Pick<RoutePlan, "includeSlot" | "orphan" | "certain">> {
    const recorded = activeSlotOf(state)
    const other = state.slots[otherSlotOf(recorded)]
    const includeSlot = includeSlotOf(include, service)
    const orphan = await this.unrecordedInstance(service, other)
    const certain = includeSlot === recorded && !orphan && !other.retirementBlockedAt
    return { includeSlot, orphan, certain }
  }

  // The only rule that chooses a slot, from what is ready now:
  // 1. the slot that the include names, when it is ready. The include is the last decision that an
  //    operation wrote, so an interrupted promotion or rollback is completed, and one that was
  //    undone stays undone;
  // 2. otherwise the other slot, when it is ready: nothing better is on the air;
  // 3. otherwise nothing serves. The recorded slot stays, unless a running container that is not
  //    ready may still be on the air: the operator decides about it.
  // The rule never passes over a chosen container that admit() refuses: the operator decides about it.
  // It only reads. Being unable to observe a slot is a refusal, except when the reload is known not
  // to change this service, whose trouble must not stop the repair of another.
  private async planRoute(
    service: EdgeService,
    state: ServiceState,
    include: string
  ): Promise<RoutePlan> {
    const recorded = state.slots[activeSlotOf(state)]
    const other = state.slots[otherSlotOf(recorded.slot)]
    await this.refuseUnrecorded(
      service,
      [recorded, other].filter((record) => record.state !== "retired")
    )
    const { includeSlot, orphan, certain } = await this.loadedRoute(service, state, include)
    const occupant = (slot: Slot): EdgeSlotInstance | undefined => {
      if (slot === other.slot && other.state === "retired") return orphan
      const record = state.slots[slot]
      return record.containerId ? this.instanceFromRecord(service, record) : undefined
    }
    const planned = async (slot: Slot, { instance, health }: ObservedSlot): Promise<RoutePlan> => {
      // Only a proven route shows that the recorded slot has the traffic now. Without the proof, or in
      // the other slot, the reload would give it back, so the image has to be admitted first. A
      // container that stopped gets nothing, and refusing it would leave the operator no way out.
      const inService = certain && slot === recorded.slot
      if (instance && health !== "stopped" && !inService) await this.admit(instance)
      return {
        service,
        includeSlot,
        destination: slot,
        instance,
        health,
        certain,
        orphan: slot === other.slot ? undefined : orphan,
      }
    }

    const first = includeSlot ?? recorded.slot
    const observed = {} as Record<Slot, ObservedSlot>
    let objection: { readonly reason: string; readonly explanation: string } | undefined
    for (const slot of [first, otherSlotOf(first)]) {
      const candidate = await this.observeSlot(occupant(slot))
      observed[slot] = candidate
      if (candidate.health === "unobservable") {
        if (certain) break
        throw this.observationFailure(
          candidate.instance ?? this.instanceFromRecord(service, state.slots[slot]),
          candidate.cause
        )
      }
      if (slot === other.slot && candidate.health !== "stopped") {
        objection = this.adoptionObjection(other, candidate)
        if (objection) continue
      }
      if (candidate.health === "ready") return planned(slot, candidate)
    }
    if (objection && !certain) {
      const { instance } = observed[other.slot]
      throw new OrchestratorError(
        RECOVERY_SLOT_NOT_READY,
        `no slot of ${service} is ready, and slot ${other.slot} (${instance?.containerId ?? ""}) may still receive its traffic but ${objection.explanation}`,
        { service, slot: other.slot, containerId: instance?.containerId, reason: objection.reason }
      )
    }
    return planned(recorded.slot, observed[recorded.slot])
  }

  private adoptionObjection(
    record: SlotRecord,
    { instance, health, cause }: ObservedSlot
  ): { readonly reason: string; readonly explanation: string } | undefined {
    if (record.state === "draining" && record.terminationSentAt) {
      return { reason: "signalled", explanation: "it may already have received SIGTERM" }
    }
    if (!instance?.digest || !Number.isInteger(instance.generation)) {
      return { reason: "unidentified", explanation: "its digest or generation is unknown" }
    }
    if (health === "ready") return undefined
    return { reason: "probe_failed", explanation: `it is not ready: ${cause}` }
  }

  // Nginx loads the include for every service at once. Before a reload, each service must either be
  // known not to change or already have its traffic planned to where the include sends it. Returns
  // the services of the second kind, whose traffic the reload may move.
  private async assertReloadIsSafe(
    states: Record<EdgeService, ServiceState>,
    except?: EdgeService
  ): Promise<readonly EdgeService[]> {
    const include = readFileSync(this.activeIncludePath, "utf8")
    const moved: EdgeService[] = []
    for (const service of EDGE_SERVICES) {
      if (service === except) continue
      let cause = "its traffic must first go to the slot that is ready"
      try {
        if ((await this.loadedRoute(service, states[service], include)).certain) continue
        const plan = await this.planRoute(service, states[service], include)
        if (plan.destination === plan.includeSlot) {
          moved.push(service)
          continue
        }
      } catch (error) {
        cause = messageOf(error)
      }
      throw new OrchestratorError(
        RECOVERY_REQUIRED,
        `${service} needs recover() before Nginx can reload: ${cause}`,
        { service }
      )
    }
    return moved
  }

  private async admit(instance: EdgeSlotInstance): Promise<void> {
    try {
      await this.options.admit?.(instance)
    } catch (error) {
      const { service, slot, containerId } = instance
      throw new OrchestratorError(
        IMAGE_REFUSED,
        `${service} slot ${slot} (${containerId}) must not receive traffic: ${messageOf(error)}`,
        { service, slot, containerId }
      )
    }
  }

  private observationFailure(instance: EdgeSlotInstance, error: unknown): OrchestratorError {
    const { service, slot, containerId } = instance
    return new OrchestratorError(
      SLOT_OBSERVATION_FAILED,
      `could not observe ${service} slot ${slot} (${containerId}), so nothing was decided about it: ${messageOf(error)}`,
      { service, slot, containerId }
    )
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

  // The state after the traffic went to `active`: the other slot keeps its container, in draining,
  // until retire() proves that no worker uses it.
  private switchedState(
    state: ServiceState,
    active: EdgeSlotInstance,
    proof: Pick<SlotRecord, "retiringWorkerPids" | "retirementBlockedAt">
  ): ServiceState {
    const { service } = active
    const previous = state.slots[otherSlotOf(active.slot)]
    const now = this.clock.now()
    const firstDeadlineAt = new Date(now.getTime() + this.options.timing.retireTimeoutMs)
    const secondDeadlineAt = new Date(firstDeadlineAt.getTime() + this.options.timing.alertAfterMs)
    const activeRecord: SlotRecord = {
      service,
      slot: active.slot,
      state: "active",
      digest: active.digest,
      generation: active.generation,
      containerId: active.containerId,
      updatedAt: now.toISOString(),
      retireAttempts: 0,
    }
    const drainingRecord: SlotRecord = {
      service,
      slot: previous.slot,
      state: "draining",
      digest: previous.digest,
      generation: previous.generation,
      containerId: previous.containerId,
      updatedAt: now.toISOString(),
      drainingSince: now.toISOString(),
      firstDeadlineAt: firstDeadlineAt.toISOString(),
      secondDeadlineAt: secondDeadlineAt.toISOString(),
      alertedAt: null,
      retireAttempts: 0,
      ...proof,
    }
    return {
      service,
      slots: { [active.slot]: activeRecord, [previous.slot]: drainingRecord } as Record<
        Slot,
        SlotRecord
      >,
    }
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
        const observed = await this.observeSlot(instance)
        if (observed.health === "unobservable") {
          throw this.observationFailure(instance, observed.cause)
        }
        if (observed.health !== "ready") {
          throw new OrchestratorError(
            observed.health === "stopped" ? "rollback_slot_not_alive" : "rollback_slot_not_ready",
            `cannot reactivate ${service} slot ${target}: ${observed.cause}`,
            { service, slot: target, containerId: instance.containerId }
          )
        }
        await this.admit(instance)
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
    request: SwapRequest
  ): Promise<EdgeDeployResult> {
    const { slots } = states[service]
    await this.refuseUnrecorded(service, Object.values(slots))
    if (request.startNew && slots[request.targetSlot].retirementBlockedAt) {
      throw new OrchestratorError(
        RECOVERY_REQUIRED,
        `an earlier operation on ${service} slot ${request.targetSlot} did not end, so what Nginx loaded is unknown; run recover() first`,
        { service, slot: request.targetSlot }
      )
    }
    const touched = new Set([service, ...(await this.assertReloadIsSafe(states, service))])
    return this.closing(service, touched, await this.readyNeighbours(service), () =>
      this.switchTraffic(service, states, request, touched)
    )
  }

  private async switchTraffic(
    service: EdgeService,
    states: Record<EdgeService, ServiceState>,
    request: SwapRequest,
    touched: Set<EdgeService>
  ): Promise<Omit<EdgeDeployResult, "unavailable">> {
    const state = states[service]
    const activeSlot = activeSlotOf(state)
    const previousActiveRecord = state.slots[activeSlot]
    const targetSlot = request.targetSlot
    const previousInclude = readFileSync(this.activeIncludePath)

    let createdTarget: EdgeSlotInstance | undefined
    let targetInstance = request.startNew ? undefined : request.existingInstance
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
        if (isReported(error)) throw error
        throw failure(stage, error, { service, mode: request.mode, targetSlot, activeSlot })
      }
    }

    try {
      if (request.startNew) {
        // The new record replaces the retired one, so what it still names is removed first.
        await this.removeStopped(service)
        // From here on this process may die at any point, and the slot itself says so.
        await step("intent-save", () => this.saveIntent(service, targetSlot))
        await step("before-start", () => this.stage("before-start"))
        const started = await step("startup", () =>
          this.options.runtime.start({
            service,
            slot: targetSlot,
            digest: request.digest,
            generation: request.generation,
          })
        )
        createdTarget = started
        targetInstance = started
        let ready: boolean
        try {
          ready = await step("readiness", () =>
            withTimeout(
              this.options.runtime.waitReady(started, this.options.timing.startupTimeoutMs),
              this.options.timing.startupTimeoutMs + READINESS_DIAGNOSTIC_ALLOWANCE_MS,
              "slot readiness",
              this.time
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
        await step("rollback-guard-save", () => this.saveIntent(service, targetSlot))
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
      // Whatever was checked before the target started may have changed since. The target comes
      // last, closest to the reload.
      await step("readiness", async () => {
        await this.refuseUnrecorded(service, Object.values(state.slots), createdTarget)
        for (const moved of await this.assertReloadIsSafe(states, service)) touched.add(moved)
        const { health, cause } = await this.observeSlot(targetInstance)
        if (health !== "ready") {
          throw new Error(`${service} slot ${targetSlot} is no longer ready: ${cause}`)
        }
      })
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
      const switched = this.switchedState(
        state,
        {
          service,
          slot: targetSlot,
          digest: request.digest,
          generation: request.generation,
          containerId: (targetInstance as EdgeSlotInstance).containerId,
        },
        { retiringWorkerPids: proof.suspectPids }
      )
      const drainingRecord = switched.slots[activeSlot]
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
      const exposed = includeTouched && workersBefore !== undefined
      // Going back must not take the only slot that may serve off the air.
      const previousIsWorse =
        exposed &&
        (await this.observeSlot(this.instanceFromRecord(service, previousActiveRecord))).health !==
          "ready" &&
        ["ready", "unobservable"].includes((await this.observeSlot(targetInstance)).health)
      const outcome: RestoreOutcome =
        exposed && workersBefore
          ? await this.restorePrevious({
              previousInclude,
              before: workersBefore,
              reloadAttempted,
              previousIsWorse,
              retiring,
              assertNeighboursSafe: async () => {
                for (const moved of await this.assertReloadIsSafe(states, service)) {
                  touched.add(moved)
                }
              },
            })
          : { kind: "unexposed" }
      this.safeClearCandidate({ service, mode: request.mode, stage: currentStage })
      if (request.startNew) {
        const previous = this.instanceFromRecord(service, previousActiveRecord)
        const settled =
          !createdTarget ||
          (await this.stopFailedTarget(createdTarget, previous, request.mode, outcome))
        if (settled) await this.clearIntent(service, targetSlot)
      } else if (workersBefore) {
        await this.settleFailedRollback(
          request.existingInstance,
          outcome,
          unprovenBefore ? workersBefore.workerPids : undefined
        )
      }
      if (isReported(error)) throw error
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
    readonly unavailable: readonly Unavailable<EdgeService>[]
  }> {
    return this.withLock("retire", async () => {
      const state = await this.ensureServiceCoherent(service)
      await this.refuseUnrecorded(service, Object.values(state.slots))
      const touched = new Set([service])
      // Without a draining slot nothing happens that could cost a neighbour the air.
      const idle = Object.values(state.slots).every((record) => record.state !== "draining")
      return this.closing(service, touched, idle ? [] : await this.readyNeighbours(service), () =>
        this.retireDraining(service, state, touched)
      )
    })
  }

  private async retireDraining(
    service: EdgeService,
    state: ServiceState,
    touched: Set<EdgeService>
  ): Promise<{
    readonly service: EdgeService
    readonly slot: Slot | null
    readonly retired: boolean
    readonly alert: boolean
    readonly retireAttempts: number
  }> {
    await this.removeStopped(service)
    const draining = (["a", "b"] as const).filter((slot) => state.slots[slot].state === "draining")
    if (draining.length === 0) {
      return { service, slot: null, retired: true, alert: false, retireAttempts: 0 }
    }
    const slot = draining[0]
    if (!slot) throw new OrchestratorError("invalid_slot_state", "draining slot is missing")
    let record = state.slots[slot]
    let gone = false
    let deferral: Deferral = {}
    try {
      const recordedPids = record.retiringWorkerPids ?? []
      if (record.terminationSentAt) {
        // The workers were proven absent before the marker was written.
        gone = true
      } else if (record.retirementBlockedAt || recordedPids.length === 0) {
        // Nothing proves which workers may use this slot. The proof lists every living worker that
        // is not of the coherent include just loaded, so it replaces any older list.
        const states = await this.ensureStates()
        const proof = await this.proveLoadedInclude(retiringPidsOf(states), async () => {
          for (const moved of await this.assertReloadIsSafe(states)) touched.add(moved)
        })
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
    } catch (error) {
      gone = false
      if (
        error instanceof OrchestratorError &&
        (error.code === RECOVERY_REQUIRED || error.code === STATE_CORRUPT)
      ) {
        deferral = {
          reason: "recovery_required",
          blockingService: String(error.details["service"]),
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
    const attempt = this.recordRetireAttempt(service, slot, record, deferral)
    await this.options.store.saveSlot(attempt.record)
    if (!attempt.alert) this.logDeferred(service, slot, attempt.record, deferral)
    return {
      service,
      slot,
      retired: false,
      alert: attempt.alert,
      retireAttempts: attempt.record.retireAttempts,
    }
  }

  // Repairs what a killed or failed operation left behind. All services are observed and planned
  // before anything changes, so a refusal leaves everything as it was, and no service ends worse
  // than it started: see planRoute(). Then the state and the include follow the plan, the reload is
  // proven, and what no plan uses is stopped, but only while the chosen slot is still ready.
  // Without `touchUnrecorded` it refuses instead of adopting or stopping a container that no state
  // records.
  async recover({ touchUnrecorded = true } = {}): Promise<EdgeRecoveryResult> {
    this.trustUnrecorded = touchUnrecorded
    // The slots that Nginx may be using, for the alert of a recovery that fails.
    let inUse: { readonly states: Record<EdgeService, ServiceState>; include: string } | undefined
    const alertOutage = async () => {
      if (inUse) this.alertUnavailable(await this.outageOf(inUse.states, inUse.include))
    }
    const repair = async (): Promise<EdgeRecoveryResult> => {
      const include = readIfExists(this.activeIncludePath)?.toString("utf8") ?? ""
      const states = {} as Record<EdgeService, ServiceState>
      for (const service of EDGE_SERVICES) {
        states[service] = await this.options.store.readService(service)
      }
      inUse = { states: { ...states }, include }
      const planned = await Promise.allSettled(
        EDGE_SERVICES.map((service) => this.planRoute(service, states[service], include))
      )
      const plans = planned.map((result) => {
        if (result.status === "rejected") throw result.reason
        return result.value
      })

      if (!touchUnrecorded) {
        for (const { service, destination, instance, orphan } of plans) {
          const { state, slot } = states[service].slots[otherSlotOf(activeSlotOf(states[service]))]
          const used = destination === slot && state === "retired" ? instance : orphan
          if (used) {
            throw new OrchestratorError(
              ORPHAN_SLOT_CONTAINER,
              `${service} slot ${slot} has a container that the state does not record: ${used.containerId}`,
              { service, slot, containerIds: [used.containerId] }
            )
          }
        }
      }

      const adopted: EdgeSlotInstance[] = []
      for (const { service, destination, instance, certain } of plans) {
        const state = states[service]
        const retirementBlockedAt = this.clock.now().toISOString()
        if (destination !== activeSlotOf(state) && instance) {
          states[service] = await this.options.store.saveService(
            this.switchedState(state, instance, { retirementBlockedAt })
          )
          adopted.push(instance)
          continue
        }
        const other = state.slots[otherSlotOf(destination)]
        if (!certain && other.state === "draining" && !other.terminationSentAt) {
          await this.options.store.saveSlot({ retirementBlockedAt, ...other })
        }
      }
      const includeRestored = plans.some((plan) => plan.includeSlot !== plan.destination)
      if (includeRestored) {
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
      const proof = await this.proveLoadedInclude(retiringPidsOf(states), async () => {
        for (const { service, certain, health, instance } of plans) {
          if (certain || health !== "ready") continue
          const { health: current, cause } = await this.observeSlot(instance)
          if (current === "ready") continue
          throw new OrchestratorError(
            RECOVERY_REQUIRED,
            `the slot chosen for ${service} stopped being ready before the reload; run recover() again: ${cause}`,
            { service }
          )
        }
      })
      if (!proof) {
        throw failure(
          "recover-generation",
          new Error(
            "could not prove that Nginx loaded the recovered include; nothing was signalled"
          )
        )
      }
      inUse = { states, include: renderUpstreams(states) }
      for (const service of EDGE_SERVICES) {
        const { slots } = await this.options.store.readService(service)
        for (const record of Object.values(slots)) {
          if (record.state !== "draining" || record.terminationSentAt) continue
          await this.options.store.saveSlot({
            ...withoutGuard(record),
            retiringWorkerPids: proof.suspectPids,
            updatedAt: this.clock.now().toISOString(),
          })
        }
      }

      const orphans: RecoveredOrphan[] = []
      const stoppedLeft: {
        readonly service: EdgeService
        readonly entry: {
          readonly containerId: string
          readonly name: string
          readonly slot?: string
        }
      }[] = []
      for (const { service, orphan, health, instance } of plans) {
        if (orphan) {
          const reason = await this.endOrphan(orphan, health, instance, proof.suspectPids)
          orphans.push({ ...orphan, terminated: !reason, ...(reason ? { reason } : {}) })
        }
        // A previous slot that already stopped has nothing left to drain.
        const { slots } = await this.options.store.readService(service)
        for (const record of Object.values(slots)) {
          if (record.state !== "draining") continue
          const alive = await this.options.runtime
            .isAlive(this.instanceFromRecord(service, record))
            .catch(() => true)
          if (!alive) await this.markRetired(service, record.slot, record)
        }
        for (const entry of (await this.removeStopped(service)).leftBehind ?? []) {
          stoppedLeft.push({ service, entry })
        }
      }
      for (const service of EDGE_SERVICES) {
        const { slots } = await this.options.store.readService(service)
        for (const record of Object.values(slots)) {
          const found = await this.unrecorded(service, record)
          if (found.length === 0 && record.state === "retired" && record.retirementBlockedAt) {
            await this.options.store.saveSlot(withoutGuard(record))
          }
          for (const left of found) {
            const known = orphans.findIndex(({ containerId }) => containerId === left.containerId)
            const reason = orphans[known]?.reason
            orphans.splice(known < 0 ? orphans.length : known, 1, {
              ...left,
              terminated: false,
              ...(reason ? { reason } : {}),
            })
          }
        }
      }
      for (const { service, entry } of stoppedLeft) {
        if (orphans.some(({ containerId }) => containerId === entry.containerId)) continue
        const slot = (entry.slot as Slot | undefined) ?? activeSlotOf(states[service])
        orphans.push({
          service,
          slot,
          digest: "",
          generation: 0,
          containerId: entry.name,
          terminated: false,
          reason: "not_recorded",
        })
      }
      const left = orphans.filter(({ terminated }) => !terminated)
      const chosen = plans.filter(({ health }) => health === "ready").map(({ service }) => service)
      const unavailable = [
        ...plans.flatMap(({ service, destination, instance, health }) =>
          health === "ready"
            ? []
            : [
                {
                  service,
                  slot: destination,
                  containerId: instance?.containerId ?? null,
                  reason: health,
                },
              ]
        ),
        ...(await this.unavailableNow(chosen)),
      ]
      this.options.onLog?.({
        event:
          unavailable.length + left.length > 0
            ? "deploy.nginx.recovery-incomplete"
            : "deploy.nginx.recovered",
        include_restored: includeRestored,
        adopted: adopted.map(({ containerId }) => containerId),
        orphans: orphans.map(({ containerId, terminated, reason }) => ({
          containerId,
          terminated,
          ...(reason ? { reason } : {}),
        })),
        unavailable,
      })
      this.alertUnavailable(unavailable)
      for (const { service, slot, containerId } of left) {
        const observedAt = this.clock.now().toISOString()
        const reason = "recovery_required"
        const kind = "failed-target-left-running"
        this.options.onAlert?.({ service, slot, kind, containerId, reason, observedAt })
      }
      const alert = unavailable.length + left.length > 0
      return { includeRestored, adopted, orphans, unavailable, alert }
    }
    try {
      return await this.withLock("recover", repair, alertOutage)
    } finally {
      this.trustUnrecorded = true
    }
  }

  // Undefined when the container ended.
  private async endOrphan(
    orphan: EdgeSlotInstance,
    health: SlotHealth,
    chosen: EdgeSlotInstance | undefined,
    suspectPids: readonly number[]
  ): Promise<OrphanReason | undefined> {
    const { retireTimeoutMs } = this.options.timing
    if (health !== "ready") return "active_slot_not_ready"
    if (!(await this.waitForOldWorkersGone(suspectPids, retireTimeoutMs))) {
      return "old_worker_pids_alive"
    }
    // The wait may be long, and the orphan may be all that is left.
    if ((await this.observeSlot(chosen)).health !== "ready") return "active_slot_not_ready"
    const end = await this.endOwned(orphan, this.terminationTimeout()).catch(
      () => "termination_failed" as const
    )
    return end === "ended" ? undefined : end
  }

  // Services that may be down when their traffic is in the recorded slot or in the one that the
  // include names. When these differ, which one Nginx loaded is unknown and both must be ready.
  private async outageOf(
    states: Record<EdgeService, ServiceState>,
    include: string
  ): Promise<readonly Unavailable<EdgeService>[]> {
    const found = await Promise.all(
      EDGE_SERVICES.map(async (service) => {
        const recorded = activeSlotOf(states[service])
        for (const slot of new Set([recorded, includeSlotOf(include, service) ?? recorded])) {
          const record = states[service].slots[slot]
          const occupants =
            record.state === "retired"
              ? await this.options.runtime.liveInSlot({ service, slot }).catch(() => undefined)
              : [this.instanceFromRecord(service, record)]
          const { health } = occupants
            ? await this.observeSlot(occupants[0])
            : { health: "unobservable" as const }
          if (health === "ready") continue
          const containerId = occupants?.[0]?.containerId ?? null
          return [{ service, slot, containerId, reason: health }]
        }
        return []
      })
    )
    return found.flat()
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

  private async saveIntent(service: EdgeService, slot: Slot): Promise<void> {
    const record = (await this.options.store.readService(service)).slots[slot]
    const retirementBlockedAt = record.retirementBlockedAt ?? this.clock.now().toISOString()
    await this.options.store.saveSlot({ ...record, retirementBlockedAt })
  }

  // After a failed start or switch that was undone with proof. Anything still in the slot, or not
  // being able to look, leaves the intent there for recover().
  private async clearIntent(service: EdgeService, slot: Slot): Promise<void> {
    try {
      // While the intent is still there it proves the stopped leftovers of this slot, and only
      // those, are ours to remove.
      await this.removeStopped(service)
      const record = (await this.options.store.readService(service)).slots[slot]
      const containerIds = (await this.unrecorded(service, record)).map(
        ({ containerId }) => containerId
      )
      if (containerIds.length > 0) throw new Error(`still there: ${containerIds.join(", ")}`)
      await this.options.store.saveSlot(withoutGuard(record))
    } catch (error) {
      const event = "deploy.nginx.intent-kept"
      this.options.onLog?.({ event, service, slot, error: messageOf(error) })
    }
  }

  // `previous` is the slot that keeps the traffic. If it stopped being ready meanwhile and the target
  // is, the target is the only way back: recover() adopts it. False when the target was left running.
  private async stopFailedTarget(
    target: EdgeSlotInstance,
    previous: EdgeSlotInstance,
    mode: "promotion" | "rollback",
    outcome: RestoreOutcome
  ): Promise<boolean> {
    if (outcome.kind === "unproven") {
      this.reportLeftRunning(target, mode, outcome.reason, outcome.observedPids)
      return false
    }
    if (
      outcome.kind === "proven" &&
      !(await this.waitForOldWorkersGone(outcome.suspectPids, this.options.timing.retireTimeoutMs))
    ) {
      this.reportLeftRunning(target, mode, "suspect_workers_alive", outcome.suspectPids)
      return false
    }
    if (
      (await this.observeSlot(previous)).health !== "ready" &&
      (await this.observeSlot(target)).health === "ready"
    ) {
      this.reportLeftRunning(target, mode, "previous_slot_not_ready", [])
      return false
    }
    const terminated = await this.terminateOwned(target, this.terminationTimeout()).catch(
      () => false
    )
    if (!terminated) {
      this.reportLeftRunning(target, mode, "termination_failed", [])
      return false
    }
    await this.removeStopped(target.service, [target.containerId])
    return true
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
      this.reportLeftRunning(target, "rollback", outcome.reason, outcome.observedPids)
    }
  }

  private logDeferred(
    service: EdgeService,
    slot: Slot,
    record: SlotRecord,
    deferral: Deferral = {},
    alert = false
  ): void {
    const pending = record.retirementBlockedAt ? "loaded_include_unproven" : "old_worker_pids_alive"
    this.options.onLog?.({
      event: "deploy.nginx.retire-deferred",
      service,
      slot,
      container_id: record.containerId,
      reason: deferral.reason ?? (record.terminationSentAt ? "termination_pending" : pending),
      ...(deferral.blockingService ? { blocking_service: deferral.blockingService } : {}),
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
    record: SlotRecord,
    deferral: Deferral = {}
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
      this.logDeferred(service, slot, { ...record, retireAttempts: attempt }, deferral, true)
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

  // Every operation starts by removing what earlier ones could not, and ends by removing what it
  // stopped. A failure is logged and never changes the outcome: the next operation tries again while
  // the state still records the container or the intent of its slot is there.
  private async ownershipOf(service: EdgeService): Promise<Ownership> {
    return ownedBy(await this.options.store.readService(service))
  }

  // Every removal or signal of a container passes here first: only what the state records or a
  // durable intent claims is ours to touch.
  private async endOwned(
    instance: EdgeSlotInstance,
    timeoutMs: number
  ): Promise<"ended" | "not_recorded" | "termination_failed"> {
    const ownership = await this.ownershipOf(instance.service)
    if (!ownsInstance(ownership, instance)) return "not_recorded"
    return (await this.options.runtime.terminate(instance, timeoutMs))
      ? "ended"
      : "termination_failed"
  }

  private async terminateOwned(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean> {
    return (await this.endOwned(instance, timeoutMs)) === "ended"
  }

  private async removeStopped(
    service: EdgeService,
    alsoRecorded: readonly string[] = []
  ): Promise<ContainerCleanup> {
    let cleanup: ContainerCleanup
    try {
      const state = await this.options.store.readService(service)
      const records = Object.values(state.slots)
      const ownership = ownedBy(state, alsoRecorded)
      const ids = (retired: boolean) =>
        records
          .filter((record) => (record.state === "retired") === retired)
          .flatMap((record) => (record.containerId ? [record.containerId] : []))
      // On behalf of init nothing outside the state is removed, even when an intent would allow it.
      const recorded = this.trustUnrecorded
        ? [...new Set([...ids(true), ...alsoRecorded])]
        : ids(true)
      cleanup = await this.options.runtime.removeStopped({
        service,
        keep: ids(false),
        recorded,
        ...(this.trustUnrecorded && ownership.intentSlots.length > 0
          ? { intentSlots: ownership.intentSlots }
          : {}),
      })
    } catch (error) {
      cleanup = {
        removed: [],
        failures: [
          { containerId: null, error: error instanceof Error ? error.message : String(error) },
        ],
      }
    }
    // The environment of a container holds secrets, so it goes away; what it had to say stays here.
    for (const { containerId, diagnostic } of cleanup.removed) {
      this.options.onLog?.({
        event: "deploy.nginx.container-removed",
        service,
        container_id: containerId,
        diagnostic,
      })
    }
    for (const { containerId, error } of cleanup.failures) {
      this.options.onLog?.({
        event: "deploy.nginx.container-remove-failed",
        service,
        container_id: containerId,
        error,
      })
    }
    for (const entry of cleanup.leftBehind ?? []) {
      this.options.onLog?.({
        event: "deploy.nginx.container-unproven",
        service,
        container_id: entry.containerId,
        ...(entry.slot ? { slot: entry.slot } : {}),
      })
    }
    return cleanup
  }

  private async afterRetired(service: EdgeService, slot: Slot): Promise<void> {
    try {
      await this.stage("after-retired")
    } catch (error) {
      throw failure("after-retired", error, { service, slot })
    }
    await this.removeStopped(service)
  }

  // The draining slot may be the only one that still serves, or the way back: it is only signalled
  // while the active one is ready, or when it could not serve either.
  private async retirementHold(
    service: EdgeService,
    draining: EdgeSlotInstance
  ): Promise<DeferralReason | undefined> {
    const state = await this.options.store.readService(service)
    const active = await this.observeSlot(
      this.instanceFromRecord(service, state.slots[activeSlotOf(state)])
    )
    if (active.health === "ready") return undefined
    const previous = await this.observeSlot(draining)
    if (previous.health === "stopped") return undefined
    if (active.health === "unobservable" || previous.health === "unobservable") {
      return "slot_unobservable"
    }
    return previous.health === "ready" ? "active_slot_not_ready" : undefined
  }

  private async deferRetirement(
    service: EdgeService,
    slot: Slot,
    reason?: DeferralReason
  ): Promise<{ readonly retired: false; readonly alert: boolean }> {
    try {
      const current = (await this.options.store.readService(service)).slots[slot]
      const deferral = reason ? { reason } : {}
      const attempt = this.recordRetireAttempt(service, slot, current, deferral)
      await this.options.store.saveSlot(attempt.record)
      if (!attempt.alert) this.logDeferred(service, slot, attempt.record, deferral)
      return { retired: false, alert: attempt.alert }
    } catch (error) {
      throw failure("retire-state-save", error, { service, slot })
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
      if (alive) return this.deferRetirement(service, slot)
      try {
        const retired = await this.markRetired(service, slot, initialRecord)
        if (retired) await this.afterRetired(service, slot)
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
    const hold = await this.retirementHold(service, instance)
    if (hold) return this.deferRetirement(service, slot, hold)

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
      exited = await this.terminateOwned(instance, this.terminationTimeout())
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
    if (retired) await this.afterRetired(service, slot)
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
