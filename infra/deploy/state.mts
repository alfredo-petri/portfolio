// Persistent slot state machine for the deployment orchestrator (Spec 004, 3.1 and 8.4;
// T15/T32/T43). Every service keeps one state file with both slot records (web-state.json,
// worker-state.json, ...), written atomically with a temporary file in the same directory and
// rename so a service never appears with zero or two active slots. Timestamps use the injected
// clock (D-059 style) so deadlines and alerts are deterministic in tests.
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import { createServer as createNetServer } from "node:net"
import { hostname } from "node:os"
import { join, resolve } from "node:path"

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
  // Set before a draining-slot rollback reload and cleared only after the workers exposed by a
  // failed reload are recorded; while present retire() refuses SIGTERM until fresh proof.
  readonly retirementBlockedAt?: string
  readonly retirementBaselinePids?: readonly number[]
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
export const ROLLBACK_SLOT_SIGNALED = "rollback_slot_signaled"
export const ORPHAN_SLOT_CONTAINER = "orphan_slot_container"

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
  const retirementBaselineRaw = record["retirementBaselinePids"]
  let retirementBaselinePids: number[] | undefined
  if (retirementBaselineRaw !== undefined) {
    if (
      !Array.isArray(retirementBaselineRaw) ||
      !retirementBaselineRaw.every(
        (entry) => typeof entry === "number" && Number.isInteger(entry) && entry > 0
      )
    ) {
      throw new OrchestratorError(
        STATE_CORRUPT,
        "retirementBaselinePids must be a list of positive integer PIDs"
      )
    }
    retirementBaselinePids = [...(retirementBaselineRaw as number[])]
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
    ...(retirementBaselinePids ? { retirementBaselinePids } : {}),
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
  /** Test hook called before each atomic file write; throwing leaves the previous file intact. */
  readonly beforeWrite?: (path: string) => void
  /** Test hook called after the temporary file is durable and before it replaces the target. */
  readonly beforeRename?: (path: string) => void
  /** Test hook called after the atomic rename and before the directory fsync. */
  readonly afterRename?: (path: string) => void
  /** Test hook called after the first stale-lock probe and before serialized reclamation. */
  readonly afterStaleLockDetected?: (path: string) => void | Promise<void>
  /** Test hook called while the serialized reclamation mutex is held, before removing a stale lock. */
  readonly beforeStaleLockRemoval?: (path: string) => void | Promise<void>
}

const realpathOrSelf = (path: string): string => {
  try {
    return resolve(realpathSync(path))
  } catch {
    return resolve(path)
  }
}
const currentBootId = (): string | undefined => {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
  } catch {
    return undefined
  }
}

const processStartTime = (pid: number): string | undefined => {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8")
    const end = raw.lastIndexOf(")")
    if (end < 0) return undefined
    const fields = raw.slice(end + 2).split(/\s+/)
    return fields[19]
  } catch {
    return undefined
  }
}

export class StateStore {
  readonly directory: string
  readonly clock: Clock
  private readonly beforeWrite: ((path: string) => void) | undefined
  private readonly beforeRename: ((path: string) => void) | undefined
  private readonly afterRename: ((path: string) => void) | undefined
  private readonly afterStaleLockDetected: ((path: string) => void | Promise<void>) | undefined
  private readonly beforeStaleLockRemoval: ((path: string) => void | Promise<void>) | undefined

  constructor({
    directory,
    clock,
    beforeWrite,
    beforeRename,
    afterRename,
    afterStaleLockDetected,
    beforeStaleLockRemoval,
  }: StateStoreOptions) {
    this.directory = directory
    this.clock = clock ?? { now: () => new Date() }
    this.beforeWrite = beforeWrite
    this.beforeRename = beforeRename
    this.afterRename = afterRename
    this.afterStaleLockDetected = afterStaleLockDetected
    this.beforeStaleLockRemoval = beforeStaleLockRemoval
  }

  private serviceFile(service: Service): string {
    return join(this.directory, `${service}-state.json`)
  }

  private lockFile(): string {
    return join(this.directory, ".deploy.lock")
  }

