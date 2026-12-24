import { randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import net from "node:net"
import { hostname } from "node:os"
import { join } from "node:path"

import { fsDurability, type Durability } from "./durability.ts"

const LOCK_DIR = ".operation.lock"
const RECLAIM_DIR = ".operation.reclaim"
const OWNER_FILE = "owner.json"
const SOCKET_FILE = "holder.sock"
const INIT_GRACE_MS = 1_500
const CONNECT_TIMEOUT_MS = 250
const activeLocks = new Map<string, () => void>()

const ensurePrivateDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
}

const pidNamespace = (): string => {
  try {
    return readlinkSync("/proc/self/ns/pid")
  } catch {
    return "unknown-namespace"
  }
}

const processStart = (): string | null => {
  try {
    const stat = readFileSync("/proc/self/stat", "utf8")
    const afterCommand = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    return afterCommand[19] ?? null
  } catch {
    return null
  }
}

export type OperationLockOwner = {
  version: 2
  token: string
  pid: number
  hostname: string
  namespace: string
  processStart: string | null
  startedAt: string
}

export type OperationLock = {
  path: string
  owner: OperationLockOwner
  release(): void
}

// Fixed lock failures that CLIs may echo without exposing paths, SQL or credentials.
const SAFE_LOCK_FAILURE_PREFIXES = [
  "another local backup operation is already running",
  "could not acquire the local backup operation lock",
  "local backup lock ",
  "local backup operation is not safe to start: ",
] as const

export const describeOperationLockFailure = (error: unknown): string | null => {
  if (!(error instanceof Error)) return null
  return SAFE_LOCK_FAILURE_PREFIXES.some((prefix) => error.message.startsWith(prefix))
    ? error.message
    : null
}

const writeOwnerAtomically = (
  lockDir: string,
  owner: OperationLockOwner,
  durability: Durability
): void => {
  const temp = join(lockDir, `${OWNER_FILE}.${owner.token}.tmp`)
  writeFileSync(temp, JSON.stringify(owner), { mode: 0o600, flag: "wx" })
  chmodSync(temp, 0o600)
  durability.syncFile(temp)
  renameSync(temp, join(lockDir, OWNER_FILE))
  durability.syncDirectory(lockDir)
}

// Unix socket paths have a short kernel limit. Opening the lock directory and using the short
// /proc/self/fd/<fd>/holder.sock reference keeps the shared-volume socket usable from deep paths,
// other containers and the host on Linux.
const socketReference = (
  lockDir: string
): { path: string; close: () => void } | { absent: true } => {
  if (!existsSync("/proc/self/fd")) return { absent: true }
  try {
    const fd = openSync(lockDir, "r")
    return {
      path: `/proc/self/fd/${fd}/${SOCKET_FILE}`,
      close: () => {
        try {
          closeSync(fd)
        } catch {
          // already closed
        }
      },
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { absent: true }
    throw error
  }
}

type ProbeResult =
  | { state: "connected" }
  | { state: "refused" }
  | { state: "absent" }
  | { state: "indeterminate" }

// Only ECONNREFUSED proves that no holder is listening. A timeout, EACCES or any other error is
// inconclusive and must refuse the operation, never reclaim the lock.
const probeSocket = (lockDir: string): Promise<ProbeResult> =>
  new Promise((resolve) => {
    let finished = false
    let reference: Exclude<ReturnType<typeof socketReference>, { absent: true }>
    try {
      const opened = socketReference(lockDir)
      if ("absent" in opened) {
        resolve({ state: "absent" })
        return
      }
      reference = opened
    } catch {
      resolve({ state: "indeterminate" })
      return
    }
    const socket = net.connect({ path: reference.path })
    const finish = (result: ProbeResult) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      socket.destroy()
      reference.close()
      resolve(result)
    }
    const timer = setTimeout(() => finish({ state: "indeterminate" }), CONNECT_TIMEOUT_MS)
    timer.unref()
    socket.once("connect", () => finish({ state: "connected" }))
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") finish({ state: "refused" })
      else if (error.code === "ENOENT") finish({ state: "absent" })
      else finish({ state: "indeterminate" })
    })
  })

type OwnerRead =
  | { kind: "ok"; token: string }
  | { kind: "missing" }
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "error" }

const readOwner = (ownerPath: string): OwnerRead => {
  let stat
  try {
    stat = lstatSync(ownerPath, { throwIfNoEntry: false })
  } catch {
    return { kind: "error" }
  }
  if (stat === undefined) return { kind: "missing" }
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    return { kind: "invalid" }
  }
  let text: string
  try {
    text = readFileSync(ownerPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" }
    return { kind: "error" }
  }
  if (text.trim() === "") return { kind: "empty" }
  try {
    const parsed = JSON.parse(text) as { token?: unknown }
    return typeof parsed.token === "string" && parsed.token
      ? { kind: "ok", token: parsed.token }
      : { kind: "invalid" }
  } catch {
    return { kind: "invalid" }
  }
}

