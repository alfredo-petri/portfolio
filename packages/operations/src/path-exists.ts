import { readFileSync, statSync } from "node:fs"

// Whether something is there. Unlike existsSync, a question that the system refuses to answer, for a
// permission or a damaged disk, is an error: taking it for an absence would drop evidence.
export const pathExists = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false }) !== undefined

const codeOf = (error: unknown): string | null => {
  const { code, syscall } = (error ?? {}) as { code?: unknown; syscall?: unknown }
  return typeof code === "string" && typeof syscall === "string" ? code : null
}
const ABSENT: readonly (string | null)[] = ["ENOENT", "ENOTDIR"]

// The system could not read something, which says nothing about its content. Content that is missing,
// truncated or invalid is another matter, and never this.
export const isUnreadable = (error: unknown): boolean =>
  codeOf(error) !== null && !ABSENT.includes(codeOf(error))

// The content of a file, or null only when it is certainly not there.
export const readIfPresent = (path: string): Uint8Array | null => {
  try {
    return new Uint8Array(readFileSync(path))
  } catch (error) {
    if (ABSENT.includes(codeOf(error))) return null
    throw error
  }
}
