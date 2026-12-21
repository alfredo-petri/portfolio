import { readFileSync } from "node:fs"

import { createWorkerContext } from "./context.ts"
import { createHealthServer } from "./health.ts"
import { startWorkers } from "./worker.ts"

const required = (name: string): string => {
  const value = process.env[name]
  if (!value) {
    process.stderr.write(`${name} is required.\n`)
    process.exit(1)
  }
  return value
}

const manifest = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf8")
) as {
  version: string
}

const context = await createWorkerContext({
  databaseUrl: required("DATABASE_URL"),
  serviceVersion: process.env.SERVICE_VERSION ?? manifest.version,
  background: true,
})

let running = false
await startWorkers(context)
running = true

const port = Number(process.env.WORKER_HEALTH_PORT ?? "9464")
const host = process.env.WORKER_HEALTH_HOST ?? "127.0.0.1"
const health = createHealthServer(context, () => running)
health.listen(port, host)

const shutdown = async () => {
  running = false
  health.close()
  await context.close()
  process.exit(0)
}
process.once("SIGTERM", () => void shutdown())
process.once("SIGINT", () => void shutdown())
