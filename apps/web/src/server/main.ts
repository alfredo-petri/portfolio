import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import type { MiddlewareHandler } from "./app.ts"
import { loadWebConfig } from "./config.ts"
import { refuseTestContent } from "./content-mark.ts"
import { readPages } from "./pages.ts"
import { createWebLifecycle, serveWeb } from "./process.ts"

const config = loadWebConfig(process.env)
const serverDir = fileURLToPath(new URL("../../dist/server/", import.meta.url))
refuseTestContent(serverDir, config)
// Signals are registered before loading the entry module so a startup signal still exits 0.
const lifecycle = createWebLifecycle({ shutdownTimeoutMs: config.shutdownTimeoutMs })
const entryUrl = new URL("../../dist/server/entry.mjs", import.meta.url)
const entry = (await import(entryUrl.href)) as {
  handler: MiddlewareHandler
  options: { client: string }
}
const clientDir = resolve(serverDir, entry.options.client)

await serveWeb({
  config,
  clientDir,
  middlewareHandler: entry.handler,
  pages: readPages(serverDir),
  lifecycle,
})