type ExistingState =
  | { state: "absent" }
  | { state: "initializing" }
  | { state: "active" }
  | { state: "indeterminate"; reason: string }
  | { state: "abandoned"; identity: string; token: string | null }

const statIdentity = (stat: { ino: number; ctimeMs: number }): string =>
  `${stat.ino}:${stat.ctimeMs}`

const inspectOwnerless = async (
  lockDir: string,
  stat: { ino: number; ctimeMs: number }
): Promise<ExistingState> => {
  let socketStat
  try {
    socketStat = lstatSync(join(lockDir, SOCKET_FILE), { throwIfNoEntry: false })
  } catch {
    return { state: "indeterminate", reason: "local backup lock socket is not readable" }
  }
  if (socketStat === undefined) {
    // An old lock with no owner and no socket cannot have a listener; safe to reclaim.
    return { state: "abandoned", identity: statIdentity(stat), token: null }
  }
  if (!socketStat.isSocket() || socketStat.isSymbolicLink()) {
    return { state: "indeterminate", reason: "local backup lock socket is invalid" }
  }
  const probe = await probeSocket(lockDir)
  if (probe.state === "connected") return { state: "active" }
  if (probe.state === "absent") return { state: "absent" }
  if (probe.state === "refused") {
    return { state: "abandoned", identity: statIdentity(stat), token: null }
  }
  return { state: "indeterminate", reason: "local backup lock liveness is inconclusive" }
}

const inspectExisting = async (lockDir: string): Promise<ExistingState> => {
  let stat
  try {
    stat = lstatSync(lockDir, { throwIfNoEntry: false })
  } catch {
    return { state: "indeterminate", reason: "local backup lock directory is not readable" }
  }
  if (stat === undefined) return { state: "absent" }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return { state: "indeterminate", reason: "local backup lock path is not a directory" }
  }
  const owner = readOwner(join(lockDir, OWNER_FILE))
  if (owner.kind === "error") {
    return { state: "indeterminate", reason: "local backup lock owner cannot be verified" }
  }
  if (owner.kind === "missing") {
    if (Date.now() - stat.mtimeMs < INIT_GRACE_MS) return { state: "initializing" }
    return inspectOwnerless(lockDir, stat)
  }
  if (owner.kind === "empty" || owner.kind === "invalid") {
    return inspectOwnerless(lockDir, stat)
  }
  let socketStat
  try {
    socketStat = lstatSync(join(lockDir, SOCKET_FILE), { throwIfNoEntry: false })
  } catch {
    return { state: "indeterminate", reason: "local backup lock socket is not readable" }
  }
  if (socketStat === undefined) return { state: "absent" }
  if (!socketStat.isSocket() || socketStat.isSymbolicLink()) {
    return { state: "indeterminate", reason: "local backup lock socket is invalid" }
  }
  const probe = await probeSocket(lockDir)
  if (probe.state === "connected") return { state: "active" }
  if (probe.state === "absent") return { state: "absent" }
  if (probe.state === "refused") {
    return { state: "abandoned", identity: statIdentity(stat), token: owner.token }
  }
  return { state: "indeterminate", reason: "local backup lock liveness is inconclusive" }
}

const acquireReclaim = (directory: string): boolean => {
  const reclaimDir = join(directory, RECLAIM_DIR)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(reclaimDir, { mode: 0o700 })
      chmodSync(reclaimDir, 0o700)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      let stale = false
      try {
        const stat = lstatSync(reclaimDir, { throwIfNoEntry: false })
        if (stat === undefined) continue
        stale = Date.now() - stat.mtimeMs > 5_000
      } catch {
        return false
      }
      if (!stale) return false
      rmSync(reclaimDir, { recursive: true, force: true })
    }
  }
  return false
}

