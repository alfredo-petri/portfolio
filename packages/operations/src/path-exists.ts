import { statSync } from "node:fs"

// Whether something is there. Unlike existsSync, a question that the system refuses to answer, for a
// permission or a damaged disk, is an error: taking it for an absence would drop evidence.
export const pathExists = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false }) !== undefined
