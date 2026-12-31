// Persistent slot state machine for the deployment orchestrator (Spec 004, 3.1 and 8.4;
// T15/T32/T43). Every service keeps one state file with both slot records (web-state.json,
// worker-state.json, ...), written atomically with a temporary file in the same directory and
// rename so a service never appears with zero or two active slots. Timestamps use the injected
// clock (D-059 style) so deadlines and alerts are deterministic in tests.
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { randomBytes } from "node:crypto"
import { hostname } from "node:os"
import { join } from "node:path"

import { lendToChildren, runProcessSync } from "./process.mts"

export const SERVICES = ["web", "api", "rum", "worker"] as const
export type Service = (typeof SERVICES)[number]
export type EdgeService = Exclude<Service, "worker">

export const SLOTS = ["a", "b"] as const
export type Slot = (typeof SLOTS)[number]

export const SLOT_STATES = ["active", "draining", "retired"] as const
export type SlotStateName = (typeof SLOT_STATES)[number]

export type Clock = { now: () => Date }

export type SlotRecord = {
  readonly service: Service
  readonly slot: Slot
  readonly state: SlotStateName
  readonly digest: string | null
  readonly generation: number
  readonly containerId: string | null
  readonly updatedAt: string
  readonly drainingSince?: string
  readonly firstDeadlineAt?: string
  readonly secondDeadlineAt?: string
  readonly alertedAt?: string | null
  readonly retireAttempts: number
  // Nginx worker PIDs of the previous generation that must disappear before SIGTERM.
  readonly retiringWorkerPids?: readonly number[]
  // The durable intent of an operation on this slot, which is not the active one: from now on it may
  // get a container that nothing records and, on the edge, Nginx may load it. Set before a new
  // container is created in it, and before a rollback points the include at the draining one again.
  // Cleared only with the proof of which Nginx workers may have loaded it and, for a retired slot,
  // that no container is left in it. While present on the edge, retire() refuses SIGTERM and nothing
  // new is started here. The first state sets it on the empty slot, until recover() proves the
  // include for the first time.
  readonly retirementBlockedAt?: string
  // Set before SIGTERM is sent to this draining slot; rollback must never reactivate it.
  readonly terminationSentAt?: string
  // Worker rollback while an older process is still draining can keep that process attached to
  // the same slot record without reusing or signaling it again.
  readonly drainingProcesses?: readonly DrainingProcessRecord[]
}

export type DrainingProcessRecord = {
  readonly containerId: string
  readonly digest: string | null
  readonly generation: number
  readonly signaledAt: string
  readonly drainingSince: string
  readonly firstDeadlineAt?: string
  readonly secondDeadlineAt?: string
  readonly alertedAt?: string | null
  readonly retireAttempts: number
}

// Result of removing the stopped containers that no state needs. A failure changes nothing: the next
// operation finds them again by their labels, and removes the ones that it can still prove to be ours.
export type ContainerCleanup = {
  // The diagnostic is the redacted status and last output, taken before the removal.
  readonly removed: readonly { readonly containerId: string; readonly diagnostic: string }[]
  readonly failures: readonly { readonly containerId: string | null; readonly error: string }[]
  // Stopped containers that neither the state nor a durable intent claims, so they were left.
  readonly leftBehind?: readonly {
    readonly containerId: string
    readonly name: string
    readonly slot?: string
  }[]
}

export type ServiceState = {
  readonly service: Service
  readonly slots: Record<Slot, SlotRecord>
}

export const DRAINING_SLOT = "draining_slot"
export const PROMOTION_BLOCKED_BY_DRAINING = "promotion_blocked_by_draining"
export const INVALID_SLOT_STATE = "invalid_slot_state"
export const STATE_CORRUPT = "state_corrupt"
export const STATE_MISSING = "state_missing"
export const DEPLOYMENT_LOCKED = "deployment_locked"
export const DEPLOYMENT_LOCK_UNAVAILABLE = "deployment_lock_unavailable"
export const LATE_COMMAND_RUNNING = "late_command_running"
export const ROLLBACK_SLOT_SIGNALED = "rollback_slot_signaled"
export const ORPHAN_SLOT_CONTAINER = "orphan_slot_container"
export const RECOVERY_SLOT_NOT_READY = "recovery_slot_not_ready"
export const SLOT_OBSERVATION_FAILED = "slot_observation_failed"
export const RECOVERY_REQUIRED = "recovery_required"
export const IMAGE_REFUSED = "image_refused"