const reclaimStaleLock = (
  directory: string,
  lockDir: string,
  expected: { identity: string; token: string | null }
): void => {
  let current
  try {
    current = lstatSync(lockDir, { throwIfNoEntry: false })
  } catch {
    return
  }
  if (current === undefined) return
  if (statIdentity(current) !== expected.identity) {
    throw new Error("local backup lock changed while reclaiming it")
  }
  const owner = readOwner(join(lockDir, OWNER_FILE))
  const matchesOwner =
    expected.token === null
      ? owner.kind === "missing" || owner.kind === "empty" || owner.kind === "invalid"
      : owner.kind === "ok" && owner.token === expected.token
  if (!matchesOwner) throw new Error("local backup lock owner changed while reclaiming it")
  const trash = join(directory, `.operation.lock.stale-${randomBytes(8).toString("hex")}`)
  try {
    renameSync(lockDir, trash)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  const movedOwner = readOwner(join(trash, OWNER_FILE))
  const movedMatches =
    expected.token === null
      ? movedOwner.kind === "missing" ||
        movedOwner.kind === "empty" ||
        movedOwner.kind === "invalid"
      : movedOwner.kind === "ok" && movedOwner.token === expected.token
  if (!movedMatches) {
    try {
      renameSync(trash, lockDir)
    } catch {
      // Left for the next cycle; do not delete a lock we could not prove ours to reclaim.
    }
    throw new Error("local backup lock owner changed while reclaiming it")
  }
  rmSync(trash, { recursive: true, force: true })
}

const refusal = (state: Extract<ExistingState, { state: "indeterminate" }>): Error =>
  new Error(`local backup operation is not safe to start: ${state.reason}`)

// Serializes local backup/retention jobs on one directory even across containers and the host.
// The lock directory is created atomically; the owner file is written atomically and the holder
// listens on a Unix socket for liveness. Only ECONNREFUSED proves abandonment; reclaim is
// serialized and verifies the lock identity and owner token before moving it aside.
export const acquireOperationLock = async (
  directory: string,
  durability: Durability = fsDurability
): Promise<OperationLock> => {
  ensurePrivateDirectory(directory)
  const lockDir = join(directory, LOCK_DIR)
  const deadline = Date.now() + 5_000
  for (;;) {
    try {
      mkdirSync(lockDir, { mode: 0o700 })
      chmodSync(lockDir, 0o700)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const status = await inspectExisting(lockDir)
      if (status.state === "active") {
        throw new Error("another local backup operation is already running")
      }
      if (status.state === "indeterminate") throw refusal(status)
      if (status.state === "absent") {
        if (Date.now() > deadline)
          throw new Error("could not acquire the local backup operation lock")
        await new Promise((resolve) => setTimeout(resolve, 10))
        continue
      }
      if (status.state === "initializing") {
        if (Date.now() > deadline)
          throw new Error("could not acquire the local backup operation lock")
        await new Promise((resolve) => setTimeout(resolve, 20))
        continue
      }
      if (!acquireReclaim(directory)) {
        if (Date.now() > deadline)
          throw new Error("could not acquire the local backup operation lock")
        await new Promise((resolve) => setTimeout(resolve, 20))
        continue
      }
      try {
        const confirmed = await inspectExisting(lockDir)
        if (confirmed.state === "active") {
          throw new Error("another local backup operation is already running")
        }
        if (confirmed.state === "indeterminate") throw refusal(confirmed)
        if (confirmed.state === "abandoned") {
          if (confirmed.identity !== status.identity || confirmed.token !== status.token) {
            throw new Error("local backup lock changed while reclaiming it")
          }
          reclaimStaleLock(directory, lockDir, confirmed)
        }
      } finally {
        rmSync(join(directory, RECLAIM_DIR), { recursive: true, force: true })
      }
      if (Date.now() > deadline)
        throw new Error("could not acquire the local backup operation lock")
      continue
    }

    const token = randomBytes(16).toString("hex")
    const server = net.createServer((socket) => {
      socket.end()
    })
    try {
      const reference = socketReference(lockDir)
      if ("absent" in reference) throw new Error("local backup lock socket is unavailable")
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error) => reject(error)
          server.once("error", onError)
          server.listen(reference.path, () => {
            server.off("error", onError)
            resolve()
          })
        })
      } finally {
        reference.close()
      }
      server.unref()
      const owner: OperationLockOwner = {
        version: 2,
        token,
        pid: process.pid,
        hostname: hostname(),
        namespace: pidNamespace(),
        processStart: processStart(),
        startedAt: new Date().toISOString(),
      }
      writeOwnerAtomically(lockDir, owner, durability)
      let released = false
      const release = () => {
        if (released) return
        released = true
        activeLocks.delete(token)
        const trash = join(directory, `.operation.lock.released-${token}`)
        let moved = false
        try {
          // Remove only the lock carrying our token, and rename the path away while the socket is
          // still listening: closing first would expose ECONNREFUSED while the old directory is
          // still present, letting a contender reclaim and create a new lock before our rename.
          const currentOwner = readOwner(join(lockDir, OWNER_FILE))
          if (currentOwner.kind === "ok" && currentOwner.token === token) {
            try {
              renameSync(lockDir, trash)
              moved = true
            } catch {
              // Another cleanup or a missing path: never remove by path without a token match.
            }
          }
        } finally {
          if (moved) {
            try {
              durability.syncDirectory(directory)
            } catch {
              // Lock removal durability is best-effort; the content is already gone.
            }
          }
          try {
            server.close()
          } catch {
            // already closed
          }
          if (moved) rmSync(trash, { recursive: true, force: true })
        }
      }
      activeLocks.set(token, release)
      return { path: lockDir, owner, release }
    } catch (error) {
      // Move the failed attempt away before closing its listener, just like release(), so a
      // contender that observes ECONNREFUSED can never have its new lock removed here.
      const trash = join(directory, `.operation.lock.failed-${randomBytes(8).toString("hex")}`)
      let moved = false
      try {
        renameSync(lockDir, trash)
        moved = true
      } catch {
        // Nothing to remove if the directory is already gone.
      }
      try {
        server.close()
      } catch {
        // ignore
      }
      if (moved) rmSync(trash, { recursive: true, force: true })
      throw error
    }
  }
}

// Synchronous cleanup for forced signal handlers: drops every lock held by this process.
export const releaseActiveOperationLocks = (): void => {
  for (const release of [...activeLocks.values()]) release()
}
