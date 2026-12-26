// The directory where a candidate configuration is written and tested. The CLI clears it as root, so
// what it removes is only what a marker says that it wrote itself.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs"
import { join } from "node:path"

import { OrchestratorError, writeDurably } from "./state.mts"

export const CANDIDATE_DIRECTORY_REFUSED = "candidate_directory_refused"

// The names of the entries that the CLI is about to write, saved before the first of them.
const MARKER = ".portfolio-candidate"
const UNFINISHED_MARKER = `${MARKER}.tmp`

const isEntryName = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && !value.includes("/") && ![".", ".."].includes(value)

// Throws when the directory holds anything that the CLI did not write.
export const ownCandidateEntries = (directory: string): readonly string[] => {
  if (!existsSync(directory)) return []
  const found = readdirSync(directory).filter((entry) => entry !== UNFINISHED_MARKER)
  if (found.length === 0) return []
  let names: readonly string[] = []
  if (found.includes(MARKER)) {
    try {
      const saved: unknown = JSON.parse(readFileSync(join(directory, MARKER), "utf8"))
      if (Array.isArray(saved) && saved.every(isEntryName)) names = [...saved, MARKER]
    } catch {
      // It proves nothing, so every entry is somebody else's.
    }
  }
  const strangers = found.filter((entry) => !names.includes(entry))
  if (strangers.length === 0) return found
  throw new OrchestratorError(
    CANDIDATE_DIRECTORY_REFUSED,
    `${directory} holds entries that this CLI did not write (${strangers.slice(0, 5).join(", ")}); nothing in it was changed`,
    { directory, entries: strangers }
  )
}

export const clearCandidateDirectory = (directory: string): void => {
  // The marker goes last: until then it accounts for what is left.
  for (const entry of ownCandidateEntries(directory).filter((name) => name !== MARKER)) {
    rmSync(join(directory, entry), { recursive: true, force: true })
  }
  for (const entry of [MARKER, UNFINISHED_MARKER]) rmSync(join(directory, entry), { force: true })
}

export const prepareCandidateDirectory = (directory: string, names: readonly string[]): void => {
  clearCandidateDirectory(directory)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  writeDurably(join(directory, UNFINISHED_MARKER), JSON.stringify([...new Set(names)]))
  renameSync(join(directory, UNFINISHED_MARKER), join(directory, MARKER))
}
