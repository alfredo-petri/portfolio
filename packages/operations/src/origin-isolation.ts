import { createHash, randomBytes } from "node:crypto"
import { existsSync, lstatSync, readFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve, sep } from "node:path"

import { z } from "zod"

import { toUtcTimestamp, type Clock, type UtcTimestamp } from "./clock.ts"
import { canonicalJson } from "./crypto.ts"
import { fsDurability, type Durability } from "./durability.ts"
import {
  canonicalPath,
  canRemoveTree,
  containsPath,
  directoryIdentity,
  inspectOriginIsolation,
  removeThroughQuarantine,
  summarizeTree,
  type DirectoryIdentity,
  type OriginIsolation,
  type TreeSummary,
} from "./filesystem-isolation.ts"
import { sha256Schema, utcTimestampSchema } from "./formats.ts"
import { proveActiveCluster } from "./postgres-data.ts"
import {
  appendPrivateLine,
  assertPrivateFile,
  ensurePrivateDirectory,
  writePrivateJson,
} from "./private-files.ts"
import { pathExists } from "./path-exists.ts"

const DAY_MS = 24 * 60 * 60 * 1000
export const DEFAULT_ORIGIN_RETENTION_DAYS = 7
// Spec 004, 8.2: a longer period would keep erased data readable with no real deadline.
export const MAX_ORIGIN_RETENTION_DAYS = 366
const STATE_FILE = "origin.json"
const AUDIT_FILE = "audit.jsonl"
const ORIGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/

const decimalText = z.string().regex(/^(0|[1-9][0-9]*)$/)

const stateSchema = z.strictObject({
  version: z.literal(1),
  originId: z.string().regex(ORIGIN_ID_PATTERN),
  targetPath: z.string().min(1),
  switchedAt: utcTimestampSchema,
  discardAfter: utcTimestampSchema,
  discardedAt: utcTimestampSchema.nullable(),
  // Filesystem identity captured at registration so a replaced directory or a bind mount of the
  // active database is refused even when the last path component is not a symlink.
  targetDev: decimalText.optional(),
  targetIno: decimalText.optional(),
  // The filesystem may give the same inode to a directory recreated later. The birth time tells
  // them apart; null when the filesystem has none, and then the content fingerprint does.
  targetBirthtime: decimalText.nullable().optional(),
  targetFingerprint: sha256Schema.optional(),
  // Written before deleting the origin, cleared on a failed removal while the target remains. A
  // crash between the removal and the final state write stays distinguishable from a target that
  // vanished beforehand.
  removalStartedAt: utcTimestampSchema.nullable().optional(),
  // Private name given to the origin right before its removal, recorded before the rename so an
  // interrupted removal can always find the data again.
  quarantinePath: z.string().min(1).nullable().optional(),
  // Directory that held the origin when its removal began. An absent origin only counts as removed
  // when it is missing from this directory, not when its volume is simply not mounted.
  parentIno: decimalText.optional(),
  parentBirthtime: decimalText.nullable().optional(),
})

export type IsolatedOriginState = z.infer<typeof stateSchema>

export type IsolatedOriginAlert = {
  code: "origin-isolation-expired"
  originId: string
  discardAfter: string
}

export type OriginDiscardConfirmation = {
  kind: "origin-discard"
  originId: string
  owner: string
  confirmedAt: string
}

export type OriginIdentityConfirmation = {
  kind: "origin-identity"
  originId: string
  owner: string
  confirmedAt: string
}

// The owner confirms the exact identity now on disk, read independently (`stat -c '%d %i'`). It only
// covers a new device number for the same inode, as after a reboot or remount.
export type OriginIdentityChangeConfirmation = {
  kind: "origin-identity-change"
  originId: string
  owner: string
  confirmedAt: string
  targetDev: string
  targetIno: string
}

// Files of the owner read by the CLI.
const confirmation = { originId: z.string().min(1), owner: z.string().trim().min(1) }
export const discardConfirmationSchema = z.strictObject({
  kind: z.literal("origin-discard"),
  ...confirmation,
  confirmedAt: utcTimestampSchema,
})
export const identityConfirmationSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("origin-identity"),
    ...confirmation,
    confirmedAt: utcTimestampSchema,
  }),
  z.strictObject({
    kind: z.literal("origin-identity-change"),
    ...confirmation,
    confirmedAt: utcTimestampSchema,
    targetDev: z.string().regex(/^[0-9]+$/),
    targetIno: z.string().regex(/^[0-9]+$/),
  }),
])

type OriginAction = "origin.discard" | "origin.identity"
type DatedOriginAuditEntry = {
  action: OriginAction
  originId: string
  target: string
  decision: "allowed" | "denied"
  reason?: string
  confirmedAt?: string
  occurredAt: string
  result?: "removed" | "failed" | "identity-recorded"
}
// The active database is the only clock. An attempt that it does not answer is refused, and its entry
// says so instead of having an instant of another clock. No other entry may come without one.
const CLOCK_UNAVAILABLE = "clock_unavailable"
type UndatedOriginRefusal = {
  action: OriginAction
  originId: string
  target: string
  decision: "denied"
  reason: typeof CLOCK_UNAVAILABLE
  clock: "unavailable"
}
export type OriginAuditEntry = DatedOriginAuditEntry | UndatedOriginRefusal

