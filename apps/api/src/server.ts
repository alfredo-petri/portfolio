import { loadApiConfig } from "./config.ts"
import { buildApp } from "./app.ts"
import { createApiContext } from "./context.ts"

const SHUTDOWN_TIMEOUT_MS = 4_000

const config = loadApiConfig(process.env)
const context = await createApiContext(config)
const app = await buildApp(context)

let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  const force = setTimeout(() => process.exit(0), SHUTDOWN_TIMEOUT_MS)
  try {
    await app.close()
    const drained = await context.close()
    if (!drained) {
      // The pool still has a checked-out client; its error listener and telemetry stay active
      // until process.exit terminates the process with the live sockets.
      clearTimeout(force)
      process.exit(0)
    }
  } catch {
    clearTimeout(force)
    process.stderr.write("API shutdown failed.\n")
    process.exit(1)
  }
  clearTimeout(force)
  process.exit(0)
}
process.once("SIGTERM", () => void shutdown())
process.once("SIGINT", () => void shutdown())

await app.listen({ port: config.port, host: config.host })