export class OrchestratorError extends Error {
  readonly code: string
  readonly details: Readonly<Record<string, unknown>>
  constructor(code: string, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message)
    this.name = "OrchestratorError"
    this.code = code
    this.details = details
  }
}

export const isService = (value: string): value is Service =>
  (SERVICES as readonly string[]).includes(value)
export const isSlot = (value: string): value is Slot => (SLOTS as readonly string[]).includes(value)
export const isSlotState = (value: string): value is SlotStateName =>
  (SLOT_STATES as readonly string[]).includes(value)

export type PromotionRequest = {
  readonly kind: "promotion" | "rollback"
  readonly targetSlot: Slot
}

export const assertPromotionAllowed = (state: ServiceState, request: PromotionRequest): void => {
  const active = SLOTS.filter((slot) => state.slots[slot].state === "active")
  if (active.length !== 1) {
    throw new OrchestratorError(
      INVALID_SLOT_STATE,
      `${state.service} must have exactly one active slot, found ${active.length}`,
      { service: state.service, active }
    )
  }
  const draining = SLOTS.filter(
    (slot) =>
      state.slots[slot].state === "draining" ||
      (state.slots[slot].drainingProcesses?.length ?? 0) > 0
  )
  if (draining.length === 0) return
  if (
    request.kind === "rollback" &&
    draining.includes(request.targetSlot) &&
    state.slots[request.targetSlot].state === "draining"
  ) {
    return
  }
  throw new OrchestratorError(
    PROMOTION_BLOCKED_BY_DRAINING,
    `${state.service} promotion is refused while slot ${draining.join(",")} is draining`,
    { service: state.service, draining, kind: request.kind, targetSlot: request.targetSlot }
  )
}

export const activeSlotOf = (state: ServiceState): Slot => {
  const active = SLOTS.filter((slot) => state.slots[slot].state === "active")
  if (active.length !== 1) {
    throw new OrchestratorError(
      INVALID_SLOT_STATE,
      `${state.service} must have exactly one active slot, found ${active.length}`,
      { service: state.service, active }
    )
  }
  const slot = active[0]
  if (!slot) {
    throw new OrchestratorError(INVALID_SLOT_STATE, `${state.service} has no active slot`)
  }
  return slot
}

export const otherSlotOf = (slot: Slot): Slot => (slot === "a" ? "b" : "a")

const requireString = (value: unknown, field: string): string => {
  if (typeof value !== "string" || value === "") {
    throw new OrchestratorError(STATE_CORRUPT, `state field ${field} must be a non-empty string`)
  }
  return value
}

const requireOptionalString = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined
  return requireString(value, field)
}

const requireNullableString = (value: unknown, field: string): string | null => {
  if (value === null) return null
  return requireString(value, field)
}

