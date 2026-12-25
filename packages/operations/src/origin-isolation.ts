import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, join, resolve, sep } from "node:path"

import { z } from "zod"

import { toUtcTimestamp, type Clock, type UtcTimestamp } from "./clock.ts"
import {
  canonicalPath,
  containsPath,
  directoryIdentity,
  inspectOriginIsolation,
  removeThroughQuarantine,
  type DirectoryIdentity,
  type OriginIsolation,
} from "./filesystem-isolation.ts"
import { utcTimestampSchema } from "./formats.ts"

const DAY_MS = 24 * 60 * 60 * 1000
export const DEFAULT_ORIGIN_RETENTION_DAYS = 7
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
  // Written before deleting the origin, cleared on a failed removal while the target remains. A
  // crash between the removal and the final state write stays distinguishable from a target that
  // vanished beforehand.
  removalStartedAt: utcTimestampSchema.nullable().optional(),
  // Private name given to the origin right before its removal, recorded before the rename so an
  // interrupted removal can always find the data again.
  quarantinePath: z.string().min(1).nullable().optional(),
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

export type OriginAuditEntry = {
  action: "origin.discard" | "origin.identity"
  originId: string
  target: string
  decision: "allowed" | "denied"
  reason?: string
  confirmedAt?: string
  occurredAt: string
  result?: "removed" | "failed" | "identity-recorded"
}

export type DiscardOriginResult = { discarded: true } | { discarded: false; reason: string }

export type RegisterOriginOptions = {
  directory: string
  originId: string
  targetPath: string
  activeTargetPath?: string
  clock: Clock
  retentionDays?: number
  switchedAt?: Date
}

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
  audit?: (entry: OriginAuditEntry) => void
}

export type RecoverOriginIdentityOptions = {
  directory: string
  originId: string
  clock: Clock
  activeTargetPath: string
  confirmation?: OriginIdentityConfirmation | OriginIdentityChangeConfirmation
  audit?: (entry: OriginAuditEntry) => void
}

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

const recordedIdentity = (state: IsolatedOriginState): DirectoryIdentity | null =>
  state.targetDev === undefined || state.targetIno === undefined
    ? null
    : { dev: state.targetDev, ino: state.targetIno }

const identityMatches = (state: IsolatedOriginState, target: string): boolean => {
  const recorded = recordedIdentity(state)
  try {
    const current = directoryIdentity(target)
    return (
      recorded !== null &&
      current !== null &&
      current.dev === recorded.dev &&
      current.ino === recorded.ino
    )
  } catch {
    return false
  }
}

const ISOLATION_REASONS: Record<Exclude<OriginIsolation, "isolated">, string> = {
  active: "target_is_active_database",
  state: "target_invalid",
  mount: "target_contains_mount",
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

const ensurePrivateDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
}

const privateStat = (path: string): void => {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("origin state is not a regular file")
  if ((stat.mode & 0o077) !== 0) throw new Error("origin state permissions are too broad")
}

const readState = (directory: string): IsolatedOriginState => {
  const path = join(directory, STATE_FILE)
  privateStat(path)
  return stateSchema.parse(JSON.parse(readFileSync(path, "utf8")))
}

