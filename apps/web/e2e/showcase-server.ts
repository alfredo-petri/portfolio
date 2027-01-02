import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { PAGES, type Content } from "../../../scripts/showcase-fixture.mts"

type BuildShowcase = (
  outDir: string,
  data: Content,
  options: { version: string; preview: boolean }
) => void

/**
 * Builds the showcase with fictional content and serves only its ten pages, its stylesheet and its
 * fonts, on a loopback port of its own. The output is read into memory and removed before serving.
 */
export const serveShowcase = async (data: Content) => {
  // The URL keeps the untyped .mjs out of the type-check without declaring it here.
  const build = new URL("../../../showcase/build.mjs", import.meta.url).href
  const { buildShowcase } = (await import(build)) as { buildShowcase: BuildShowcase }
  const files = new Map<string, { type: string; body: string | Buffer }>()
  const outDir = mkdtempSync(join(tmpdir(), "portfolio-showcase-e2e-"))
  try {
    buildShowcase(outDir, data, { version: "0.0.0+showcase-browser", preview: true })
    for (const { route } of PAGES) {
      const body = readFileSync(join(outDir, route, "index.html"), "utf8")
      files.set(route, { type: "text/html; charset=utf-8", body })
    }
    const body = readFileSync(join(outDir, "showcase.css"), "utf8")
    files.set("/showcase.css", { type: "text/css; charset=utf-8", body })
    for (const name of readdirSync(join(outDir, "fonts"))) {
      if (!name.endsWith(".woff2")) continue
      const font = readFileSync(join(outDir, "fonts", name))
      files.set(`/fonts/${name}`, { type: "font/woff2", body: font })
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }

  const server = createServer((request, response) => {
    const file = files.get(new URL(request.url ?? "/", "http://127.0.0.1").pathname)
    if (!file) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { "content-type": file.type }).end(file.body)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("the showcase server has no port")

  return {
    origin: `http://127.0.0.1:${address.port}`,
    html: (route: string) => String(files.get(route)?.body ?? ""),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
        server.closeAllConnections()
      }),
  }
}