  private writeBytesAtomicRaw(path: string, content: string): void {
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    let renamed = false
    try {
      const descriptor = openSync(temporary, "wx", 0o644)
      try {
        writeSync(descriptor, content)
        fsyncSync(descriptor)
      } finally {
        closeSync(descriptor)
      }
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
    mkdirSync(this.directory, { recursive: true })
    this.beforeWrite?.(path)
    const previous = existsSync(path) ? readFileSync(path, "utf8") : undefined
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    let renamed = false
    try {
      const descriptor = openSync(temporary, "wx", 0o644)
      try {
        writeSync(descriptor, content)
        fsyncSync(descriptor)
      } finally {
        closeSync(descriptor)
      }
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
    let raw: string
    try {
      raw = readFileSync(this.serviceFile(service), "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    }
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

  private async lockStale(path: string): Promise<boolean> {
    let raw: string
    try {
      raw = readFileSync(path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true
      return false
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return true
    }
    if (typeof parsed !== "object" || parsed === null) return true
    const owner = parsed as Record<string, unknown>
    const pid = owner["pid"]
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return true
    const lockHost = owner["host"]
    const currentHost = hostname()
    if (typeof lockHost === "string" && lockHost !== currentHost) return false
    const lockBoot = owner["bootId"]
    const boot = currentBootId()
    if (typeof lockBoot === "string" && boot !== undefined && lockBoot !== boot) return true
    const recordedStart = owner["pidStart"]
    if (typeof recordedStart === "string") {
      const start = processStartTime(pid)
      if (start !== undefined && start !== recordedStart) return true
    }
    try {
      process.kill(pid, 0)
      return false
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH"
    }
  }

  private lockMutexName(): string {
    const canonical = realpathOrSelf(this.directory)
    const digest = createHash("sha256").update(canonical).digest("hex").slice(0, 48)
    // Linux abstract Unix socket: binding is atomic and the kernel releases it when the holder
    // exits, so a recoverer that dies while reclaiming a stale lock never leaves a second stale
    // mutex behind.
    return `\0portfolio-deploy-lock-${digest}`
  }

  private async withLockMutex<T>(run: () => Promise<T> | T): Promise<T> {
    mkdirSync(this.directory, { recursive: true })
    const name = this.lockMutexName()
    const deadline = Date.now() + 5_000
    for (;;) {
      const server = createNetServer()
      try {
        await new Promise<void>((resolveBind, rejectBind) => {
          const onError = (error: NodeJS.ErrnoException) => {
            server.off("listening", onListening)
            rejectBind(error)
          }
          const onListening = () => {
            server.off("error", onError)
            resolveBind()
          }
          server.once("error", onError)
          server.once("listening", onListening)
          server.listen(name)
        })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EADDRINUSE" && Date.now() < deadline) {
          await new Promise<void>((resolveWait) => setTimeout(resolveWait, 2))
          continue
        }
        throw error
      }
      try {
        return await run()
      } finally {
        await new Promise<void>((resolveClose) => {
          server.close(() => resolveClose())
        })
      }
    }
  }

  private removeStaleLockLocked(path: string): void {
    const stalePath = `${this.lockFile()}.stale.${process.pid}.${randomBytes(6).toString("hex")}`
    try {
      renameSync(path, stalePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }
    try {
      rmSync(stalePath, { force: true })
    } catch {
      // A stale tombstone left behind is harmless; it never owns the deployment lock path.
    }
  }

  async acquireLock(purpose: string): Promise<() => Promise<void>> {
    mkdirSync(this.directory, { recursive: true })
    const path = this.lockFile()
    const token = randomBytes(8).toString("hex")
    const bootId = currentBootId()
    const pidStart = processStartTime(process.pid)
    const content = JSON.stringify({
      token,
      pid: process.pid,
      host: hostname(),
      ...(bootId ? { bootId } : {}),
      ...(pidStart ? { pidStart } : {}),
      purpose,
      at: this.clock.now().toISOString(),
    })
    for (let attempt = 0; attempt < 4; attempt++) {
      const temporary = join(
        this.directory,
        `.deploy.lock.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
      )
      const descriptor = openSync(temporary, "wx", 0o600)
      try {
        writeSync(descriptor, content)
        fsyncSync(descriptor)
      } finally {
        closeSync(descriptor)
      }
      try {
        try {
          linkSync(temporary, path)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
          if (!(await this.lockStale(path))) {
            throw new OrchestratorError(
              DEPLOYMENT_LOCKED,
              `another deployment operation is already running (${path})`,
              { path }
            )
          }
          await this.afterStaleLockDetected?.(path)
          const acquired = await this.withLockMutex(async () => {
            if (!(await this.lockStale(path))) {
              throw new OrchestratorError(
                DEPLOYMENT_LOCKED,
                `another deployment operation is already running (${path})`,
                { path }
              )
            }
            await this.beforeStaleLockRemoval?.(path)
            this.removeStaleLockLocked(path)
            try {
              linkSync(temporary, path)
              return true
            } catch (linkError) {
              if ((linkError as NodeJS.ErrnoException).code === "EEXIST") return false
              throw linkError
            }
          })
          if (!acquired) continue
        }
        return async () => {
          await this.withLockMutex(() => {
            try {
              const raw = readFileSync(path, "utf8")
              const owner = JSON.parse(raw) as { token?: unknown }
              if (owner.token === token) rmSync(path, { force: true })
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                // A corrupt lock is safer to leave for operator recovery than to remove blindly.
              }
            }
          })
        }
      } finally {
        rmSync(temporary, { force: true })
      }
    }
    throw new OrchestratorError(
      DEPLOYMENT_LOCKED,
      `could not acquire deployment lock after stale-lock recovery (${path})`,
      { path }
    )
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