const validateDrainingProcess = (
  value: unknown,
  expected: { containerId?: string }
): DrainingProcessRecord => {
  if (typeof value !== "object" || value === null) {
    throw new OrchestratorError(STATE_CORRUPT, "draining process must be an object")
  }
  const record = value as Record<string, unknown>
  const containerId = requireString(record["containerId"], "drainingProcesses.containerId")
  if (expected.containerId !== undefined && containerId === expected.containerId) {
    throw new OrchestratorError(
      STATE_CORRUPT,
      "a slot cannot list its active container again as an old draining process"
    )
  }
  const alertedAt =
    record["alertedAt"] === undefined || record["alertedAt"] === null
      ? (record["alertedAt"] ?? undefined)
      : requireString(record["alertedAt"], "drainingProcesses.alertedAt")
  if (typeof record["generation"] !== "number" || !Number.isInteger(record["generation"])) {
    throw new OrchestratorError(STATE_CORRUPT, "drainingProcesses.generation must be an integer")
  }
  if (typeof record["retireAttempts"] !== "number" || !Number.isInteger(record["retireAttempts"])) {
    throw new OrchestratorError(
      STATE_CORRUPT,
      "drainingProcesses.retireAttempts must be an integer"
    )
  }
  return {
    containerId,
    digest: requireNullableString(record["digest"], "drainingProcesses.digest"),
    generation: record["generation"],
    signaledAt: requireString(record["signaledAt"], "drainingProcesses.signaledAt"),
    drainingSince: requireString(record["drainingSince"], "drainingProcesses.drainingSince"),
    ...(requireOptionalString(record["firstDeadlineAt"], "drainingProcesses.firstDeadlineAt")
      ? { firstDeadlineAt: String(record["firstDeadlineAt"]) }
      : {}),
    ...(requireOptionalString(record["secondDeadlineAt"], "drainingProcesses.secondDeadlineAt")
      ? { secondDeadlineAt: String(record["secondDeadlineAt"]) }
      : {}),
    ...(alertedAt !== undefined ? { alertedAt: alertedAt as string | null } : {}),
    retireAttempts: record["retireAttempts"],
  }
}

export const validateSlotRecord = (value: unknown): SlotRecord => {
  if (typeof value !== "object" || value === null) {
    throw new OrchestratorError(STATE_CORRUPT, "slot state must be an object")
  }
  const record = value as Record<string, unknown>
  const service = requireString(record["service"], "service")
  const slot = requireString(record["slot"], "slot")
  const state = requireString(record["state"], "state")
  if (!isService(service) || !isSlot(slot) || !isSlotState(state)) {
    throw new OrchestratorError(STATE_CORRUPT, "slot state has an unknown service, slot or state")
  }
  if (typeof record["generation"] !== "number" || !Number.isInteger(record["generation"])) {
    throw new OrchestratorError(STATE_CORRUPT, "generation must be an integer")
  }
  if (typeof record["retireAttempts"] !== "number" || !Number.isInteger(record["retireAttempts"])) {
    throw new OrchestratorError(STATE_CORRUPT, "retireAttempts must be an integer")
  }
  const alertRaw = record["alertedAt"]
  const alertedAt =
    alertRaw === undefined || alertRaw === null
      ? (alertRaw ?? undefined)
      : requireString(alertRaw, "alertedAt")
  const containerId = requireNullableString(record["containerId"], "containerId")
  const drainingProcesses = record["drainingProcesses"]
  let processes: DrainingProcessRecord[] | undefined
  if (drainingProcesses !== undefined) {
    if (!Array.isArray(drainingProcesses)) {
      throw new OrchestratorError(STATE_CORRUPT, "drainingProcesses must be an array")
    }
    processes = drainingProcesses.map((entry) =>
      validateDrainingProcess(entry, { containerId: containerId ?? "" })
    )
    if (new Set(processes.map((entry) => entry.containerId)).size !== processes.length) {
      throw new OrchestratorError(STATE_CORRUPT, "drainingProcesses must have unique containers")
    }
  }
  const retiringWorkerPidsRaw = record["retiringWorkerPids"]
  let retiringWorkerPids: number[] | undefined
  if (retiringWorkerPidsRaw !== undefined) {
    if (
      !Array.isArray(retiringWorkerPidsRaw) ||
      !retiringWorkerPidsRaw.every(
        (entry) => typeof entry === "number" && Number.isInteger(entry) && entry > 0
      )
    ) {
      throw new OrchestratorError(
        STATE_CORRUPT,
        "retiringWorkerPids must be a list of positive integer PIDs"
      )
    }
    retiringWorkerPids = [...(retiringWorkerPidsRaw as number[])]
  }
  return {
    service,
    slot,
    state,
    digest: requireNullableString(record["digest"], "digest"),
    generation: record["generation"],
    containerId,
    updatedAt: requireString(record["updatedAt"], "updatedAt"),
    ...(requireOptionalString(record["drainingSince"], "drainingSince")
      ? { drainingSince: String(record["drainingSince"]) }
      : {}),
    ...(requireOptionalString(record["firstDeadlineAt"], "firstDeadlineAt")
      ? { firstDeadlineAt: String(record["firstDeadlineAt"]) }
      : {}),
    ...(requireOptionalString(record["secondDeadlineAt"], "secondDeadlineAt")
      ? { secondDeadlineAt: String(record["secondDeadlineAt"]) }
      : {}),
    ...(alertedAt !== undefined ? { alertedAt: alertedAt as string | null } : {}),
    retireAttempts: record["retireAttempts"],
    ...(retiringWorkerPids ? { retiringWorkerPids } : {}),
    ...(requireOptionalString(record["retirementBlockedAt"], "retirementBlockedAt")
      ? { retirementBlockedAt: String(record["retirementBlockedAt"]) }
      : {}),
    ...(requireOptionalString(record["terminationSentAt"], "terminationSentAt")
      ? { terminationSentAt: String(record["terminationSentAt"]) }
      : {}),
    ...(processes ? { drainingProcesses: processes } : {}),
  }
}

