import type { Server } from "node:http"

import { loadWorkerConfig } from "./config.ts"
import { createWorkerContext, type WorkerContext } from "./context.ts"
import { createHealthServer } from "./health.ts"
import { startWorkers } from "./worker.ts"

const config = loadWorkerConfig(process.env)

let context: WorkerContext | undefined
let health: Server | undefined
let running = false
let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  // Without a context no queue was started, so there is no job to drain.
  if (!context) process.exit(0)
  const force = setTimeout(() => process.exit(0), config.shutdownTimeoutMs)
  try {
    running = false
    health?.close()
    const drained = await context.close()
    if (!drained) {
      // The pool still has a checked-out client; its error listener and telemetry stay active
      // until process.exit terminates the process with the live sockets.
      clearTimeout(force)
      process.exit(0)
    }
  } catch {
    clearTimeout(force)
    process.stderr.write("Worker shutdown failed.\n")
    process.exit(1)
  }
  clearTimeout(force)
  process.exit(0)
}
// Registered before the first job can be claimed, and kept for the whole drain: without a listener,
// a signal kills the process.
process.on("SIGTERM", () => void shutdown())
process.on("SIGINT", () => void shutdown())

context = await createWorkerContext(config)
try {
  await startWorkers(context)
  running = true
  health = createHealthServer(context, () => running)
  health.listen(config.healthPort, config.healthHost)
} catch (error) {
  // pg-boss refuses new queues once the shutdown above has started; that shutdown ends the process.
  if (!shuttingDown) throw error
}
