import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import type { Durability } from "./durability.ts"
import { pathExists } from "./path-exists.ts"

export const ensurePrivateDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
}

export const assertPrivateFile = (path: string, label: string): void => {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label} is not a regular file`)
  if ((stat.mode & 0o077) !== 0) throw new Error(`${label} permissions are too broad`)
}

// Replaces a private file and flushes it to disk before returning: after a power loss, an effect
// that followed must never be found without the state that announced it.
export const writePrivateFile = (
  directory: string,
  name: string,
  content: string | Uint8Array,
  durability: Durability
): void => {
  ensurePrivateDirectory(directory)
  const temp = join(directory, `.${name}-${randomBytes(6).toString("hex")}.tmp`)
  writeFileSync(temp, content, { mode: 0o600, flag: "wx" })
  chmodSync(temp, 0o600)
  try {
    durability.syncFile(temp)
    renameSync(temp, join(directory, name))
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  durability.syncDirectory(directory)
}

export const writePrivateJson = (
  directory: string,
  name: string,
  value: unknown,
  durability: Durability
): void => writePrivateFile(directory, name, JSON.stringify(value), durability)

export const appendPrivateLine = (
  directory: string,
  name: string,
  value: unknown,
  durability: Durability
): void => {
  ensurePrivateDirectory(directory)
  const path = join(directory, name)
  let separator = ""
  if (pathExists(path)) {
    assertPrivateFile(path, name)
    // A partial write (for example, a full disk) leaves a fragment without its line break. The
    // fragment stays as evidence and the new entry starts on its own line.
    const bytes = readFileSync(path)
    if (bytes.length > 0 && bytes.at(-1) !== 0x0a) separator = "\n"
  }
  appendFileSync(path, `${separator}${JSON.stringify(value)}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
  durability.syncFile(path)
  durability.syncDirectory(directory)
}
