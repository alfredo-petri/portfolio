// Preloaded into a real CLI (`node --import`). It stops the process right before it takes the lock of
// the working directory for the first time, until the test says so: everything that the process read
// before the lock is old by then.
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"

const { PAUSE_AT_LOCK_FILE: file, PORTFOLIO_RESTORATION_DIRECTORY: root } = process.env
const mkdir = fs.mkdirSync
let paused = false
const pause = (): void => {
  paused = true
  fs.writeFileSync(file!, "")
  const deadline = Date.now() + 60_000
  while (!fs.existsSync(`${file}.go`)) {
    if (Date.now() > deadline) throw new Error("the test did not let the process go on")
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
}
if (file !== undefined && root !== undefined) {
  const lock = join(root, "state", ".operation.lock")
  fs.mkdirSync = ((path: string, options?: fs.MakeDirectoryOptions) => {
    if (!paused && path === lock) pause()
    return mkdir(path, options)
  }) as typeof fs.mkdirSync
  syncBuiltinESMExports()
}