export type DiscardOriginResult = { discarded: true } | { discarded: false; reason: string }

type OriginSafeguards = {
  // Cluster identifier reported by the connected active database. It proves that the active path is
  // the running database and that the origin is another one, even if both paths were swapped.
  activeSystemIdentifier?: string
  durability?: Durability
}

export type RegisterOriginOptions = {
  directory: string
  originId: string
  targetPath: string
  activeTargetPath?: string
  clock: Clock
  retentionDays?: number
  switchedAt?: Date
  // Runs every check and returns the state that would be written, without writing it.
  simulate?: boolean
  // State shown by the simulation: anything else is refused before it is written.
  expected?: IsolatedOriginState
} & OriginSafeguards

export type CheckOriginExpiryOptions = {
  directory: string
  clock: Clock
  alert?: (alert: IsolatedOriginAlert) => void
}

export type DiscardOriginOptions = {
  directory: string
  originId: string
  clock: Clock
  activeTargetPath: string
  confirmation?: OriginDiscardConfirmation
  // Replaces the removal through the quarantine. The same checks run right before it, but only the
  // default removal repeats them under the private name and stays inside the mount.
  removeOrigin?: (targetPath: string) => void
  // Runs every check and stops before the first change, without state or audit. The answer of an
  // attempt that would succeed is `simulated`; the confirmation is only checked when given.
  simulate?: boolean
  // Tree shown by the simulation, checked again under the quarantine name right before the removal.
  expectedTree?: TreeSummary | null
  audit?: (entry: OriginAuditEntry) => void
} & OriginSafeguards

export type RecoverOriginIdentityOptions = {
  directory: string
  originId: string
  clock: Clock
  activeTargetPath: string
  confirmation?: OriginIdentityConfirmation | OriginIdentityChangeConfirmation
  audit?: (entry: OriginAuditEntry) => void
  // Runs every check and returns the recovered state without writing state or audit.
  simulate?: boolean
  // State shown by the simulation: anything else is refused before it is written.
  expected?: IsolatedOriginState
} & OriginSafeguards

export type RecoverOriginIdentityResult =
  | { recovered: true; state: IsolatedOriginState }
  | { recovered: false; reason: string }

const pathsOverlap = (left: string, right: string): boolean => {
  const canonicalLeft = canonicalPath(left)
  const canonicalRight = canonicalPath(right)
  return containsPath(canonicalLeft, canonicalRight) || containsPath(canonicalRight, canonicalLeft)
}

