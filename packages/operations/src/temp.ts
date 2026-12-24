import { chmodSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { join } from "node:path"

const PREFIX_PATTERN = /^[A-Za-z0-9._-]+$/

const ensurePrivateDirectory = (path: string): void => {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  chmodSync(path, 0o700)
}

const activeDirectories = new Set<string>()

const removePath = (path: string): void => {
  activeDirectories.delete(path)
  rmSync(path, { recursive: true, force: true })
}

// Synchronous cleanup for signal handlers: only directories created by this process are removed.
export const cleanupActiveTempDirectories = (): void => {
  for (const directory of [...activeDirectories]) removePath(directory)
}

// Removes directories left by an interrupted run of this job, before starting a new one. Only
// entries with our prefix are touched: anything else in the root belongs to someone else.
export const scanResiduals = (root: string, prefix: string): string[] => {
  if (!PREFIX_PATTERN.test(prefix) || prefix.includes("..")) {
    throw new Error("temporary directory prefix is invalid")
  }
  ensurePrivateDirectory(root)
  const removed: string[] = []
  for (const entry of readdirSync(root)) {
    if (!entry.startsWith(prefix)) continue
    removePath(join(root, entry))
    removed.push(entry)
  }
  return removed
}

export const createTempDirectory = (root: string, prefix: string): string => {
  if (!PREFIX_PATTERN.test(prefix) || prefix.includes("..")) {
    throw new Error("temporary directory prefix is invalid")
  }
  ensurePrivateDirectory(root)
  for (;;) {
    const dir = join(root, `${prefix}${randomBytes(8).toString("hex")}`)
    try {
      mkdirSync(dir, { mode: 0o700 })
      chmodSync(dir, 0o700)
      activeDirectories.add(dir)
      return dir
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
  }
}

export type TempDirectoryOptions = {
  root: string
  prefix: string
}

export const withTempDirectory = async <T>(
  options: TempDirectoryOptions,
  work: (directory: string) => T | Promise<T>
): Promise<T> => {
  scanResiduals(options.root, options.prefix)
  const directory = createTempDirectory(options.root, options.prefix)
  try {
    return await work(directory)
  } finally {
    removePath(directory)
  }
}
