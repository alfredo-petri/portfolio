import { loadWorkerConfig } from "./config.ts"
import { createWorkerContext } from "./context.ts"
import { createHealthServer } from "./health.ts"
import { startWorkers } from "./worker.ts"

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
  const force = setTimeout(() => process.exit(0), config.shutdownTimeoutMs)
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
// The listeners stay for the whole drain: without one, a repeated signal kills the process.
process.on("SIGTERM", () => void shutdown())
process.on("SIGINT", () => void shutdown())