const writeState = (directory: string, state: IsolatedOriginState): void => {
  ensurePrivateDirectory(directory)
  const temp = join(directory, `.origin-${randomBytes(6).toString("hex")}.tmp`)
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" })
  chmodSync(temp, 0o600)
  try {
    renameSync(temp, join(directory, STATE_FILE))
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

const appendAudit = (
  directory: string,
  entry: OriginAuditEntry,
  report?: (entry: OriginAuditEntry) => void
): void => {
  ensurePrivateDirectory(directory)
  const path = join(directory, AUDIT_FILE)
  let separator = ""
  if (existsSync(path)) {
    privateStat(path)
    // A partial write (for example, a full disk) leaves a fragment without its line break. The
    // fragment stays as evidence and the new entry starts on its own line.
    const bytes = readFileSync(path)
    if (bytes.length > 0 && bytes.at(-1) !== 0x0a) separator = "\n"
  }
  appendFileSync(path, `${separator}${JSON.stringify(entry)}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
  report?.(entry)
}

const previousSuccessAudit = (
  directory: string,
  originId: string,
  target: string
): OriginAuditEntry | null => {
  const path = join(directory, AUDIT_FILE)
  if (!existsSync(path)) return null
  privateStat(path)
  const lines = readFileSync(path, "utf8").trim().split("\n")
  let previous: OriginAuditEntry | null = null
  for (const line of lines) {
    if (line === "") continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof parsed !== "object" || parsed === null) continue
    const entry = parsed as Partial<OriginAuditEntry>
    if (
      entry.action === "origin.discard" &&
      entry.originId === originId &&
      entry.target === target &&
      entry.decision === "allowed" &&
      entry.result === "removed" &&
      validInstant(entry.occurredAt)
    ) {
      previous = entry as OriginAuditEntry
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
  if (isolation === "unverifiable") throw new Error("origin target isolation cannot be verified")
  ensurePrivateDirectory(options.directory)
  const existing = join(options.directory, STATE_FILE)
  if (existsSync(existing)) throw new Error("an isolated origin is already registered here")
  const switchedAt = options.switchedAt
    ? new Date(options.switchedAt.getTime())
    : await options.clock.now()
  if (Number.isNaN(switchedAt.getTime())) throw new Error("origin switch instant is invalid")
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
    targetDev: identity.dev,
    targetIno: identity.ino,
    removalStartedAt: null,
  }
  writeState(options.directory, state)
  return state
}

// The timer path: alerts when the deadline has passed, but never removes the origin.
export const checkIsolatedOriginExpiry = async ({
  directory,
  clock,
  alert,
}: CheckOriginExpiryOptions): Promise<{
  due: boolean
  discarded: boolean
  state: IsolatedOriginState
}> => {
  const state = readState(directory)
  if (state.discardedAt !== null) return { due: false, discarded: true, state }
  const now = await clock.now()
  if (now.getTime() < Date.parse(state.discardAfter)) {
    return { due: false, discarded: false, state }
  }
  const event: IsolatedOriginAlert = {
    code: "origin-isolation-expired",
    originId: state.originId,
    discardAfter: state.discardAfter,
  }
  if (alert) alert(event)
  else process.stderr.write(`origin-isolation: ${event.code} ${event.originId}\n`)
  return { due: true, discarded: false, state }
}

const validInstant = (value: unknown): value is string => {
  if (typeof value !== "string") return false
  const parsed = utcTimestampSchema.safeParse(value)
  return parsed.success && !Number.isNaN(Date.parse(value))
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
  audit,
}: DiscardOriginOptions): Promise<DiscardOriginResult> => {
  const state = readState(directory)
  const now = await clock.now()
  const occurredAt = toUtcTimestamp(now) as UtcTimestamp
  const deny = (reason: string, extra: Partial<OriginAuditEntry> = {}): DiscardOriginResult => {
    appendAudit(
      directory,
      {
        action: "origin.discard",
        originId,
        target: state.targetPath,
        decision: "denied",
        reason,
        occurredAt,
        ...extra,
      },
      audit
    )
    return { discarded: false, reason }
  }
  if (state.originId !== originId) return deny("origin_mismatch")
  if (state.discardedAt !== null) return deny("already_discarded")
  if (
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
  if (Date.parse(confirmation.confirmedAt) > now.getTime()) {
    return deny("confirmation_in_future", { confirmedAt: confirmation.confirmedAt })
  }
  if (now.getTime() < Date.parse(state.discardAfter)) {
    return deny("retention_period_not_elapsed", { confirmedAt: confirmation.confirmedAt })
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
  const allow = (): DiscardOriginResult => {
    const freshAuditEntry: OriginAuditEntry = {
      action: "origin.discard",
      originId,
      target,
      decision: "allowed",
      confirmedAt: confirmation.confirmedAt,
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
        appendAudit(directory, freshAuditEntry)
      }
    } catch {
      return { discarded: false, reason: "audit_failed" }
    }
    const discardedAt = auditEntry.occurredAt ?? occurredAt
    try {
      writeState(directory, {
        ...state,
        removalStartedAt: null,
        quarantinePath: null,
        discardedAt,
      })
    } catch {
      return { discarded: false, reason: "state_write_failed" }
    }
    audit?.(auditEntry)
    return { discarded: true }
  }
  let current = state
  const persist = (change: Partial<IsolatedOriginState>): void => {
    const next = { ...current, ...change }
    writeState(directory, next)
    current = next
  }
  const failure = (reason: string, extra: Partial<OriginAuditEntry> = {}): DiscardOriginResult => {
    // A failed removal while the origin is still present must not leave removalStartedAt behind:
    // if it later disappears, that is target_missing, not a completed crash recovery.
    const { quarantined } = originLocation(current, target)
    if (quarantined || pathPresent(target)) {
      try {
        persist({ removalStartedAt: null, ...(quarantined ? {} : { quarantinePath: null }) })
      } catch {
        return deny("state_write_failed", { confirmedAt: confirmation.confirmedAt })
      }
    }
    return deny(reason, { confirmedAt: confirmation.confirmedAt, ...extra })
  }
  if (isSymlink(target)) {
    return deny("target_is_symlink", { confirmedAt: confirmation.confirmedAt })
  }
  if (canonicalTarget !== target || canonicalPath(location.path) !== location.path) {
    return deny("target_identity_mismatch", { confirmedAt: confirmation.confirmedAt })
  }
  if (location.ambiguous) {
    return deny("removal_state_incomplete", { confirmedAt: confirmation.confirmedAt })
  }
  if (!pathPresent(location.path)) {
    const removalStartedAt = state.removalStartedAt ?? null
    if (removalStartedAt !== null) {
      // The prior attempt recorded removalStartedAt and the origin is verifiably absent: an
      // explicit confirmation newer than the removal instant completes and audits the crash.
      if (Date.parse(confirmation.confirmedAt) <= Date.parse(removalStartedAt)) {
        return deny("confirmation_predates_removal", {
          confirmedAt: confirmation.confirmedAt,
        })
      }
      return allow()
    }
    return deny("target_missing", { confirmedAt: confirmation.confirmedAt })
  }
  const refusalAt = (path: string): string | null =>
    isolationRefusal({
      targetPath: path,
      formerPath: target,
      activePath: active,
      stateDirectory: directory,
    })
  const identity = recordedIdentity(state)
  if (lstatSync(location.path).isDirectory()) {
    const refusal = refusalAt(location.path)
    if (refusal !== null) return deny(refusal, { confirmedAt: confirmation.confirmedAt })
  }
  if (identity === null) {
    return deny("target_identity_unavailable", { confirmedAt: confirmation.confirmedAt })
  }
  if (!identityMatches(state, location.path)) {
    return deny("target_identity_mismatch", { confirmedAt: confirmation.confirmedAt })
  }
  try {
    if (removeOrigin) {
      persist({ removalStartedAt: occurredAt })
      removeOrigin(location.path)
    } else {
      const quarantinePath = location.quarantined
        ? location.path
        : join(dirname(target), `.portfolio-discard-${randomBytes(16).toString("hex")}`)
      // removalStartedAt only follows a verified quarantine: until then an absent origin was moved
      // by someone else and is never reported as removed.
      persist({ quarantinePath, removalStartedAt: null })
      const removal = removeThroughQuarantine({
        targetPath: target,
        quarantinePath,
        identity,
        verify: (path) =>
          identityMatches(state, path) ? refusalAt(path) : "target_identity_mismatch",
        onVerified: () => persist({ removalStartedAt: occurredAt }),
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
}: RecoverOriginIdentityOptions): Promise<RecoverOriginIdentityResult> => {
  const state = readState(directory)
  const now = await clock.now()
  const occurredAt = toUtcTimestamp(now) as UtcTimestamp
  const deny = (
    reason: string,
    extra: Partial<OriginAuditEntry> = {}
  ): RecoverOriginIdentityResult => {
    appendAudit(
      directory,
      {
        action: "origin.identity",
        originId,
        target: state.targetPath,
        decision: "denied",
        reason,
        occurredAt,
        ...extra,
      },
      audit
    )
    return { recovered: false, reason }
  }
  if (state.originId !== originId) return deny("origin_mismatch")
  if (state.discardedAt !== null) return deny("already_discarded")
  const recorded = recordedIdentity(state)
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
  const refusal = isolationRefusal({
    targetPath: location.path,
    formerPath: target,
    activePath: active,
    stateDirectory: directory,
  })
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
    // Another inode is another directory: no confirmation turns it into the registered origin.
    if (identity.ino !== recorded.ino) {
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
    targetDev: identity.dev,
    targetIno: identity.ino,
    removalStartedAt: null,
    ...(state.quarantinePath && !location.quarantined ? { quarantinePath: null } : {}),
  }
  const auditEntry: OriginAuditEntry = {
    action: "origin.identity",
    originId,
    target,
    decision: "allowed",
    ...(recorded === null ? {} : { reason: "filesystem_device_changed" }),
    confirmedAt: confirmation.confirmedAt,
    occurredAt,
    result: "identity-recorded",
  }
  try {
    appendAudit(directory, auditEntry)
  } catch {
    return { recovered: false, reason: "audit_failed" }
  }
  try {
    writeState(directory, nextState)
  } catch {
    return { recovered: false, reason: "state_write_failed" }
  }
  audit?.(auditEntry)
  return { recovered: true, state: nextState }
}

export const originStatePath = (directory: string): string => join(directory, STATE_FILE)
