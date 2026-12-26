// Preloaded with --import: the paths listed in FOREIGN_PATHS appear to belong to another user, which
// a test cannot create without privileges. Nothing else about them changes.
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"

const foreign = new Set(JSON.parse(process.env.FOREIGN_PATHS ?? "[]") as string[])
const lstat = fs.lstatSync
fs.lstatSync = ((path: string, options?: fs.StatSyncOptions) => {
  const stats = lstat(path, options)
  if (stats && foreign.has(path)) stats.uid = 4_242
  return stats
}) as typeof fs.lstatSync
syncBuiltinESMExports()
