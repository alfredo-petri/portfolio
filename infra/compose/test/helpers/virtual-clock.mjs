// Preloaded with --import: time only moves when the program sleeps, so waits of minutes take none and
// each line of output starts with the minute in which it was written. The health file, whose path is
// fixed, stays out of the disk.
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import timers from "node:timers/promises"

const startedAt = Date.now()
let elapsed = 0
Date.now = () => startedAt + elapsed
timers.setTimeout = async (milliseconds) => {
  elapsed += milliseconds
  await timers.setImmediate()
}
fs.writeFileSync = () => undefined
fs.rmSync = () => undefined
syncBuiltinESMExports()

for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream)
  stream.write = (text) => write(`${elapsed / 60_000} ${text}`)
}
