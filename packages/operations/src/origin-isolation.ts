import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"

import { z } from "zod"

import { toUtcTimestamp, type Clock, type UtcTimestamp } from "./clock.ts"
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
  removeOrigin?: (targetPath: string) => void
  audit?: (entry: OriginAuditEntry) => void
}

export type RecoverOriginIdentityOptions = {
  directory: string
  originId: string
  clock: Clock
  activeTargetPath: string
  confirmation?: OriginIdentityConfirmation
  audit?: (entry: OriginAuditEntry) => void
}

export type RecoverOriginIdentityResult =
  | { recovered: true; state: IsolatedOriginState }
  | { recovered: false; reason: string }

// Resolves symlinks and aliases through the deepest existing ancestor, so a path that does not
// exist yet still compares against the real active database directory.
const canonicalPath = (path: string): string => {
  let current = resolve(path)
  const missing: string[] = []
  for (;;) {
    try {
      const real = realpathSync(current)
      return missing.length === 0 ? real : join(real, ...missing.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(path)
      missing.push(basename(current))
      current = parent
    }
  }
}

const containsPath = (parent: string, child: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`)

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

const targetIdentity = (path: string): { dev: string; ino: string } => {
  const stat = lstatSync(path, { bigint: true })
  return { dev: stat.dev.toString(), ino: stat.ino.toString() }
}

const identityMatches = (state: IsolatedOriginState, target: string): boolean => {
  try {
    const stat = lstatSync(target, { bigint: true })
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false
    if (state.targetDev === undefined || state.targetIno === undefined) return false
    return stat.dev.toString() === state.targetDev && stat.ino.toString() === state.targetIno
  } catch {
    return false
  }
}

const identityKey = (stat: { dev: bigint; ino: bigint }): string =>
  `${stat.dev.toString()}:${stat.ino.toString()}`

const activeIdentityKeys = (activePath: string): Set<string> => {
  const keys = new Set<string>()
  const walk = (start: string): void => {
    let current = resolve(start)
    for (;;) {
      try {
        const stat = lstatSync(current, { bigint: true })
        if (stat.isDirectory()) keys.add(identityKey(stat))
      } catch {
        // Missing ancestors do not contribute identities.
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  walk(activePath)
  walk(canonicalPath(activePath))
  return keys
}

const sharesIdentityWithActive = (targetPath: string, activePath: string): boolean => {
  if (!pathPresent(targetPath)) return false
  let targetStat
  try {
    targetStat = lstatSync(targetPath, { bigint: true })
  } catch {
    return false
  }
  if (!targetStat.isDirectory() || targetStat.isSymbolicLink()) return false
  return activeIdentityKeys(activePath).has(identityKey(targetStat))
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
  if (existsSync(path)) privateStat(path)
  appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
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
  if (
    options.activeTargetPath !== undefined &&
    sharesIdentityWithActive(targetPath, options.activeTargetPath)
  ) {
    throw new Error("origin target is the active database")
  }
  ensurePrivateDirectory(options.directory)
  const existing = join(options.directory, STATE_FILE)
  if (existsSync(existing)) throw new Error("an isolated origin is already registered here")
  const switchedAt = options.switchedAt
    ? new Date(options.switchedAt.getTime())
    : await options.clock.now()
  if (Number.isNaN(switchedAt.getTime())) throw new Error("origin switch instant is invalid")
  const discardAfter = new Date(switchedAt.getTime() + retentionDays * DAY_MS)
  const identity = targetIdentity(targetPath)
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
  const canonicalTarget = canonicalPath(target)
  if (pathsOverlap(active, target)) {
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
  if (sharesIdentityWithActive(target, active)) {
    return deny("target_is_active_database", { confirmedAt: confirmation.confirmedAt })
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
      writeState(directory, { ...state, removalStartedAt: null, discardedAt })
    } catch {
      return { discarded: false, reason: "state_write_failed" }
    }
    audit?.(auditEntry)
    return { discarded: true }
  }
  const failure = (reason: string, extra: Partial<OriginAuditEntry> = {}): DiscardOriginResult => {
    // A failed removal while the target is still present must not leave removalStartedAt behind:
    // if the target later disappears, that is target_missing, not a completed crash recovery.
    if (pathPresent(target)) {
      try {
        writeState(directory, { ...state, removalStartedAt: null })
      } catch {
        return deny("state_write_failed", { confirmedAt: confirmation.confirmedAt })
      }
    }
    return deny(reason, { confirmedAt: confirmation.confirmedAt, ...extra })
  }
  if (isSymlink(target)) {
    return deny("target_is_symlink", { confirmedAt: confirmation.confirmedAt })
  }
  if (canonicalTarget !== target) {
    return deny("target_identity_mismatch", { confirmedAt: confirmation.confirmedAt })
  }
  if (!pathPresent(target)) {
    const removalStartedAt = state.removalStartedAt ?? null
    if (removalStartedAt !== null && !pathPresent(canonicalTarget)) {
      // The prior attempt recorded removalStartedAt and the origin is verifiably absent: an
      // explicit confirmation newer than the removal instant completes and audits the crash.
      if (Date.parse(confirmation.confirmedAt) <= Date.parse(removalStartedAt)) {
        return deny("confirmation_predates_removal", {
          confirmedAt: confirmation.confirmedAt,
        })
      }
      return allow()
    }
    return deny(removalStartedAt !== null ? "removal_state_incomplete" : "target_missing", {
      confirmedAt: confirmation.confirmedAt,
    })
  }
  if (state.targetDev === undefined || state.targetIno === undefined) {
    return deny("target_identity_unavailable", { confirmedAt: confirmation.confirmedAt })
  }
  if (!identityMatches(state, target)) {
    return deny("target_identity_mismatch", { confirmedAt: confirmation.confirmedAt })
  }
  try {
    writeState(directory, { ...state, removalStartedAt: occurredAt })
    if (removeOrigin) removeOrigin(target)
    else rmSync(target, { recursive: true, force: true })
    if (pathPresent(target) || pathPresent(canonicalTarget)) {
      return failure("removal_unverified", { result: "failed" })
    }
  } catch {
    return failure("removal_failed", { result: "failed" })
  }
  return allow()
}

// Audited recovery for a legacy state file written before filesystem identity fields existed:
// a new explicit owner confirmation records the current target dev/ino only after the same active
// database and alias checks. It never bypasses identity validation at discard time.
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
  if (state.targetDev !== undefined && state.targetIno !== undefined) {
    return deny("identity_already_recorded")
  }
  if (
    !confirmation ||
    confirmation.kind !== "origin-identity" ||
    confirmation.originId !== state.originId ||
    typeof confirmation.owner !== "string" ||
    confirmation.owner.trim() === "" ||
    !validInstant(confirmation.confirmedAt)
  ) {
    if (!confirmation) return deny("confirmation_required")
    if (confirmation.kind !== "origin-identity") return deny("confirmation_kind_invalid")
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
  const canonicalTarget = canonicalPath(target)
  if (pathsOverlap(active, target)) {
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
  if (isSymlink(target) || canonicalTarget !== target) {
    return deny("target_is_symlink", { confirmedAt: confirmation.confirmedAt })
  }
  if (!pathPresent(target)) {
    return deny("target_missing", { confirmedAt: confirmation.confirmedAt })
  }
  if (sharesIdentityWithActive(target, active)) {
    return deny("target_is_active_database", { confirmedAt: confirmation.confirmedAt })
  }
  let identity
  try {
    identity = targetIdentity(target)
  } catch {
    return deny("target_identity_unavailable", { confirmedAt: confirmation.confirmedAt })
  }
  const nextState: IsolatedOriginState = {
    ...state,
    targetDev: identity.dev,
    targetIno: identity.ino,
  }
  const auditEntry: OriginAuditEntry = {
    action: "origin.identity",
    originId,
    target,
    decision: "allowed",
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