const pathPresent = (path: string): boolean => {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

type InodeIdentity = Pick<DirectoryIdentity, "dev" | "ino">

const recordedInode = (state: IsolatedOriginState): InodeIdentity | null =>
  state.targetDev === undefined || state.targetIno === undefined
    ? null
    : { dev: state.targetDev, ino: state.targetIno }

// Complete identity, or null for states written before the birth time was recorded.
const recordedIdentity = (state: IsolatedOriginState): DirectoryIdentity | null => {
  const inode = recordedInode(state)
  const { targetBirthtime: birthtime, targetFingerprint: fingerprint } = state
  return inode === null || birthtime === undefined || fingerprint === undefined
    ? null
    : { ...inode, birthtime, fingerprint }
}

const identityFields = (identity: DirectoryIdentity): Partial<IsolatedOriginState> => ({
  targetDev: identity.dev,
  targetIno: identity.ino,
  targetBirthtime: identity.birthtime,
  targetFingerprint: identity.fingerprint,
})

// Same directory as the registered one, whatever its device number is now.
const sameDirectory = (
  state: IsolatedOriginState,
  recorded: DirectoryIdentity,
  current: DirectoryIdentity,
  path: string
): boolean => {
  if (current.ino !== recorded.ino) return false
  if (recorded.birthtime !== null) return current.birthtime === recorded.birthtime
  // A removal that was cut halfway already changed the content. The private name it was given,
  // recorded before the rename, identifies it.
  const interrupted = path === state.quarantinePath && (state.removalStartedAt ?? null) !== null
  return interrupted || current.fingerprint === recorded.fingerprint
}

const identityMatches = (state: IsolatedOriginState, path: string): boolean => {
  const recorded = recordedIdentity(state)
  if (recorded === null) return false
  try {
    const current = directoryIdentity(path)
    return (
      current !== null &&
      current.dev === recorded.dev &&
      sameDirectory(state, recorded, current, path)
    )
  } catch {
    return false
  }
}

const ISOLATION_REASONS: Record<Exclude<OriginIsolation, "isolated">, string> = {
  active: "target_is_active_database",
  state: "target_invalid",
  mount: "target_contains_mount",
  "in-use": "target_in_use",
  unverifiable: "target_isolation_unverifiable",
}

const isolationRefusal = (options: Parameters<typeof inspectOriginIsolation>[0]): string | null => {
  const isolation = inspectOriginIsolation(options)
  return isolation === "isolated" ? null : ISOLATION_REASONS[isolation]
}

// During an interrupted removal the origin lives under its quarantine name.
const originLocation = (
  state: IsolatedOriginState,
  target: string
): { path: string; quarantined: boolean; ambiguous: boolean } => {
  const quarantine = state.quarantinePath ?? null
  const quarantined = quarantine !== null && pathPresent(quarantine)
  return {
    path: quarantined ? quarantine : target,
    quarantined,
    ambiguous: quarantined && pathPresent(target),
  }
}

const isSymlink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

const sameState = (left: IsolatedOriginState, right: IsolatedOriginState): boolean =>
  canonicalJson(left) === canonicalJson(right)

const readState = (directory: string): IsolatedOriginState => {
  const path = join(directory, STATE_FILE)
  assertPrivateFile(path, "origin state")
  return stateSchema.parse(JSON.parse(readFileSync(path, "utf8")))
}

const writeState = (directory: string, state: IsolatedOriginState, durability: Durability): void =>
  writePrivateJson(directory, STATE_FILE, state, durability)

const parentFields = (target: string): Partial<IsolatedOriginState> => {
  const stat = lstatSync(dirname(target), { bigint: true })
  return {
    parentIno: stat.ino.toString(),
    parentBirthtime: stat.birthtimeNs > 0n ? stat.birthtimeNs.toString() : null,
  }
}

const missingFromSameParent = (state: IsolatedOriginState, target: string): boolean => {
  try {
    const { parentIno, parentBirthtime } = parentFields(target)
    return parentIno === state.parentIno && parentBirthtime === state.parentBirthtime
  } catch {
    return false
  }
}

const appendAudit = (
  directory: string,
  entry: OriginAuditEntry,
  durability: Durability,
  report?: (entry: OriginAuditEntry) => void
): void => {
  appendPrivateLine(directory, AUDIT_FILE, entry, durability)
  report?.(entry)
}

const readClock = async (clock: Clock | null): Promise<Date | null> => {
  try {
    const now = await clock?.now()
    return now === undefined || Number.isNaN(now.getTime()) ? null : now
  } catch {
    return null
  }
}
const undatedRefusal = (
  state: IsolatedOriginState,
  action: OriginAction
): UndatedOriginRefusal => ({
  action,
  originId: state.originId,
  target: state.targetPath,
  decision: "denied",
  reason: CLOCK_UNAVAILABLE,
  clock: "unavailable",
})

// Records an attempt that its caller refused before calling the discard or the recovery, which audit
// their own refusals. It acts on nothing, and what it writes comes from the recorded state and from a
// fixed word: no argument, no error and no text of a file. The caller holds the lock.
export const auditOriginRefusal = async ({
  directory,
  action,
  reason,
  clock,
  confirmedAt,
  durability = fsDurability,
}: {
  directory: string
  action: OriginAction
  reason: string
  // Null when there was no connection to ask.
  clock: Clock | null
  confirmedAt?: UtcTimestamp | undefined
  durability?: Durability
}): Promise<void> => {
  if (!/^[a-z]+(?:_[a-z]+)*$/.test(reason) || reason.length > 64) {
    throw new Error("origin refusal reason is invalid")
  }
  const state = readState(directory)
  const now = await readClock(clock)
  const entry: OriginAuditEntry =
    now === null
      ? undatedRefusal(state, action)
      : {
          ...{ action, originId: state.originId, target: state.targetPath, decision: "denied" },
          reason,
          ...(confirmedAt === undefined ? {} : { confirmedAt }),
          occurredAt: toUtcTimestamp(now),
        }
  appendAudit(directory, entry, durability)
}

// The last removal that the audit has of this origin and, when given, of this instant. Whatever comes
// after it, as a refusal, does not count, and neither does an entry without a clock.
const previousSuccessAudit = (
  directory: string,
  originId: string,
  target: string,
  at?: string
): DatedOriginAuditEntry | null => {
  const path = join(directory, AUDIT_FILE)
  if (!pathExists(path)) return null
  assertPrivateFile(path, "origin state")
  const lines = readFileSync(path, "utf8").trim().split("\n")
  let previous: DatedOriginAuditEntry | null = null
  for (const line of lines) {
    if (line === "") continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof parsed !== "object" || parsed === null) continue
    const entry = parsed as Partial<DatedOriginAuditEntry>
    if (
      !("clock" in parsed) &&
      (at === undefined || entry.occurredAt === at) &&
      entry.action === "origin.discard" &&
      entry.originId === originId &&
      entry.target === target &&
      entry.decision === "allowed" &&
      entry.result === "removed" &&
      validInstant(entry.occurredAt)
    ) {
      previous = entry as DatedOriginAuditEntry
    }
  }
  return previous
}

