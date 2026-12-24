// Persistent slot state machine for the deployment orchestrator (Spec 004, 3.1 and 8.4;
// T15/T32/T43). Every service keeps one state file per slot (web-a.json, worker-b.json, ...),
// written atomically with a temporary file in the same directory and rename. Timestamps use the
// injected clock (D-059 style) so deadlines and alerts are deterministic in tests.
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs"
import { randomBytes } from "node:crypto"
import { join } from "node:path"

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
        `slot file ${state.service}-${slot}.json describes another service or slot`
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
}

export class StateStore {
  readonly directory: string
  readonly clock: Clock

  constructor({ directory, clock }: StateStoreOptions) {
    this.directory = directory
    this.clock = clock ?? { now: () => new Date() }
  }

  private fileFor(service: Service, slot: Slot): string {
    return join(this.directory, `${service}-${slot}.json`)
  }

  private writeAtomic(path: string, content: string): void {
    mkdirSync(this.directory, { recursive: true })
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    try {
      const descriptor = openSync(temporary, "wx", 0o644)
      try {
        writeSync(descriptor, content)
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

  async readSlot(service: Service, slot: Slot): Promise<SlotRecord | undefined> {
    let raw: string
    try {
      raw = readFileSync(this.fileFor(service, slot), "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new OrchestratorError(STATE_CORRUPT, `slot state ${service}-${slot} is not valid JSON`)
    }
    const record = validateSlotRecord(parsed)
    if (record.service !== service || record.slot !== slot) {
      throw new OrchestratorError(
        STATE_CORRUPT,
        `slot file ${service}-${slot}.json describes another service or slot`
      )
    }
    return record
  }

  async saveSlot(record: SlotRecord): Promise<void> {
    const valid = validateSlotRecord(record)
    this.writeAtomic(this.fileFor(valid.service, valid.slot), `${JSON.stringify(valid, null, 2)}\n`)
  }

  async readService(service: Service): Promise<ServiceState> {
    const [a, b] = await Promise.all([this.readSlot(service, "a"), this.readSlot(service, "b")])
    if (!a || !b) {
      throw new OrchestratorError(
        STATE_MISSING,
        `missing persistent state for ${service}: both ${service}-a.json and ${service}-b.json are required`,
        { service, missing: [!a ? "a" : undefined, !b ? "b" : undefined].filter(Boolean) }
      )
    }
    return validateServiceState({ service, slots: { a, b } })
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
    const now = this.clock.now().toISOString()
    const [a, b] = await Promise.all([this.readSlot(service, "a"), this.readSlot(service, "b")])
    if (a && b) return validateServiceState({ service, slots: { a, b } })
    if (a || b) {
      throw new OrchestratorError(
        STATE_CORRUPT,
        `partial persistent state for ${service}; restore or initialize both slot files`
      )
    }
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
    await Promise.all([this.saveSlot(activeRecord), this.saveSlot(otherRecord)])
    return validateServiceState({
      service,
      slots: { [active]: activeRecord, [inactive]: otherRecord } as Record<Slot, SlotRecord>,
    })
  }

  async saveService(state: ServiceState): Promise<ServiceState> {
    const valid = validateServiceState(state)
    await this.saveSlot(valid.slots.a)
    await this.saveSlot(valid.slots.b)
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
