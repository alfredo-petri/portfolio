import { closeSync, fsyncSync, openSync } from "node:fs"

export type Durability = {
  syncFile(path: string): void
  syncDirectory(path: string): void
}

const syncPath = (path: string): void => {
  const fd = openSync(path, "r")
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

// Real filesystem durability: file contents and directory entries are flushed before the
// pre-migration gate may run the migration or publish the manifest.
export const fsDurability: Durability = {
  syncFile: syncPath,
  syncDirectory: syncPath,
}