const checkedTargetPath = (directory: string, targetPath: string): string => {
  if (typeof targetPath !== "string" || !isAbsolute(targetPath)) {
    throw new Error("origin target path must be absolute")
  }
  const target = resolve(targetPath)
  const state = resolve(directory)
  if (target === sep) throw new Error("origin target cannot be the filesystem root")
  if (target === state || state === target || state.startsWith(`${target}${sep}`)) {
    throw new Error("origin target cannot contain the isolation state")
  }
  return target
}

export class OriginClusterError extends Error {
  readonly reason: string

  constructor(reason: string) {
    super("the active database and the origin target could not be told apart")
    this.name = "OriginClusterError"
    this.reason = reason
  }
}

// Records the isolated origin after the restoration switch (Spec 004, 8.2). The default retention
// period is 7 days and is configurable; nothing here ever removes the origin on a timer.
export const registerIsolatedOrigin = async (
  options: RegisterOriginOptions
): Promise<IsolatedOriginState> => {
  if (!ORIGIN_ID_PATTERN.test(options.originId)) throw new Error("origin identifier is invalid")
  const retentionDays = options.retentionDays ?? DEFAULT_ORIGIN_RETENTION_DAYS
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    throw new Error("origin retention days must be positive")
  }
  if (retentionDays > MAX_ORIGIN_RETENTION_DAYS) {
    throw new Error(`origin retention days must be at most ${MAX_ORIGIN_RETENTION_DAYS}`)
  }
  const targetPath = checkedTargetPath(options.directory, options.targetPath)
  if (
    options.activeTargetPath !== undefined &&
    pathsOverlap(options.activeTargetPath, targetPath)
  ) {
    throw new Error("origin target is the active database")
  }
  let targetStat
  try {
    targetStat = lstatSync(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("origin target does not exist")
    }
    throw error
  }
  if (targetStat.isSymbolicLink() || canonicalPath(targetPath) !== targetPath) {
    throw new Error("origin target cannot be a symbolic link")
  }
  if (!targetStat.isDirectory()) throw new Error("origin target is not a directory")
  const isolation = inspectOriginIsolation({
    targetPath,
    stateDirectory: options.directory,
    ...(options.activeTargetPath === undefined ? {} : { activePath: options.activeTargetPath }),
  })
  if (isolation === "active") throw new Error("origin target is the active database")
  if (isolation === "state") throw new Error("origin target cannot contain the isolation state")
  if (isolation === "mount") throw new Error("origin target contains or shares a mount")
  if (isolation === "in-use") throw new Error("origin target is in use")
  if (isolation === "unverifiable") throw new Error("origin target isolation cannot be verified")
  if (options.activeSystemIdentifier !== undefined) {
    const refusal = proveActiveCluster({
      activePath: options.activeTargetPath ?? "",
      targetPath,
      systemIdentifier: options.activeSystemIdentifier,
    })
    if (refusal !== null) throw new OriginClusterError(refusal)
  }
  const durability = options.durability ?? fsDurability
  ensurePrivateDirectory(options.directory)
  const existing = join(options.directory, STATE_FILE)
  if (pathExists(existing)) throw new Error("an isolated origin is already registered here")
  const now = await options.clock.now()
  const switchedAt = options.switchedAt
    ? new Date(options.switchedAt.getTime())
    : new Date(now.getTime())
  if (Number.isNaN(switchedAt.getTime())) throw new Error("origin switch instant is invalid")
  if (switchedAt.getTime() > now.getTime()) {
    throw new Error("origin switch instant is in the future")
  }
  const discardAfter = new Date(switchedAt.getTime() + retentionDays * DAY_MS)
  const identity = directoryIdentity(targetPath)
  if (identity === null) throw new Error("origin target is not a directory")
  const state: IsolatedOriginState = {
    version: 1,
    originId: options.originId,
    targetPath,
    switchedAt: toUtcTimestamp(switchedAt),
    discardAfter: toUtcTimestamp(discardAfter),
    discardedAt: null,
    ...identityFields(identity),
    removalStartedAt: null,
  }
  if (options.simulate === true) return state
  if (options.expected !== undefined && !sameState(state, options.expected)) {
    throw new Error("origin target changed after the simulation")
  }
  writeState(options.directory, state, durability)
  return state
}

