import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import type { MiddlewareHandler } from "./app.ts"
import { loadWebConfig } from "./config.ts"
import { serveWeb } from "./process.ts"

const config = loadWebConfig(process.env)
const entryUrl = new URL("../../dist/server/entry.mjs", import.meta.url)
const entry = (await import(entryUrl.href)) as {
  handler: MiddlewareHandler
  options: { client: string }
}
const serverDir = fileURLToPath(new URL("../../dist/server/", import.meta.url))
const clientDir = resolve(serverDir, entry.options.client)

await serveWeb({ config, clientDir, middlewareHandler: entry.handler })
