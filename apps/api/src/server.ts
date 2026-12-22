import { loadApiConfig } from "./config.ts"
import { buildApp } from "./app.ts"
import { createApiContext } from "./context.ts"

const config = loadApiConfig(process.env)
const context = await createApiContext(config)
const app = await buildApp(context)

const shutdown = async () => {
  await app.close()
  await context.close()
  process.exit(0)
}
process.once("SIGTERM", () => void shutdown())
process.once("SIGINT", () => void shutdown())

await app.listen({ port: config.port, host: config.host })