// The timer path: alerts when the deadline has passed, but never removes the origin. A state written
// before the maximum existed keeps its deadline, which only protects the origin, and is reported.
export const checkIsolatedOriginExpiry = async ({
  directory,
  clock,
  alert,
}: CheckOriginExpiryOptions): Promise<{
  due: boolean
  discarded: boolean
  overlong: boolean
  state: IsolatedOriginState
}> => {
  const state = readState(directory)
  const retention = Date.parse(state.discardAfter) - Date.parse(state.switchedAt)
  const overlong = state.discardedAt === null && retention > MAX_ORIGIN_RETENTION_DAYS * DAY_MS
  if (state.discardedAt !== null) return { due: false, discarded: true, overlong, state }
  const now = await clock.now()
  if (now.getTime() < Date.parse(state.discardAfter)) {
    return { due: false, discarded: false, overlong, state }
  }
  const event: IsolatedOriginAlert = {
    code: "origin-isolation-expired",
    originId: state.originId,
    discardAfter: state.discardAfter,
  }
  if (alert) alert(event)
  else process.stderr.write(`origin-isolation: ${event.code} ${event.originId}\n`)
  return { due: true, discarded: false, overlong, state }
}

const validInstant = (value: unknown): value is string => {
  if (typeof value !== "string") return false
  const parsed = utcTimestampSchema.safeParse(value)
  return parsed.success && !Number.isNaN(Date.parse(value))
}

// The entry of the audit that proves the discard that the state records: the same action, origin,
// target and instant, and a removal that finished. Null when nothing does.
export const provenDiscard = (directory: string): DatedOriginAuditEntry | null => {
  const { originId, targetPath, discardedAt } = readState(directory)
  return discardedAt === null
    ? null
    : previousSuccessAudit(directory, originId, resolve(targetPath), discardedAt)
}

export const SIMULATED: DiscardOriginResult = { discarded: false, reason: "simulated" }

export const readIsolatedOrigin = (directory: string): IsolatedOriginState => readState(directory)

// The origin as it is now, also under its quarantine name; null when it is absent, as after a removal
// interrupted before its final record.
export const summarizeOrigin = (state: IsolatedOriginState): TreeSummary | null => {
  const { path } = originLocation(state, resolve(state.targetPath))
  return pathPresent(path) ? summarizeTree(path) : null
}

// Short code, shown by the simulation and required to act, over everything that determines the
// effect: the state directory, the recorded state and the next one, the tree as it is, the active
// database, the owner confirmation and the text shown. Any change requires a new simulation.
export const originPlanCode = (plan: {
  action: "register" | "discard" | "recover"
  directory: string
  state: IsolatedOriginState
  next?: IsolatedOriginState
  active: { path: string; cluster: string }
  tree: TreeSummary | null
  confirmation: unknown
  summary: string
}): string => {
  const directory = directoryIdentity(plan.directory)
  if (directory === null) throw new Error("origin state directory is not a directory")
  const { dev, ino, birthtime } = directory
  return createHash("sha256")
    .update(
      canonicalJson({
        ...plan,
        version: 1,
        next: plan.next ?? null,
        directory: { path: plan.directory, dev, ino, birthtime },
      })
    )
    .digest("hex")
    .slice(0, 12)
}

