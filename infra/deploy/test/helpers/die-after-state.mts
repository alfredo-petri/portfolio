// Preloaded with NODE_OPTIONS=--import: ends the process with SIGKILL right after it renamed its n-th
// state file into place, where n is DIE_AFTER_STATES.
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"

const rename = fs.renameSync
let left = Number(process.env.DIE_AFTER_STATES)
fs.renameSync = (from, to) => {
  rename(from, to)
  if (String(to).endsWith("-state.json") && --left === 0) process.kill(process.pid, "SIGKILL")
}
syncBuiltinESMExports()
