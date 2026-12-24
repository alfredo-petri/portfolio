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
import { isAbsolute, join, relative } from "node:path"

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
    const link = readlinkSync("/proc/self/ns/pid")
    return link
  } catch {
    return "unknown-namespace"
  }
}

const processStart = (): string | null => {
  try {
    const stat = readFileSync("/proc/self/stat", "utf8")
    const afterCommand = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    // Field 22 of /proc/<pid>/stat is the process start time; field 3 is index 0 here.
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

const writeOwnerAtomically = (lockDir: string, owner: OperationLockOwner): void => {
  const temp = join(lockDir, `${OWNER_FILE}.${owner.token}.tmp`)
  writeFileSync(temp, JSON.stringify(owner), { mode: 0o600, flag: "wx" })
  chmodSync(temp, 0o600)
  renameSync(temp, join(lockDir, OWNER_FILE))
}

// Unix socket paths have a short kernel limit. Opening the lock directory and using the short
// /proc/self/fd/<fd>/holder.sock reference keeps the shared-volume socket usable from deep paths,
// other containers and the host on Linux.
const socketReference = (lockDir: string): { path: string; close: () => void } => {
  if (existsSync("/proc/self/fd")) {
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
  }
  return { path: join(lockDir, SOCKET_FILE), close: () => undefined }
}

const canConnect = (lockDir: string): Promise<boolean> =>
  new Promise((resolve) => {
    let finished = false
    let reference: ReturnType<typeof socketReference>
    try {
      reference = socketReference(lockDir)
    } catch {
      resolve(false)
      return
    }
    const socket = net.connect({ path: reference.path })
    const finish = (value: boolean) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      socket.destroy()
      reference.close()
      resolve(value)
    }
    const timer = setTimeout(() => finish(false), CONNECT_TIMEOUT_MS)
    timer.unref()
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
  })

// Liveness is proven by connecting to the holder's Unix socket on the shared backup volume.
// This works across PID namespaces (containers where the job is PID 1) and on the host, where the
// PID alone would mean systemd; no kill(pid, 0) decision is made from PID metadata.
const inspectExisting = async (lockDir: string): Promise<"active" | "stale" | "initializing"> => {
  let stat
  try {
    stat = lstatSync(lockDir)
  } catch {
    return "stale"
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    // Legacy lock file from older versions or a corrupt path: safe to reclaim atomically.
    return "stale"
  }
  const ownerPath = join(lockDir, OWNER_FILE)
  const socketPath = join(lockDir, SOCKET_FILE)
  if (!existsSync(ownerPath)) {
    // A contender can observe the directory between its atomic creation and the owner write.
    return Date.now() - stat.mtimeMs < INIT_GRACE_MS ? "initializing" : "stale"
  }
  if (!existsSync(socketPath)) {
    // Owners are written only after the socket is listening, so this is a dead or corrupt lock.
    return "stale"
  }
  return (await canConnect(lockDir)) ? "active" : "stale"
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
        const stat = lstatSync(reclaimDir)
        stale = Date.now() - stat.mtimeMs > 5_000
      } catch {
        continue
      }
      if (!stale) return false
      rmSync(reclaimDir, { recursive: true, force: true })
    }
  }
  return false
}

const reclaimStaleLock = (directory: string, lockDir: string): void => {
  const trash = join(directory, `.operation.lock.stale-${randomBytes(8).toString("hex")}`)
  try {
    renameSync(lockDir, trash)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  rmSync(trash, { recursive: true, force: true })
}

// Serializes local backup/retention jobs on one directory even across containers and the host.
// The lock directory is created atomically; the owner file is written atomically and the holder
// listens on a Unix socket for liveness. A stale lock is reclaimed by an atomic rename so two
// recoverers cannot remove each other's newly acquired lock.
export const acquireOperationLock = async (directory: string): Promise<OperationLock> => {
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
      if (status === "active") {
        throw new Error("another local backup operation is already running")
      }
      if (status === "initializing") {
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
        if (confirmed === "active") {
          throw new Error("another local backup operation is already running")
        }
        if (confirmed === "stale") reclaimStaleLock(directory, lockDir)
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
      writeOwnerAtomically(lockDir, owner)
      let released = false
      const release = () => {
        if (released) return
        released = true
        activeLocks.delete(token)
        try {
          server.close()
        } catch {
          // already closed
        }
        rmSync(lockDir, { recursive: true, force: true })
      }
      activeLocks.set(token, release)
      return { path: lockDir, owner, release }
    } catch (error) {
      try {
        server.close()
      } catch {
        // ignore
      }
      rmSync(lockDir, { recursive: true, force: true })
      throw error
    }
  }
}

// Synchronous cleanup for forced signal handlers: drops every lock held by this process.
export const releaseActiveOperationLocks = (): void => {
  for (const release of [...activeLocks.values()]) release()
}