export const validateServiceState = (state: ServiceState): ServiceState => {
  if (!isService(state.service)) {
    throw new OrchestratorError(STATE_CORRUPT, `unknown service ${String(state.service)}`)
  }
  for (const slot of SLOTS) {
    const record = validateSlotRecord(state.slots[slot])
    if (record.service !== state.service || record.slot !== slot) {
      throw new OrchestratorError(
        STATE_CORRUPT,
        `slot record ${state.service}/${slot} describes another service or slot`
      )
    }
  }
  const active = SLOTS.filter((slot) => state.slots[slot].state === "active")
  if (active.length !== 1) {
    throw new OrchestratorError(
      INVALID_SLOT_STATE,
      `${state.service} must have exactly one active slot, found ${active.length}`
    )
  }
  const draining = SLOTS.filter((slot) => state.slots[slot].state === "draining")
  if (draining.length > 1) {
    throw new OrchestratorError(
      INVALID_SLOT_STATE,
      `${state.service} cannot have more than one draining slot`
    )
  }
  return state
}

export type StateStoreOptions = {
  readonly directory: string
  readonly clock?: Clock
  // How long an operation waits for the commands that a dead one left running.
  readonly lateCommandTimeoutMs?: number
  /** Test hook called before each atomic file write; throwing leaves the previous file intact. */
  readonly beforeWrite?: (path: string) => void
  /** Test hook called after the temporary file is durable and before it replaces the target. */
  readonly beforeRename?: (path: string) => void
  /** Test hook called after the atomic rename and before the directory fsync. */
  readonly afterRename?: (path: string) => void
  /** Test hook called after the lock file is open and before trying to lock it. */
  readonly afterLockOpen?: () => void | Promise<void>
  /** Test hook called right after the lock is granted, before the owner record is written. */
  readonly whileLockHeld?: () => void | Promise<void>
  /** Test hook called after the owner record is removed and before the lock is freed. */
  readonly beforeLockClose?: () => void | Promise<void>
}