// Discards only the registered origin volume after the retention deadline, with an explicit owner
// confirmation specific to this origin and distinct from the restoration authorization (another
// `kind`). The active database path is always protected, and every refusal or outcome is audited.
export const discardIsolatedOrigin = async ({
  directory,
  originId,
  clock,
  activeTargetPath,
  confirmation,
  removeOrigin,
  simulate = false,
  expectedTree,
  audit,
  activeSystemIdentifier,
  durability = fsDurability,
}: DiscardOriginOptions): Promise<DiscardOriginResult> => {
  const state = readState(directory)
  const now = await readClock(clock)
  if (now === null) {
    if (!simulate) {
      appendAudit(directory, undatedRefusal(state, "origin.discard"), durability, audit)
    }
    return { discarded: false, reason: CLOCK_UNAVAILABLE }
  }
  const occurredAt = toUtcTimestamp(now) as UtcTimestamp
  const deny = (
    reason: string,
    extra: Partial<DatedOriginAuditEntry> = {}
  ): DiscardOriginResult => {
    if (simulate) return { discarded: false, reason }
    appendAudit(
      directory,
      {
        action: "origin.discard",
        // The registered one: the name that was asked for may be another, and is not repeated.
        originId: state.originId,
        target: state.targetPath,
        decision: "denied",
        reason,
        occurredAt,
        ...extra,
      },
      durability,
      audit
    )
    return { discarded: false, reason }
  }
  if (state.originId !== originId) return deny("origin_mismatch")
  if (state.discardedAt !== null) return deny("already_discarded")
  const confirmedAt = confirmation?.confirmedAt
  const unconfirmedSimulation = simulate && confirmation === undefined
  if (unconfirmedSimulation) {
    // Shows what would happen before the owner confirms it.
  } else if (
    !confirmation ||
    confirmation.kind !== "origin-discard" ||
    confirmation.originId !== state.originId ||
    typeof confirmation.owner !== "string" ||
    confirmation.owner.trim() === "" ||
    !validInstant(confirmation.confirmedAt)
  ) {
    if (!confirmation) return deny("confirmation_required")
    if (confirmation.kind !== "origin-discard") return deny("confirmation_kind_invalid")
    if (confirmation.originId !== state.originId) return deny("confirmation_origin_mismatch")
    return deny("confirmation_invalid")
  }
  if (confirmedAt !== undefined && Date.parse(confirmedAt) > now.getTime()) {
    return deny("confirmation_in_future", { confirmedAt })
  }
  if (now.getTime() < Date.parse(state.discardAfter)) {
    return deny("retention_period_not_elapsed", { confirmedAt })
  }
  if (typeof activeTargetPath !== "string" || activeTargetPath.trim() === "") {
    return deny("active_target_unavailable", { confirmedAt })
  }
  const active = resolve(activeTargetPath)
  if (!existsSync(active)) {
    return deny("active_target_unavailable", { confirmedAt })
  }
  const target = resolve(state.targetPath)
  const location = originLocation(state, target)
  const canonicalTarget = canonicalPath(target)
  if (pathsOverlap(active, target) || pathsOverlap(active, location.path)) {
    return deny("target_is_active_database", { confirmedAt })
  }
  if (
    target === sep ||
    target === resolve(directory) ||
    resolve(directory).startsWith(`${target}${sep}`) ||
    canonicalTarget === sep ||
    canonicalTarget === canonicalPath(directory) ||
    canonicalPath(directory).startsWith(`${canonicalTarget}${sep}`)
  ) {
    return deny("target_invalid", { confirmedAt })
  }
  const allow = (): DiscardOriginResult => {
    try {
      durability.syncDirectory(dirname(target))
    } catch {
      return deny("removal_not_durable", { confirmedAt })
    }
    const freshAuditEntry: DatedOriginAuditEntry = {
      action: "origin.discard",
      originId,
      target,
      decision: "allowed",
      confirmedAt,
      occurredAt,
      result: "removed",
    }
    let auditEntry = freshAuditEntry
    try {
      // The durable success audit is written before the terminal state: an audit failure leaves
      // discardedAt unset so a later confirmation records the missing success audit. A crash after
      // the audit and before writeState is resumed without appending a duplicate success entry.
      const previous = previousSuccessAudit(directory, originId, target)
      if (previous) {
        auditEntry = previous
      } else {
        appendAudit(directory, freshAuditEntry, durability)
      }
    } catch {
      return { discarded: false, reason: "audit_failed" }
    }
    const discardedAt = auditEntry.occurredAt ?? occurredAt
    try {
      writeState(
        directory,
        {
          ...state,
          removalStartedAt: null,
          quarantinePath: null,
          discardedAt,
        },
        durability
      )
    } catch {
      return { discarded: false, reason: "state_write_failed" }
    }
    audit?.(auditEntry)
    return { discarded: true }
  }
  const identity = recordedIdentity(state)
  let current = state
  const persist = (change: Partial<IsolatedOriginState>): void => {
    const next = { ...current, ...change }
    writeState(directory, next, durability)
    current = next
  }
  const failure = (
    reason: string,
    extra: Partial<DatedOriginAuditEntry> = {}
  ): DiscardOriginResult => {
    // A failed removal while the origin is still present must not leave removalStartedAt behind:
    // if it later disappears, that is target_missing, not a completed crash recovery.
    const { path, quarantined } = originLocation(current, target)
    if (quarantined || pathPresent(target)) {
      try {
        // A removal that started may have deleted entries of the directory verified just before.
        const present = directoryIdentity(path)
        const content =
          (current.removalStartedAt ?? null) !== null &&
          present?.dev === identity?.dev &&
          present?.ino === identity?.ino
            ? { targetFingerprint: present?.fingerprint }
            : {}
        persist({
          ...content,
          removalStartedAt: null,
          ...(quarantined ? {} : { quarantinePath: null }),
        })
      } catch {
        return deny("state_write_failed", { confirmedAt })
      }
    }
    return deny(reason, { confirmedAt, ...extra })
  }
  if (isSymlink(target)) {
    return deny("target_is_symlink", { confirmedAt })
  }
  if (canonicalTarget !== target || canonicalPath(location.path) !== location.path) {
    return deny("target_identity_mismatch", { confirmedAt })
  }
  if (location.ambiguous) {
    return deny("removal_state_incomplete", { confirmedAt })
  }
  const clusterRefusal = (path: string | null): string | null =>
    activeSystemIdentifier === undefined
      ? null
      : proveActiveCluster({
          activePath: active,
          targetPath: path,
          systemIdentifier: activeSystemIdentifier,
        })
  if (!pathPresent(location.path)) {
    if (expectedTree) return deny("target_changed", { confirmedAt })
    const removalStartedAt = state.removalStartedAt ?? null
    if (removalStartedAt !== null) {
      // Without a recorded identity nothing proves that what was removed was the origin.
      if (recordedInode(state) === null) {
        return deny("target_identity_unavailable", { confirmedAt })
      }
      if (!missingFromSameParent(state, target)) {
        return deny("removal_unproven", { confirmedAt })
      }
      const refusal = clusterRefusal(null)
      if (refusal !== null) return deny(refusal, { confirmedAt })
      // The prior attempt recorded removalStartedAt and the origin is verifiably absent: an
      // explicit confirmation newer than the removal instant completes and audits the crash.
      if (confirmedAt !== undefined && Date.parse(confirmedAt) <= Date.parse(removalStartedAt)) {
        return deny("confirmation_predates_removal", {
          confirmedAt,
        })
      }
      if (simulate) return SIMULATED
      return allow()
    }
    return deny("target_missing", { confirmedAt })
  }
  const refusalAt = (path: string): string | null =>
    isolationRefusal({
      targetPath: path,
      formerPath: target,
      activePath: active,
      stateDirectory: directory,
    }) ?? clusterRefusal(path)
  if (lstatSync(location.path).isDirectory()) {
    const refusal = refusalAt(location.path)
    if (refusal !== null) return deny(refusal, { confirmedAt })
  }
  if (identity === null) {
    return deny("target_identity_unavailable", { confirmedAt })
  }
  if (!identityMatches(state, location.path)) {
    return deny("target_identity_mismatch", { confirmedAt })
  }
  if (!removeOrigin && !canRemoveTree(location.path)) {
    return deny("target_not_removable", { confirmedAt })
  }
  if (simulate) return SIMULATED
  try {
    if (removeOrigin) {
      persist({ ...parentFields(target), removalStartedAt: occurredAt })
      removeOrigin(location.path)
    } else {
      const quarantinePath = location.quarantined
        ? location.path
        : join(dirname(target), `.portfolio-discard-${randomBytes(16).toString("hex")}`)
      // removalStartedAt only follows a verified quarantine: until then an absent origin was moved
      // by someone else and is never reported as removed.
      // One resumed under its private name keeps what an earlier attempt already proved.
      if (!location.quarantined) {
        persist({ ...parentFields(target), quarantinePath, removalStartedAt: null })
      }
      const removal = removeThroughQuarantine({
        targetPath: target,
        quarantinePath,
        identity,
        verify: (path) => {
          if (!identityMatches(state, path)) return "target_identity_mismatch"
          const refusal = refusalAt(path) ?? (canRemoveTree(path) ? null : "target_not_removable")
          if (refusal !== null || expectedTree === undefined) return refusal
          return canonicalJson(summarizeTree(path)) === canonicalJson(expectedTree)
            ? null
            : "target_changed"
        },
        onVerified: () => persist({ ...parentFields(target), removalStartedAt: occurredAt }),
      })
      if (!removal.removed) return failure(removal.refusal)
    }
    if (pathPresent(target) || pathPresent(location.path)) {
      return failure("removal_unverified", { result: "failed" })
    }
  } catch {
    return failure("removal_failed", { result: "failed" })
  }
  return allow()
}

