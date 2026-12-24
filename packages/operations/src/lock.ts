import { randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const LOCK_FILE = ".operation.lock"
const activeLocks = new Set<string>()

const ensurePrivateDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
}

const pidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export type OperationLock = {
  path: string
  release(): void
}

// Serializes local backup/retention jobs on one directory. A lock left by a dead process (for
// example after SIGKILL) is reclaimed; a lock held by a live process is an explicit refusal.
export const acquireOperationLock = (directory: string): OperationLock => {
  ensurePrivateDirectory(directory)
  const lockPath = join(directory, LOCK_FILE)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const token = randomBytes(8).toString("hex")
    try {
      writeFileSync(lockPath, `${process.pid}\n${token}\n`, { mode: 0o600, flag: "wx" })
      chmodSync(lockPath, 0o600)
      activeLocks.add(lockPath)
      let released = false
      return {
        path: lockPath,
        release: () => {
          if (released) return
          released = true
          activeLocks.delete(lockPath)
          try {
            const content = readFileSync(lockPath, "utf8")
            if (content.includes(token)) rmSync(lockPath, { force: true })
          } catch {
            // Already removed by cleanup.
          }
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      let content = ""
      try {
        content = readFileSync(lockPath, "utf8")
      } catch {
        continue
      }
      const pid = Number(content.split("\n")[0])
      if (pidAlive(pid)) throw new Error("another local backup operation is already running")
      rmSync(lockPath, { force: true })
    }
  }
  throw new Error("could not acquire the local backup operation lock")
}

// Synchronous cleanup for signal handlers: drops every lock held by this process.
export const releaseActiveOperationLocks = (): void => {
  for (const lockPath of [...activeLocks]) {
    activeLocks.delete(lockPath)
    try {
      rmSync(lockPath, { force: true })
    } catch {
      // Already gone.
    }
  }
}
