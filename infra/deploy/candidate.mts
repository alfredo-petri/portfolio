// The private directory where an operation writes and tests its candidate configuration. Each
// operation creates a new one inside the state directory, which belongs to the CLI user, and removes
// only that one, by the identity that it saw when it created it.
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"

export const CANDIDATE_PREFIX = ".portfolio-candidate-"

export type CandidateDirectory = {
  readonly path: string
  readonly dev: number
  readonly ino: number
}

// A directory is ours only when its name has our prefix, it is a directory, it belongs to this user
// and nobody else has any access to it.
export const isOwnCandidate = (path: string): boolean => {
  let stats
  try {
    stats = lstatSync(path)
  } catch {
    return false
  }
  return stats.isDirectory() && stats.uid === process.getuid?.() && (stats.mode & 0o777) === 0o700
}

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

// Neither a link nor another directory that took the name is removed.
export const removeCandidateDirectory = (directory: CandidateDirectory): boolean => {
  let stats
  try {
    stats = lstatSync(directory.path)
  } catch {
    return true
  }
  if (!stats.isDirectory() || stats.dev !== directory.dev || stats.ino !== directory.ino) {
    return false
  }
  rmSync(directory.path, { recursive: true, force: true })
  return true
}

// What an operation that died left inside the state directory. Only a directory with our prefix,
// owner and mode, and never a link, is ours to remove.
export const sweepCandidateDirectories = (stateDirectory: string): string[] => {
  let entries: string[]
  try {
    entries = readdirSync(stateDirectory)
  } catch {
    return []
  }
  const removed: string[] = []
  for (const entry of entries) {
    if (!entry.startsWith(CANDIDATE_PREFIX)) continue
    const path = join(stateDirectory, entry)
    if (!isOwnCandidate(path)) continue
    try {
      rmSync(path, { recursive: true, force: true })
      removed.push(path)
    } catch {
      // A later operation tries again; the directory is not empty of what another process holds.
    }
  }
  return removed
}

export const clearCandidateDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  for (const entry of readdirSync(directory)) {
    rmSync(join(directory, entry), { recursive: true, force: true })
  }
}
