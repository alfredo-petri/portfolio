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

const shutdown = async () => {
  running = false
  health.close()
  await context.close()
  process.exit(0)
}
process.once("SIGTERM", () => void shutdown())
process.once("SIGINT", () => void shutdown())