// Creates the file with all the content on disk, or throws. A single writeSync() may stop halfway,
// for example at a size limit, and only report the shorter count.
export const writeDurably = (path: string, content: string | Buffer): void => {
  const descriptor = openSync(path, "wx", 0o644)
  try {
    writeFileSync(descriptor, content)
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

// Undefined only when nothing has that name: a file that cannot be read is not an absent one.
export const readIfExists = (path: string): Buffer | undefined => {
  try {
    return readFileSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

const openLockFile = (path: string): number => {
  const descriptor = openSync(
    path,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600
  )
  try {
    fchmodSync(descriptor, 0o600)
    return descriptor
  } catch (error) {
    closeSync(descriptor)
    throw error
  }
}

// False when somebody else holds it.
const tryLock = (descriptor: number, path: string): boolean => {
  const { status, error, stderr } = runProcessSync("flock", ["-n", "3"], {
    stdio: ["ignore", "ignore", "pipe", descriptor],
    timeoutMs: 5_000,
  })
  if (status === 0) return true
  if (status === 1) return false
  throw new OrchestratorError(
    DEPLOYMENT_LOCK_UNAVAILABLE,
    `cannot lock ${path} with flock: ${error?.message ?? stderr.trim()}`,
    { path }
  )
}

type RunningCommand = { readonly pid: number; readonly command: string }

const holdersOf = (path: string): readonly RunningCommand[] => {
  const file = realpathSync(path)
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry) && Number(entry) !== process.pid)
    .flatMap((pid): RunningCommand[] => {
      try {
        const holds = readdirSync(`/proc/${pid}/fd`).some((fd) => {
          try {
            return readlinkSync(`/proc/${pid}/fd/${fd}`) === file
          } catch {
            return false
          }
        })
        if (!holds) return []
        const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim()
        return [{ pid: Number(pid), command: command.slice(0, 200) }]
      } catch {
        // It ended meanwhile, or belongs to another user.
        return []
      }
    })
}

export class StateStore {
  readonly directory: string
  readonly clock: Clock
  private readonly lateCommandTimeoutMs: number
  private readonly beforeWrite: ((path: string) => void) | undefined
  private readonly beforeRename: ((path: string) => void) | undefined
  private readonly afterRename: ((path: string) => void) | undefined
  private readonly afterLockOpen: (() => void | Promise<void>) | undefined
  private readonly whileLockHeld: (() => void | Promise<void>) | undefined
  private readonly beforeLockClose: (() => void | Promise<void>) | undefined

  constructor({
    directory,
    clock,
    lateCommandTimeoutMs,
    beforeWrite,
    beforeRename,
    afterRename,
    afterLockOpen,
    whileLockHeld,
    beforeLockClose,
  }: StateStoreOptions) {
    this.directory = directory
    this.clock = clock ?? { now: () => new Date() }
    this.lateCommandTimeoutMs = lateCommandTimeoutMs ?? 30_000
    this.beforeWrite = beforeWrite
    this.beforeRename = beforeRename
    this.afterRename = afterRename
    this.afterLockOpen = afterLockOpen
    this.whileLockHeld = whileLockHeld
    this.beforeLockClose = beforeLockClose
  }

  private serviceFile(service: Service): string {
    return join(this.directory, `${service}-state.json`)
  }

  private writeBytesAtomicRaw(path: string, content: string): void {
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    let renamed = false
    try {
      writeDurably(temporary, content)
      renameSync(temporary, path)
      renamed = true
      this.afterRename?.(path)
      const directoryDescriptor = openSync(this.directory, "r")
      try {
        fsyncSync(directoryDescriptor)
      } finally {
        closeSync(directoryDescriptor)
      }
    } catch (error) {
      if (!renamed) rmSync(temporary, { force: true })
      throw error
    }
  }

  private writeAtomic(path: string, content: string): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    this.beforeWrite?.(path)
    const previous = readIfExists(path)?.toString("utf8")
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    let renamed = false
    try {
      writeDurably(temporary, content)
      this.beforeRename?.(path)
      renameSync(temporary, path)
      renamed = true
      this.afterRename?.(path)
      const directoryDescriptor = openSync(this.directory, "r")
      try {
        fsyncSync(directoryDescriptor)
      } finally {
        closeSync(directoryDescriptor)
      }
    } catch (error) {
      if (!renamed) {
        rmSync(temporary, { force: true })
        throw error
      }
      try {
        if (previous === undefined) {
          rmSync(path, { force: true })
          const directoryDescriptor = openSync(this.directory, "r")
          try {
            fsyncSync(directoryDescriptor)
          } finally {
            closeSync(directoryDescriptor)
          }
        } else {
          this.writeBytesAtomicRaw(path, previous)
        }
      } catch {
        // Fall through and decide from the bytes actually on disk: a failed restoration may
        // still have renamed the previous file back before its directory fsync failed.
      }
      let actual: string | undefined
      try {
        actual = readFileSync(path, "utf8")
      } catch {
        actual = undefined
      }
      if (actual === content) return
      throw error
    }
  }

  private readServiceSync(service: Service): ServiceState | undefined {
    const raw = readIfExists(this.serviceFile(service))?.toString("utf8")
    if (raw === undefined) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new OrchestratorError(STATE_CORRUPT, `state ${service}-state.json is not valid JSON`)
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("service" in parsed) ||
      !("slots" in parsed)
    ) {
      throw new OrchestratorError(STATE_CORRUPT, `state ${service}-state.json is malformed`)
    }
    const candidate = parsed as { service: unknown; slots: unknown }
    if (candidate.service !== service) {
      throw new OrchestratorError(
        STATE_CORRUPT,
        `state file ${service}-state.json names another service`
      )
    }
    const slots = candidate.slots as Record<string, unknown> | undefined
    if (!slots || typeof slots !== "object") {
      throw new OrchestratorError(STATE_CORRUPT, `state ${service}-state.json has no slots`)
    }
    return validateServiceState({
      service,
      slots: { a: slots["a"], b: slots["b"] } as Record<Slot, SlotRecord>,
    })
  }

  // Single exclusion mechanism: flock(2) on one permanent private file. The lock belongs to the open
  // file description created here, which the short-lived `flock` child only inherits to lock it, so
  // the kernel grants it to one owner at a time and frees it when this process closes the
  // descriptor or dies. No path is ever judged stale, replaced or unlinked to acquire, recover or
  // release, which leaves no window between a check and an action. `.deploy.lock` only describes
  // the owner to the operator and is written and removed while the lock is held.
  //
  // Dying frees that lock at once, but not the commands that the owner had started: a late signal or
  // reload would act in the middle of the next operation. So they inherit a second lock, and an
  // operation only begins once the ones of every earlier operation have ended.
  async acquireLock(purpose: string): Promise<() => Promise<void>> {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const recordPath = join(this.directory, ".deploy.lock")
    const lockPath = join(this.directory, ".deploy.flock")
    const descriptor = openLockFile(lockPath)
    let endCommands: () => void
    try {
      await this.afterLockOpen?.()
      if (!tryLock(descriptor, lockPath)) {
        throw new OrchestratorError(
          DEPLOYMENT_LOCKED,
          `another deployment operation is already running (${recordPath})`,
          { path: recordPath }
        )
      }
      await this.whileLockHeld?.()
      rmSync(recordPath, { force: true })
      writeFileSync(
        recordPath,
        JSON.stringify({
          token: randomBytes(8).toString("hex"),
          pid: process.pid,
          host: hostname(),
          purpose,
          at: this.clock.now().toISOString(),
        }),
        { flag: "wx", mode: 0o600 }
      )
      endCommands = await this.beginCommands()
    } catch (error) {
      closeSync(descriptor)
      throw error
    }
    let released = false
    return async () => {
      if (released) return
      released = true
      endCommands()
      try {
        rmSync(recordPath, { force: true })
      } catch {
        // The record is informative: failing to remove it must not hide the operation's result.
      }
      await this.beforeLockClose?.()
      closeSync(descriptor)
    }
  }

  // From here until the returned function is called, every command that this process starts holds the
  // lock of the commands, and keeps it until it ends.
  private async beginCommands(): Promise<() => void> {
    const path = join(this.directory, ".deploy.children.flock")
    const descriptor = openLockFile(path)
    try {
      const deadline = Date.now() + this.lateCommandTimeoutMs
      while (!tryLock(descriptor, path)) {
        if (Date.now() >= deadline) {
          const commands = holdersOf(path)
          throw new OrchestratorError(
            LATE_COMMAND_RUNNING,
            `commands of an earlier operation that died are still running (${commands.map(({ pid }) => pid).join(", ") || "not visible to this user"}), so nothing was started`,
            { path, commands }
          )
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    } catch (error) {
      closeSync(descriptor)
      throw error
    }
    const takeBack = lendToChildren(descriptor)
    return () => {
      takeBack()
      closeSync(descriptor)
    }
  }

  async readSlot(service: Service, slot: Slot): Promise<SlotRecord | undefined> {
    const state = this.readServiceSync(service)
    return state?.slots[slot]
  }

  async saveSlot(record: SlotRecord): Promise<void> {
    const valid = validateSlotRecord(record)
    const current = this.readServiceSync(valid.service)
    if (!current) {
      throw new OrchestratorError(
        STATE_MISSING,
        `missing persistent state for ${valid.service}; cannot save slot ${valid.slot}`
      )
    }
    await this.saveService({
      service: valid.service,
      slots: { ...current.slots, [valid.slot]: valid } as Record<Slot, SlotRecord>,
    })
  }

  async readService(service: Service): Promise<ServiceState> {
    const state = this.readServiceSync(service)
    if (!state) {
      throw new OrchestratorError(
        STATE_MISSING,
        `missing persistent state for ${service}: ${service}-state.json is required`,
        { service }
      )
    }
    return state
  }

  async ensureService(
    service: Service,
    initial: {
      activeSlot: Slot
      activeDigest?: string | null
      activeContainerId?: string | null
      otherDigest?: string | null
      otherContainerId?: string | null
      generation?: number
      // Nothing proves yet that Nginx loaded the include that names the active slot.
      loadedIncludeUnproven?: boolean
    }
  ): Promise<ServiceState> {
    const existing = this.readServiceSync(service)
    if (existing) return existing
    const now = this.clock.now().toISOString()
    const active = initial.activeSlot
    const inactive = otherSlotOf(active)
    const activeRecord: SlotRecord = {
      service,
      slot: active,
      state: "active",
      digest: initial.activeDigest ?? null,
      generation: initial.generation ?? 1,
      containerId: activeContainerIdFor(
        service,
        active,
        initial.generation ?? 1,
        initial.activeContainerId
      ),
      updatedAt: now,
      retireAttempts: 0,
    }
    const otherRecord: SlotRecord = {
      service,
      slot: inactive,
      state: "retired",
      digest: initial.otherDigest ?? null,
      generation: 0,
      containerId: initial.otherContainerId ?? null,
      updatedAt: now,
      retireAttempts: 0,
      ...(initial.loadedIncludeUnproven ? { retirementBlockedAt: now } : {}),
    }
    const state: ServiceState = {
      service,
      slots: { [active]: activeRecord, [inactive]: otherRecord } as Record<Slot, SlotRecord>,
    }
    await this.saveService(state)
    return state
  }

  async saveService(state: ServiceState): Promise<ServiceState> {
    const valid = validateServiceState(state)
    this.writeAtomic(
      this.serviceFile(valid.service),
      `${JSON.stringify({ service: valid.service, slots: { a: valid.slots.a, b: valid.slots.b } }, null, 2)}\n`
    )
    return valid
  }
}

export const activeContainerIdFor = (
  service: Service,
  slot: Slot,
  generation: number,
  override?: string | null
): string => override ?? `${service}-${slot}-g${generation}`

export const parseActiveSlotFromUpstreams = (
  content: string,
  service: Exclude<Service, "worker">
): Slot => {
  const expression = new RegExp(
    `upstream\\s+portfolio_${service}\\s*\\{[^}]*server\\s+unix:/run/portfolio/${service}/([ab])\\.sock`
  )
  const match = expression.exec(content)
  if (!match) {
    throw new OrchestratorError(
      STATE_MISSING,
      `active include does not define upstream portfolio_${service} with a socket slot`
    )
  }
  const slot = match[1]
  if (!slot || !isSlot(slot)) {
    throw new OrchestratorError(
      STATE_CORRUPT,
      `upstream portfolio_${service} names an invalid slot`
    )
  }
  return slot
}

export const renderUpstreams = (
  states: Readonly<Record<Exclude<Service, "worker">, ServiceState>>
): string => {
  const lines = [
    "# Active slot upstreams (Spec 004, 3.1/8.4). Generated atomically by infra/deploy; do not edit.",
    "",
  ]
  for (const service of ["web", "api", "rum"] as const) {
    const slot = activeSlotOf(states[service])
    lines.push(`upstream portfolio_${service} {`)
    lines.push(`    server unix:/run/portfolio/${service}/${slot}.sock;`)
    lines.push("}")
    lines.push("")
  }
  return lines.join("\n")
}