// Audited recovery of the filesystem identity after the same active database and mount checks of the
// discard, which are repeated there. It covers a legacy state without identity ("origin-identity")
// and a device number that changed after a reboot or remount ("origin-identity-change"), where the
// inode must be the recorded one and the owner confirms the identity now on disk.
export const recoverLegacyOriginIdentity = async ({
  directory,
  originId,
  clock,
  activeTargetPath,
  confirmation,
  audit,
  simulate = false,
  expected,
  activeSystemIdentifier,
  durability = fsDurability,
}: RecoverOriginIdentityOptions): Promise<RecoverOriginIdentityResult> => {
  const state = readState(directory)
  const now = await readClock(clock)
  if (now === null) {
    if (!simulate) {
      appendAudit(directory, undatedRefusal(state, "origin.identity"), durability, audit)
    }
    return { recovered: false, reason: CLOCK_UNAVAILABLE }
  }
  const occurredAt = toUtcTimestamp(now) as UtcTimestamp
  const deny = (
    reason: string,
    extra: Partial<DatedOriginAuditEntry> = {}
  ): RecoverOriginIdentityResult => {
    if (simulate) return { recovered: false, reason }
    appendAudit(
      directory,
      {
        action: "origin.identity",
        // The registered one: the name that was asked for may be another, and is not repeated.
        originId: state.originId,
        target: state.targetPath,
        decision: "denied",
        reason,
        occurredAt,
        ...extra,
      },
      durability,
      audit
    )
    return { recovered: false, reason }
  }
  if (state.originId !== originId) return deny("origin_mismatch")
  if (state.discardedAt !== null) return deny("already_discarded")
  const recorded = recordedInode(state)
  const recordedAt = originLocation(state, resolve(state.targetPath)).path
  if (recorded !== null && (!pathPresent(recordedAt) || identityMatches(state, recordedAt))) {
    return deny("identity_already_recorded")
  }
  const requiredKind = recorded === null ? "origin-identity" : "origin-identity-change"
  if (
    !confirmation ||
    confirmation.kind !== requiredKind ||
    confirmation.originId !== state.originId ||
    typeof confirmation.owner !== "string" ||
    confirmation.owner.trim() === "" ||
    !validInstant(confirmation.confirmedAt)
  ) {
    if (!confirmation) return deny("confirmation_required")
    if (confirmation.kind !== requiredKind) return deny("confirmation_kind_invalid")
    if (confirmation.originId !== state.originId) return deny("confirmation_origin_mismatch")
    return deny("confirmation_invalid")
  }
  if (Date.parse(confirmation.confirmedAt) > now.getTime()) {
    return deny("confirmation_in_future", { confirmedAt: confirmation.confirmedAt })
  }
  if (typeof activeTargetPath !== "string" || activeTargetPath.trim() === "") {
    return deny("active_target_unavailable", { confirmedAt: confirmation.confirmedAt })
  }
  const active = resolve(activeTargetPath)
  if (!existsSync(active)) {
    return deny("active_target_unavailable", { confirmedAt: confirmation.confirmedAt })
  }
  const target = resolve(state.targetPath)
  const location = originLocation(state, target)
  const canonicalTarget = canonicalPath(target)
  if (pathsOverlap(active, target) || pathsOverlap(active, location.path)) {
    return deny("target_is_active_database", { confirmedAt: confirmation.confirmedAt })
  }
  if (
    target === sep ||
    target === resolve(directory) ||
    resolve(directory).startsWith(`${target}${sep}`) ||
    canonicalTarget === sep ||
    canonicalTarget === canonicalPath(directory) ||
    canonicalPath(directory).startsWith(`${canonicalTarget}${sep}`)
  ) {
    return deny("target_invalid", { confirmedAt: confirmation.confirmedAt })
  }
  if (
    isSymlink(target) ||
    canonicalTarget !== target ||
    canonicalPath(location.path) !== location.path
  ) {
    return deny("target_is_symlink", { confirmedAt: confirmation.confirmedAt })
  }
  if (location.ambiguous) {
    return deny("removal_state_incomplete", { confirmedAt: confirmation.confirmedAt })
  }
  if (!pathPresent(location.path)) {
    return deny("target_missing", { confirmedAt: confirmation.confirmedAt })
  }
  const refusal =
    isolationRefusal({
      targetPath: location.path,
      formerPath: target,
      activePath: active,
      stateDirectory: directory,
    }) ??
    (activeSystemIdentifier === undefined
      ? null
      : proveActiveCluster({
          activePath: active,
          targetPath: location.path,
          systemIdentifier: activeSystemIdentifier,
        }))
  if (refusal !== null) return deny(refusal, { confirmedAt: confirmation.confirmedAt })
  let identity: DirectoryIdentity | null
  try {
    identity = directoryIdentity(location.path)
  } catch {
    identity = null
  }
  if (identity === null) {
    return deny("target_identity_unavailable", { confirmedAt: confirmation.confirmedAt })
  }
  if (recorded !== null) {
    // Another inode, or the same one born at another time, is another directory: no confirmation
    // turns it into the registered origin.
    const complete = recordedIdentity(state)
    if (
      identity.ino !== recorded.ino ||
      (complete !== null && !sameDirectory(state, complete, identity, location.path))
    ) {
      return deny("target_identity_mismatch", { confirmedAt: confirmation.confirmedAt })
    }
    if (
      confirmation.kind !== "origin-identity-change" ||
      confirmation.targetDev !== identity.dev ||
      confirmation.targetIno !== identity.ino
    ) {
      return deny("confirmation_identity_mismatch", { confirmedAt: confirmation.confirmedAt })
    }
  }
  // The origin is present, so whatever an earlier attempt started did not finish: a later
  // disappearance must be target_missing.
  const nextState: IsolatedOriginState = {
    ...state,
    ...identityFields(identity),
    removalStartedAt: null,
    ...(state.quarantinePath && !location.quarantined ? { quarantinePath: null } : {}),
  }
  const auditEntry: DatedOriginAuditEntry = {
    action: "origin.identity",
    originId,
    target,
    decision: "allowed",
    ...(recorded === null
      ? {}
      : {
          reason:
            identity.dev === recorded.dev ? "identity_completed" : "filesystem_device_changed",
        }),
    confirmedAt: confirmation.confirmedAt,
    occurredAt,
    result: "identity-recorded",
  }
  if (simulate) return { recovered: true, state: nextState }
  if (expected !== undefined && !sameState(nextState, expected)) {
    return deny("target_changed", { confirmedAt: confirmation.confirmedAt })
  }
  try {
    appendAudit(directory, auditEntry, durability)
  } catch {
    return { recovered: false, reason: "audit_failed" }
  }
  try {
    writeState(directory, nextState, durability)
  } catch {
    return { recovered: false, reason: "state_write_failed" }
  }
  audit?.(auditEntry)
  return { recovered: true, state: nextState }
}

export const originStatePath = (directory: string): string => join(directory, STATE_FILE)
