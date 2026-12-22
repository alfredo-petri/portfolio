import { loadWorkerConfig } from "./config.ts"
import { createWorkerContext } from "./context.ts"
import { createHealthServer } from "./health.ts"
import { startWorkers } from "./worker.ts"

const SHUTDOWN_TIMEOUT_MS = 13_000

const config = loadWorkerConfig(process.env)

const context = await createWorkerContext(config)

let running = false
await startWorkers(context)
running = true

const health = createHealthServer(context, () => running)
health.listen(config.healthPort, config.healthHost)

let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  const force = setTimeout(() => process.exit(0), SHUTDOWN_TIMEOUT_MS)
  try {
    running = false
    health.close()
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
process.once("SIGTERM", () => void shutdown())
process.once("SIGINT", () => void shutdown())
