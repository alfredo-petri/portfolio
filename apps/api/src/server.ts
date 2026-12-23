import { loadApiConfig } from "./config.ts"
import { buildApp } from "./app.ts"
import { createApiContext } from "./context.ts"
import { listenOn } from "./http/listen.ts"

const config = loadApiConfig(process.env)
const context = await createApiContext(config)
const app = await buildApp(context)

let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  const force = setTimeout(() => process.exit(0), config.shutdownTimeoutMs)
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
// The listeners stay for the whole drain: without one, a repeated signal kills the process.
process.on("SIGTERM", () => void shutdown())
process.on("SIGINT", () => void shutdown())

try {
  await listenOn(app, config.listen)
} catch (error) {
  // A signal during startup closes the app under the listener; the shutdown above ends the process.
  if (!shuttingDown) throw error
}
