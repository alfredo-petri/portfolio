import { statfsSync } from "node:fs"
import { dirname } from "node:path"

import { pathExists } from "./path-exists.ts"

const TMPFS_MAGIC = 0x01021994
const RAMFS_MAGIC = 0x858458f6

// Whether a directory lives in memory, so that a clear dump left by SIGKILL never reaches a disk.
export const isMemoryBacked = (path: string): boolean => {
  try {
    // A directory that does not exist yet will live in the filesystem of its parent.
    let existing = path
    while (!pathExists(existing) && dirname(existing) !== existing) existing = dirname(existing)
    const { type } = statfsSync(existing)
    return type === TMPFS_MAGIC || type === RAMFS_MAGIC
  } catch {
    return false
  }
}
