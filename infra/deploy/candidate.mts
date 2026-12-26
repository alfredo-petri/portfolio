// The private directory where an operation writes and tests its candidate configuration. Each
// operation creates a new one inside the state directory, which belongs to the CLI user, and removes
// only that one, by the identity that it saw when it created it.
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  type Stats,
} from "node:fs"
import { join } from "node:path"

export const CANDIDATE_PREFIX = ".portfolio-candidate-"

export type CandidateDirectory = {
  readonly path: string
  readonly dev: number
  readonly ino: number
}

const isAbsent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT"

// Undefined only when nothing has that name. Any other failure throws.
const examine = (path: string): Stats | undefined => {
  try {
    return lstatSync(path)
  } catch (error) {
    if (isAbsent(error)) return undefined
    throw error
  }
}

// A directory is ours only when its name has our prefix, it is a directory, it belongs to this user
// and nobody else has any access to it.
const isOwnCandidate = (stats: Stats): boolean =>
  stats.isDirectory() && stats.uid === process.getuid?.() && (stats.mode & 0o777) === 0o700

export const createCandidateDirectory = (stateDirectory: string): CandidateDirectory => {
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 })
  const path = mkdtempSync(join(stateDirectory, CANDIDATE_PREFIX))
  chmodSync(path, 0o700)
  const stats = lstatSync(path)
  if (!stats.isDirectory() || stats.uid !== process.getuid?.()) {
    rmSync(path, { recursive: true, force: true })
    throw new Error(`cannot create a private candidate directory in ${stateDirectory}`)
  }
  return { path, dev: stats.dev, ino: stats.ino }
}

// Neither a link nor another directory that took the name is removed. False when it may still be
// there, also because nobody could look.
export const removeCandidateDirectory = (directory: CandidateDirectory): boolean => {
  try {
    const stats = examine(directory.path)
    if (!stats) return true
    if (!stats.isDirectory() || stats.dev !== directory.dev || stats.ino !== directory.ino) {
      return false
    }
    rmSync(directory.path, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

// What an operation that died left inside the state directory. Only a directory with our prefix,
// owner and mode, and never a link, is ours to remove. `kept` has the ones that could not be examined
// or removed, or the state directory itself when it could not be listed; a later operation tries again.
export const sweepCandidateDirectories = (
  stateDirectory: string
): { readonly removed: readonly string[]; readonly kept: readonly string[] } => {
  let entries: string[]
  try {
    entries = readdirSync(stateDirectory)
  } catch (error) {
    return { removed: [], kept: isAbsent(error) ? [] : [stateDirectory] }
  }
  const removed: string[] = []
  const kept: string[] = []
  for (const entry of entries) {
    if (!entry.startsWith(CANDIDATE_PREFIX)) continue
    const path = join(stateDirectory, entry)
    try {
      const stats = examine(path)
      if (!stats || !isOwnCandidate(stats)) continue
      rmSync(path, { recursive: true, force: true })
      removed.push(path)
    } catch {
      kept.push(path)
    }
  }
  return { removed, kept }
}

export const clearCandidateDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  for (const entry of readdirSync(directory)) {
    rmSync(join(directory, entry), { recursive: true, force: true })
  }
}
