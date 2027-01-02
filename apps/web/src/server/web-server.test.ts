import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import http from "node:http"
import { createServer as createNetServer, connect } from "node:net"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import type { SitePages } from "../i18n/routes.ts"
import { astroEnvironment, exitStatusOf } from "../test/app-copy.ts"
import { checkoutBuild } from "../test/checkout-build.ts"
import { createWebHandler, type MiddlewareHandler } from "./app.ts"
import { loadWebConfig, type WebConfig } from "./config.ts"
import { readPages } from "./pages.ts"
import { serveWeb } from "./process.ts"

const APP = resolve(import.meta.dirname, "../..")
const ROOT = resolve(APP, "../..")
const CACHE = join(APP, "node_modules/.cache")
mkdirSync(CACHE, { recursive: true })
const OUT = mkdtempSync(join(CACHE, "web-server-"))
const TMP = mkdtempSync(join(tmpdir(), "pw-"))
const COMMIT = "a".repeat(40)
const VERSION = (
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }
).version
const ORIGIN = "https://alfredopetri.dev.br"

/** The command itself, and not pnpm, so that the limit ends the build before the one of the hook. */
const buildNode = (app: string, outDir: string, timeout = 150_000) => {
  const own = checkoutBuild(outDir)
  const result = spawnSync(join(app, "node_modules/.bin/astro"), own.args, {
    cwd: app,
    env: astroEnvironment({
      WEB_ADAPTER: "node",
      PUBLIC_ORIGIN: ORIGIN,
      SERVICE_VERSION: VERSION,
      SERVICE_COMMIT_SHA: COMMIT,
      ...own.env,
    }),
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
  })
  const status = exitStatusOf(result)
  // The output may quote the site, so a failure does not show it.
  if (status !== 0) throw new Error(`the Node build failed (exit ${status})`)
}

let clientDir: string
let entry: { handler: MiddlewareHandler }
let pages: SitePages

beforeAll(async () => {
  const outDir = join(OUT, "node")
  buildNode(APP, outDir)
  clientDir = join(outDir, "client")
  pages = readPages(join(outDir, "server"))
  const entryUrl = pathToFileURL(join(outDir, "server", "entry.mjs")).href
  entry = (await import(entryUrl)) as { handler: MiddlewareHandler }
}, 180_000)

afterAll(() => {
  rmSync(OUT, { recursive: true, force: true })
  rmSync(TMP, { recursive: true, force: true })
})

const walk = (root: string): string[] => {
  const files: string[] = []
  const visit = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name)
      if (statSync(path).isDirectory()) visit(path)
      else files.push(relative(root, path).split("\\").join("/"))
    }
  }
  visit(root)
  return files.sort()
}

const closeHttpServer = (server: http.Server): Promise<void> =>
  new Promise((resolveClose, rejectClose) => {
    server.close((error) => (error ? rejectClose(error) : resolveClose()))
    server.closeAllConnections()
  })

const configFor = (
  runtimeEnv: "production" | "preview" | "isolated" | "development",
  socket: string
) => {
  const config = loadWebConfig({
    PORTFOLIO_RUNTIME_ENV: runtimeEnv,
    DEPLOYMENT_ENVIRONMENT: "production",
    SERVICE_VERSION: VERSION,
    SERVICE_COMMIT_SHA: COMMIT,
    PUBLIC_ORIGIN: ORIGIN,
    WEB_SOCKET_PATH: "/run/portfolio/web/a.sock",
  } as NodeJS.ProcessEnv)
  return { ...config, listen: { kind: "socket" as const, path: socket } }
}

type Response = {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
  text: string
}

const request = (socket: string, path: string, method = "GET"): Promise<Response> =>
  new Promise((resolveRequest, reject) => {
    const req = http.request({ socketPath: socket, path, method }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("end", () => {
        const body = Buffer.concat(chunks)
        resolveRequest({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body,
          text: body.toString("utf8"),
        })
      })
    })
    req.on("error", reject)
    req.end()
  })

const withServer = async (
  runtimeEnv: "production" | "preview" | "isolated" | "development",
  run: (socket: string, config: WebConfig) => Promise<void>
) => {
  const socket = join(TMP, `${runtimeEnv[0]}${Math.random().toString(16).slice(2, 6)}.sock`)
  const config = configFor(runtimeEnv, socket)
  const started = await serveWeb({
    config,
    clientDir,
    middlewareHandler: entry.handler,
    pages,
    installSignals: false,
  })
  try {
    await run(socket, config)
  } finally {
    await closeHttpServer(started.server)
  }
}

const asset = (prefix: string, extension: string): string => {
  const name = readdirSync(join(clientDir, "_astro")).find(
    (candidate) => candidate.startsWith(prefix) && candidate.endsWith(extension)
  )
  if (!name) throw new Error(`missing asset ${prefix}${extension}`)
  return `/_astro/${name}`
}

const MODES = ["production", "preview", "isolated", "development"] as const

describe("build that this server answers with", () => {
  it("takes no choice from the machine, has a limit and never says what a failure wrote", () => {
    const app = mkdtempSync(join(TMP, "build-"))
    mkdirSync(join(app, "node_modules/.bin"), { recursive: true })
    const standIn = (script: string) =>
      writeFileSync(join(app, "node_modules/.bin/astro"), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    const choices = ["WEB_RUM", "WEB_CONTENT", "WEB_CONTENT_SHA256", "WEB_SEO_SHA256", "VERCEL"]
    for (const name of choices) vi.stubEnv(name, "inherited")
    try {
      const values = ["WEB_ADAPTER", ...choices].map((name) => `$${name}`).join()
      standIn(`echo "${values}" > says`)
      buildNode(app, "out")
      expect(readFileSync(join(app, "says"), "utf8")).toBe("node,,,,,\n")
    } finally {
      vi.unstubAllEnvs()
    }
    standIn("echo SENTINEL; echo SENTINEL >&2; exit 3")
    expect(() => buildNode(app, "out")).toThrow(new Error("the Node build failed (exit 3)"))
    standIn("trap '' TERM\nexec sleep 20")
    expect(() => buildNode(app, "out", 500)).toThrow("it passed its limit")
  }, 15_000)
})

describe("web server on a Unix socket", () => {
  it("serves prerendered pages with identical HTML bytes in every runtime mode", async () => {
    const home = readFileSync(join(clientDir, "index.html"))
    const blog = readFileSync(join(clientDir, "pt-br", "index.html"))
    const notFound = readFileSync(join(clientDir, "404.html"))

    for (const mode of MODES) {
      await withServer(mode, async (socket) => {
        const root = await request(socket, "/")
        expect(root.status).toBe(200)
        expect(root.body.equals(home)).toBe(true)
        expect(root.headers["content-type"]).toBe("text/html; charset=utf-8")
        expect(root.headers["cache-control"]).toMatch(/max-age=(0|60)\b/)
        expect(root.headers.location).toBeUndefined()
        // Only whether a page has each part: a failure does not write the page.
        expect(root.text.includes('name="robots"')).toBe(false)
        expect(root.text.includes(`name="version" content="${VERSION}+${COMMIT}"`)).toBe(true)

        const ptBr = await request(socket, "/pt-br")
        expect(ptBr.status).toBe(200)
        expect(ptBr.body.equals(blog)).toBe(true)
        expect(ptBr.headers.location).toBeUndefined()
        expect(ptBr.text.includes('name="robots"')).toBe(false)

        const missing = await request(socket, "/missing")
        expect(missing.status).toBe(404)
        expect(missing.body.equals(notFound)).toBe(true)
        expect(missing.text.includes('<meta name="robots" content="noindex">')).toBe(true)
        expect(missing.text.includes('href="/pt-br"')).toBe(true)
        expect(missing.text.includes('href="/"')).toBe(true)

        const trailing = await request(socket, "/pt-br/")
        expect(trailing.status).toBe(404)
        expect(trailing.headers.location).toBeUndefined()
        expect(trailing.body.equals(notFound)).toBe(true)

        const legacy = await request(socket, "/pt-BR")
        expect(legacy.status).toBe(404)
        expect(legacy.headers.location).toBeUndefined()

        if (mode === "production") {
          expect(root.headers["x-robots-tag"]).toBeUndefined()
          expect(ptBr.headers["x-robots-tag"]).toBeUndefined()
        } else {
          expect(root.headers["x-robots-tag"]).toBe("noindex")
          expect(ptBr.headers["x-robots-tag"]).toBe("noindex")
          expect(missing.headers["x-robots-tag"]).toBe("noindex")
        }
      })
    }
  })

  it("emits runtime robots.txt and sitemap for the runtime environment", async () => {
    await withServer("production", async (socket) => {
      const robots = await request(socket, "/robots.txt")
      expect(robots.status).toBe(200)
      expect(robots.headers["content-type"]).toBe("text/plain; charset=utf-8")
      expect(robots.text).toBe(`User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/sitemap-index.xml\n`)
      expect(robots.headers["x-robots-tag"]).toBeUndefined()

      const index = await request(socket, "/sitemap-index.xml")
      expect(index.status).toBe(200)
      expect(index.headers["content-type"]).toBe("application/xml; charset=utf-8")
      expect(index.text).toContain(`<loc>${ORIGIN}/sitemap-0.xml</loc>`)

      const sitemap = await request(socket, "/sitemap-0.xml")
      expect(sitemap.status).toBe(200)
      expect(sitemap.text).toContain(`<loc>${ORIGIN}/</loc>`)
      expect(sitemap.text).toContain(`<loc>${ORIGIN}/pt-br</loc>`)
      expect(sitemap.text).toContain(
        `<xhtml:link rel="alternate" hreflang="pt-BR" href="${ORIGIN}/pt-br"/>`
      )
      expect(sitemap.text).not.toContain("404")
    })

    for (const mode of ["preview", "isolated", "development"] as const) {
      await withServer(mode, async (socket) => {
        const robots = await request(socket, "/robots.txt")
        expect(robots.status).toBe(200)
        expect(robots.text).toBe("User-agent: *\nDisallow: /\n")
        expect(robots.headers["x-robots-tag"]).toBe("noindex")
      })
    }
  })

  it("answers the 404 for registered paths without a page and never serves the page list", async () => {
    await withServer("production", async (socket) => {
      for (const path of ["/about", "/pt-br/sobre", "/blog", "/contact", "/pages.json"]) {
        expect((await request(socket, path)).status, path).toBe(404)
      }
    })
  })

  it("serves hashed assets with immutable caching and correct MIME types", async () => {
    await withServer("preview", async (socket) => {
      const cases: [string, string, RegExp][] = [
        [asset("ThemeToggle.", ".js"), "text/javascript; charset=utf-8", /immutable/],
        [asset("routes.", ".css"), "text/css; charset=utf-8", /immutable/],
        [asset("geist-latin", ".woff2"), "font/woff2", /immutable/],
        ["/favicon.ico", "image/x-icon", /max-age=(0|60)\b/],
      ]
      for (const [path, contentType, cache] of cases) {
        const response = await request(socket, path)
        expect(response.status, path).toBe(200)
        expect(response.headers["content-type"], path).toBe(contentType)
        expect(response.headers["cache-control"], path).toMatch(cache)
        expect(response.headers["x-robots-tag"], path).toBe("noindex")
      }
    })
  })

  it("rejects path traversal and malformed paths", async () => {
    await withServer("production", async (socket) => {
      for (const path of ["/../package.json", "/%2e%2e/package.json", "/..%2fpackage.json"]) {
        const response = await request(socket, path)
        expect(response.status, path).toBe(404)
        expect(response.text.includes('"name": "portfolio"'), path).toBe(false)
      }
      const malformed = await request(socket, "/%zz")
      expect(malformed.status).toBe(400)
    })
  })

  it("answers the bilingual 404 for overlong path segments", async () => {
    const notFound = readFileSync(join(clientDir, "404.html"))
    await withServer("production", async (socket) => {
      const response = await request(socket, `/${"a".repeat(256)}`)
      expect(response.status).toBe(404)
      expect(response.headers.location).toBeUndefined()
      expect(response.body.equals(notFound)).toBe(true)
    })
  })

  it("rejects dot segments without redirecting", async () => {
    for (const mode of MODES) {
      await withServer(mode, async (socket) => {
        for (const path of ["/x/%2e", "/missing/.", "//host/%2e", "/%2e/robots.txt"]) {
          const response = await request(socket, path)
          expect([400, 404], `${mode} ${path}`).toContain(response.status)
          expect(response.headers.location, `${mode} ${path}`).toBeUndefined()
          expect(response.text, `${mode} ${path}`).not.toContain("Allow: /")
        }
      })
    }
  })

  it("rejects raw fragment markers in the request target without redirecting", async () => {
    for (const mode of MODES) {
      await withServer(mode, async (socket) => {
        for (const path of [
          "/pt-br/#",
          "/foo/#a",
          "/x/%2e#a",
          "/pt-br/%23",
          "/foo/%23a",
          "/x/%2e%23a",
        ]) {
          const response = await request(socket, path)
          expect(response.status, `${mode} ${path}`).toBe(400)
          expect(response.headers.location, `${mode} ${path}`).toBeUndefined()
          expect(response.text, `${mode} ${path}`).not.toContain("Allow: /")
          expect(response.text, `${mode} ${path}`).not.toContain("pt-br/")
        }
      })
    }
  })

  it("answers the bilingual 404 for server island paths on GET and POST", async () => {
    const notFound = readFileSync(join(clientDir, "404.html"))
    for (const mode of MODES) {
      await withServer(mode, async (socket) => {
        for (const method of ["GET", "POST"]) {
          for (const path of [
            "/_server-islands/ThemeToggle",
            "/_server-islands/",
            "//_server-islands/x",
            "/%2f_server-islands/x",
            "/%255fserver-islands/x",
            "/%252f_server-islands/x",
            "/%2573erver-islands/x",
            "/%255fserver%252dislands/x",
            "/%25255fserver-islands/x",
          ]) {
            const response = await request(socket, path, method)
            expect(response.status, `${mode} ${method} ${path}`).toBe(404)
            expect(response.headers.location, `${mode} ${method} ${path}`).toBeUndefined()
            expect(response.headers["content-type"]).toBe("text/html; charset=utf-8")
            expect(response.body.equals(notFound)).toBe(true)
            expect(response.text.includes('href="/pt-br"')).toBe(true)
            expect(response.text.includes('href="/"')).toBe(true)
          }
        }
      })
    }
  })

  it("serves the runtime sitemap only in production", async () => {
    await withServer("production", async (socket) => {
      for (const path of ["/sitemap-index.xml", "/sitemap-0.xml"]) {
        const response = await request(socket, path)
        expect(response.status, path).toBe(200)
        expect(response.headers["content-type"], path).toBe("application/xml; charset=utf-8")
      }
    })
    for (const mode of ["preview", "isolated", "development"] as const) {
      await withServer(mode, async (socket) => {
        for (const path of ["/sitemap-index.xml", "/sitemap-0.xml"]) {
          const response = await request(socket, path)
          expect(response.status, `${mode} ${path}`).toBe(404)
          expect(response.headers["content-type"], `${mode} ${path}`).toBe(
            "text/html; charset=utf-8"
          )
          expect(response.headers["x-robots-tag"], `${mode} ${path}`).toBe("noindex")
        }
      })
    }
  })

  it("serves live and ready health checks over the same socket", async () => {
    await withServer("production", async (socket) => {
      for (const path of ["/health/live", "/health/ready"]) {
        const response = await request(socket, path)
        expect(response.status, path).toBe(200)
        expect(response.headers["content-type"]).toBe("application/json")
        expect(response.headers["cache-control"]).toBe("no-store")
        expect(JSON.parse(response.text)).toEqual({ status: "ok", version: VERSION })
      }
    })
  })

  it("keeps live 200 and reports ready 503 while draining", async () => {
    const socket = join(TMP, "drain-health.sock")
    const config = configFor("production", socket)
    const server = http.createServer(
      createWebHandler({
        config,
        clientDir,
        middlewareHandler: entry.handler,
        pages,
        isReady: () => false,
      })
    )
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen)
      server.listen(socket, () => resolveListen())
    })
    try {
      const live = await request(socket, "/health/live")
      expect(live.status).toBe(200)
      expect(JSON.parse(live.text)).toEqual({ status: "ok", version: VERSION })
      const ready = await request(socket, "/health/ready")
      expect(ready.status).toBe(503)
      expect(ready.headers["content-type"]).toBe("application/json")
      expect(JSON.parse(ready.text)).toEqual({ status: "unavailable", version: VERSION })
    } finally {
      await closeHttpServer(server)
      try {
        unlinkSync(socket)
      } catch {
        // Node removes the Unix socket when the server closes.
      }
    }
  })

  it("binds the configured Unix socket with 0660 permissions and cleans stale sockets", async () => {
    const socket = join(TMP, "perm.sock")
    const config = configFor("production", socket)
    const started = await serveWeb({
      config,
      clientDir,
      middlewareHandler: entry.handler,
      pages,
      installSignals: false,
    })
    try {
      expect(statSync(socket).mode & 0o777).toBe(0o660)
      expect(
        await new Promise((resolveConnect) =>
          connect(socket).once("connect", () => resolveConnect(true))
        )
      ).toBe(true)
    } finally {
      await closeHttpServer(started.server)
      try {
        unlinkSync(socket)
      } catch {
        // The socket was already removed by the server.
      }
    }

    const active = createNetServer((connection) => connection.end())
    await new Promise<void>((resolveServer) => active.listen(socket, () => resolveServer()))
    await expect(
      serveWeb({
        config,
        clientDir,
        middlewareHandler: entry.handler,
        pages,
        installSignals: false,
      })
    ).rejects.toThrow("WEB_SOCKET_PATH is in use by another process")
    await new Promise<void>((resolveClose) => active.close(() => resolveClose()))
    try {
      unlinkSync(socket)
    } catch {
      // The active listener already removed its socket.
    }

    const stale = join(TMP, "stale.sock")
    const owner = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import net from "node:net"; const server = net.createServer(); server.listen(${JSON.stringify(stale)}, () => console.log("ready"))`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] }
    )
    await new Promise<void>((resolveReady, rejectReady) => {
      owner.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("ready")) resolveReady()
      })
      owner.once("error", rejectReady)
    })
    owner.kill("SIGKILL")
    await new Promise<void>((resolveExit) => owner.once("exit", () => resolveExit()))
    const restarted = await serveWeb({
      config: { ...config, listen: { kind: "socket", path: stale } },
      clientDir,
      middlewareHandler: entry.handler,
      pages,
      installSignals: false,
    })
    await closeHttpServer(restarted.server)
    try {
      unlinkSync(stale)
    } catch {
      // The restarted listener removed the socket on close.
    }
  })

  it("answers 404 only for a missing file and 500 with no-store for other open errors", async () => {
    if (process.getuid?.() === 0) return
    const directory = mkdtempSync(join(TMP, "read-error-"))
    const socket = join(directory, "read-error.sock")
    const index = join(directory, "index.html")
    const notFound = join(directory, "404.html")
    writeFileSync(index, "home")
    writeFileSync(notFound, "not found")
    chmodSync(index, 0o000)
    const config = configFor("production", socket)
    const server = http.createServer(
      createWebHandler({ config, clientDir: directory, middlewareHandler: entry.handler, pages })
    )
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen)
      server.listen(socket, () => resolveListen())
    })
    try {
      const failed = await request(socket, "/")
      expect(failed.status).toBe(500)
      expect(failed.headers["cache-control"]).toBe("no-store")
      expect(failed.text).not.toContain("not found")
      const missing = await request(socket, "/missing")
      expect(missing.status).toBe(404)
      chmodSync(index, 0o600)
      const served = await request(socket, "/")
      expect(served.status).toBe(200)
      expect(served.text).toBe("home")
    } finally {
      chmodSync(index, 0o600)
      await closeHttpServer(server)
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("does not modify the client or server build files while serving", async () => {
    const beforeClient = walk(clientDir)
    const beforeServer = walk(join(OUT, "node", "server"))
    const originalFiles = beforeClient.map((file) => readFileSync(join(clientDir, file)))
    await withServer("production", async (socket) => {
      expect((await request(socket, "/")).status).toBe(200)
      expect((await request(socket, asset("routes.", ".css"))).status).toBe(200)
      expect((await request(socket, "/missing")).status).toBe(404)
    })
    expect(walk(clientDir)).toEqual(beforeClient)
    expect(walk(join(OUT, "node", "server"))).toEqual(beforeServer)
    beforeClient.forEach((file, index) => {
      expect(readFileSync(join(clientDir, file))).toEqual(originalFiles[index])
    })
  })
})

describe("web process shutdown", () => {
  const waitForHealth = async (
    socket: string,
    child: ChildProcess,
    stderr: () => string,
    timeoutMs = 10_000
  ) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`child exited early with ${child.exitCode}: ${stderr()}`)
      }
      if (existsSync(socket)) {
        try {
          const response = await request(socket, "/health/ready")
          if (response.status === 200) return
        } catch {
          // The socket may not be ready yet.
        }
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    }
    throw new Error(`web child did not become ready: ${stderr()}`)
  }

  const spawnProcess = ({
    socket,
    handlerMode,
    timeoutMs = 3_000,
    eventFile,
    lowFdLimit,
    clientDirOverride = clientDir,
    releaseFile,
  }: {
    socket: string
    handlerMode: "slow" | "hang" | "normal"
    timeoutMs?: number
    eventFile?: string
    lowFdLimit?: number
    clientDirOverride?: string
    releaseFile?: string
  }) => {
    let stderr = ""
    const entryUrl = pathToFileURL(join(OUT, "node", "server", "entry.mjs")).href
    const processUrl = pathToFileURL(resolve(import.meta.dirname, "process.ts")).href
    const configUrl = pathToFileURL(resolve(import.meta.dirname, "config.ts")).href
    const code = `
      import { appendFileSync, existsSync } from "node:fs"
      const { serveWeb } = await import(${JSON.stringify(processUrl)})
      const { loadWebConfig } = await import(${JSON.stringify(configUrl)})
      const entry = await import(${JSON.stringify(entryUrl)})
      const config = loadWebConfig(process.env)
      const effective = { ...config, listen: { kind: "socket", path: ${JSON.stringify(socket)} } }
      const eventFile = process.env.TEST_WEB_EVENT_FILE
      if (eventFile) process.on("exit", () => appendFileSync(eventFile, "exit\\n"))
      const handlerMode = ${JSON.stringify(handlerMode)}
      const handler = handlerMode === "slow"
        ? (req, res) => {
            if (req.url === "/slow") {
              if (eventFile) appendFileSync(eventFile, "request\\n")
              const finish = () => {
                if (eventFile) appendFileSync(eventFile, "response\\n")
                res.writeHead(200, { "content-type": "text/plain" })
                res.end("done")
              }
              const release = process.env.TEST_WEB_RELEASE_FILE
              if (!release) {
                setTimeout(finish, 250)
                return
              }
              const timer = setInterval(() => {
                if (existsSync(release)) {
                  clearInterval(timer)
                  finish()
                }
              }, 10)
              return
            }
            return entry.handler(req, res)
          }
        : handlerMode === "hang"
          ? (req, res) => {
              if (req.url === "/hang") {
                if (eventFile) appendFileSync(eventFile, "request\\n")
                return
              }
              return entry.handler(req, res)
            }
          : entry.handler
      await serveWeb({ config: effective, clientDir: ${JSON.stringify(clientDirOverride)}, middlewareHandler: handler, pages: ${JSON.stringify(pages)} })
    `
    const nodeArgs = ["--input-type=module", "-e", code]
    const child = lowFdLimit
      ? spawn(
          "/bin/sh",
          ["-c", `ulimit -n ${lowFdLimit} && exec "$0" "$@"`, process.execPath, ...nodeArgs],
          {
            cwd: APP,
            env: {
              PATH: process.env.PATH ?? "",
              HOME: process.env.HOME ?? "",
              TMPDIR: process.env.TMPDIR ?? "",
              NODE_OPTIONS: "--conditions=development",
              PORTFOLIO_RUNTIME_ENV: "production",
              DEPLOYMENT_ENVIRONMENT: "production",
              SERVICE_VERSION: VERSION,
              SERVICE_COMMIT_SHA: COMMIT,
              PUBLIC_ORIGIN: ORIGIN,
              WEB_SOCKET_PATH: "/run/portfolio/web/a.sock",
              SHUTDOWN_TIMEOUT_MS: String(timeoutMs),
              ...(eventFile ? { TEST_WEB_EVENT_FILE: eventFile } : {}),
              ...(releaseFile ? { TEST_WEB_RELEASE_FILE: releaseFile } : {}),
            },
            stdio: ["ignore", "pipe", "pipe"],
          }
        )
      : spawn(process.execPath, nodeArgs, {
          cwd: APP,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            TMPDIR: process.env.TMPDIR ?? "",
            NODE_OPTIONS: "--conditions=development",
            PORTFOLIO_RUNTIME_ENV: "production",
            DEPLOYMENT_ENVIRONMENT: "production",
            SERVICE_VERSION: VERSION,
            SERVICE_COMMIT_SHA: COMMIT,
            PUBLIC_ORIGIN: ORIGIN,
            WEB_SOCKET_PATH: "/run/portfolio/web/a.sock",
            SHUTDOWN_TIMEOUT_MS: String(timeoutMs),
            ...(eventFile ? { TEST_WEB_EVENT_FILE: eventFile } : {}),
            ...(releaseFile ? { TEST_WEB_RELEASE_FILE: releaseFile } : {}),
          },
          stdio: ["ignore", "pipe", "pipe"],
        })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    return { child, stderr: () => stderr }
  }

  const waitForEvent = async (
    eventFile: string,
    event: string,
    child: ChildProcess,
    stderr: () => string,
    timeoutMs = 5_000
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (existsSync(eventFile)) {
        const events = readFileSync(eventFile, "utf8").trim().split("\n")
        if (events.includes(event)) return
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`child exited before ${event}: ${stderr()}`)
      }
      if (Date.now() > deadline) throw new Error(`event ${event} never appeared: ${stderr()}`)
      await new Promise((resolveWait) => setTimeout(resolveWait, 10))
    }
  }

  it("finishes an in-flight request in order and exits on repeated identical signals before the timer", async () => {
    const socket = join(TMP, "stop.sock")
    const eventFile = join(TMP, "stop.events")
    const releaseFile = join(TMP, "stop.release")
    const { child, stderr } = spawnProcess({
      socket,
      handlerMode: "slow",
      timeoutMs: 4_000,
      eventFile,
      releaseFile,
    })
    const exited = new Promise<number | null>((resolveExit) => child.once("exit", resolveExit))
    try {
      await waitForHealth(socket, child, stderr)
      let settled = false
      const pending = request(socket, "/slow").then((response) => {
        settled = true
        return response
      })
      await waitForEvent(eventFile, "request", child, stderr)
      await new Promise((resolveWait) => setTimeout(resolveWait, 350))
      expect(settled).toBe(false)
      expect(readFileSync(eventFile, "utf8").trim().split("\n")).toEqual(["request"])
      const started = Date.now()
      child.kill("SIGTERM")
      let refused: unknown
      for (;;) {
        refused = await request(socket, "/health/live").catch((error: unknown) => error)
        if (refused instanceof Error) break
        await new Promise((resolveWait) => setTimeout(resolveWait, 10))
      }
      expect(["ECONNREFUSED", "ENOENT", "ECONNRESET", "EPIPE"]).toContain(
        (refused as NodeJS.ErrnoException).code
      )
      for (const signal of ["SIGTERM", "SIGINT", "SIGINT"] as const) child.kill(signal)
      expect(child.exitCode).toBeNull()
      expect(child.signalCode).toBeNull()
      expect(readFileSync(eventFile, "utf8").trim().split("\n")).toEqual(["request"])
      writeFileSync(releaseFile, "go")
      const response = await pending
      expect(response.status, stderr()).toBe(200)
      expect(response.text).toBe("done")
      const exitCode = await exited
      expect(exitCode, stderr()).toBe(0)
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(readFileSync(eventFile, "utf8").trim().split("\n")).toEqual([
        "request",
        "response",
        "exit",
      ])
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL")
      try {
        unlinkSync(socket)
      } catch {
        // The child removed the socket during graceful shutdown.
      }
    }
  }, 20_000)

  it("reports ready 503 over an already open connection during draining", async () => {
    const socket = join(TMP, "open-health.sock")
    const config = configFor("production", socket)
    let exitCode: number | undefined
    let stderr = ""
    const processRef = {
      on: () => {},
      exit: (code: number) => {
        exitCode = code
      },
      stderr: {
        write: (chunk: string) => {
          stderr += chunk
        },
      },
    }
    let markStarted: () => void = () => {}
    const slowStarted = new Promise<void>((resolveStarted) => {
      markStarted = resolveStarted
    })
    const slowHandler: MiddlewareHandler = (req, res, next) => {
      if (req.url === "/slow") {
        markStarted()
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/plain" })
          res.end("done")
        }, 250)
        return
      }
      return entry.handler(req, res, next)
    }
    const started = await serveWeb({
      config,
      clientDir,
      middlewareHandler: slowHandler,
      pages,
      installSignals: false,
      processRef,
    })
    try {
      const client = connect(socket)
      await new Promise<void>((resolveConnect, rejectConnect) => {
        client.once("connect", resolveConnect)
        client.once("error", rejectConnect)
      })
      client.write("GET /slow HTTP/1.1\r\nHost: localhost\r\n\r\n")
      await slowStarted
      const shutdown = started.shutdown()
      client.write("GET /health/ready HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
      const text = await new Promise<string>((resolveText, rejectText) => {
        let collected = ""
        client.on("data", (chunk: Buffer) => (collected += chunk.toString()))
        client.on("end", () => resolveText(collected))
        client.on("error", rejectText)
      })
      await shutdown
      expect(text).toContain("HTTP/1.1 503 Service Unavailable")
      expect(text).toContain('{"status":"unavailable","version":"')
      expect(text).toContain("HTTP/1.1 200 OK")
      expect(text).toContain("done")
      expect(exitCode).toBe(0)
      expect(stderr).toBe("")
    } finally {
      if (started.server.listening) await closeHttpServer(started.server)
      rmSync(socket, { force: true })
    }
  }, 20_000)

  it("writes a constant message and exits with code 1 when closing fails", async () => {
    const socket = join(TMP, "fail.sock")
    const config = configFor("production", socket)
    let exitCode: number | undefined
    let stderr = ""
    const processRef = {
      on: () => {},
      exit: (code: number) => {
        exitCode = code
      },
      stderr: {
        write: (chunk: string) => {
          stderr += chunk
        },
      },
    }
    const started = await serveWeb({
      config,
      clientDir,
      middlewareHandler: entry.handler,
      pages,
      installSignals: false,
      processRef,
    })
    const originalClose = started.server.close.bind(started.server)
    try {
      started.server.close = ((callback?: (error?: Error) => void) => {
        callback?.(new Error("close failed"))
        return started.server
      }) as typeof started.server.close
      await started.shutdown()
      expect(exitCode).toBe(1)
      expect(stderr).toBe("Web shutdown failed.\n")
    } finally {
      started.server.close = originalClose
      await new Promise<void>((resolveClose) => originalClose(() => resolveClose()))
      rmSync(socket, { force: true })
    }
  })

  const abortDownload = (
    socket: string,
    path: string,
    mode: "immediate" | "mid-body"
  ): Promise<void> =>
    new Promise((resolveAbort) => {
      const client = connect(socket, () => {
        client.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`)
        if (mode === "mid-body") {
          client.once("data", () => {
            client.destroy()
            resolveAbort()
          })
        } else {
          setTimeout(() => {
            client.destroy()
            resolveAbort()
          }, 5)
        }
      })
      client.on("error", () => resolveAbort())
    })

  const openClientFiles = (pid: number, roots = [clientDir]): string[] =>
    readdirSync(`/proc/${pid}/fd`).flatMap((entry) => {
      try {
        const target = readlinkSync(`/proc/${pid}/fd/${entry}`)
        return roots.some((root) => target.startsWith(`${root}/`)) ? [target] : []
      } catch {
        return []
      }
    })

  const waitForNoClientFiles = async (
    pid: number,
    roots = [clientDir],
    timeoutMs = 5_000
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const open = openClientFiles(pid, roots)
      if (open.length === 0) return
      if (Date.now() > deadline) {
        throw new Error(`client descriptors still open after ${timeoutMs} ms: ${open.join(", ")}`)
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 25))
    }
  }

  const createLargeClient = (): { directory: string; asset: string } => {
    const directory = join(TMP, `large-client-${Math.random().toString(16).slice(2)}`)
    cpSync(clientDir, directory, { recursive: true })
    const assetPath = join(directory, "_astro", "large-probe.js")
    // Larger than the socket buffer so aborted transfers still have a descriptor to close.
    writeFileSync(assetPath, Buffer.alloc(4 * 1024 * 1024, 0x61))
    return { directory, asset: "/_astro/large-probe.js" }
  }

  const abortManyDownloads = async (socket: string, largeAsset: string) => {
    await Promise.all([
      ...Array.from({ length: 60 }, () => abortDownload(socket, "/", "immediate")),
      ...Array.from({ length: 60 }, () => abortDownload(socket, largeAsset, "immediate")),
      ...Array.from({ length: 60 }, () => abortDownload(socket, "/pt-br", "mid-body")),
      ...Array.from({ length: 60 }, () => abortDownload(socket, largeAsset, "mid-body")),
      ...Array.from({ length: 60 }, () => abortDownload(socket, "/missing-page", "immediate")),
      ...Array.from({ length: 60 }, () => abortDownload(socket, "/missing-page", "mid-body")),
    ])
  }

  it("closes file descriptors when clients abort downloads and keeps serving", async () => {
    const { directory, asset: largeAsset } = createLargeClient()
    const socket = join(TMP, "fds.sock")
    const { child, stderr } = spawnProcess({
      socket,
      handlerMode: "normal",
      clientDirOverride: directory,
    })
    const exited = new Promise<number | null>((resolveExit) => child.once("exit", resolveExit))
    try {
      await waitForHealth(socket, child, stderr)
      const pid = child.pid
      if (pid === undefined) throw new Error("child has no pid")
      const roots = [directory, clientDir]
      expect(statSync(join(directory, largeAsset)).size).toBeGreaterThan(1024 * 1024)
      expect(openClientFiles(pid, roots)).toEqual([])

      await abortManyDownloads(socket, largeAsset)
      await waitForNoClientFiles(pid, roots)
      const head = await request(socket, largeAsset, "HEAD")
      expect(head.status).toBe(200)
      expect(head.body.equals(Buffer.alloc(0))).toBe(true)
      expect(head.headers["content-length"]).toBe(
        String(statSync(join(directory, largeAsset)).size)
      )
      await waitForNoClientFiles(pid, roots)
      const home = await request(socket, "/")
      expect(home.status).toBe(200)
      const health = await request(socket, "/health/ready")
      expect(health.status).toBe(200)

      child.kill("SIGTERM")
      expect(await exited).toBe(0)
      expect(stderr()).toBe("")
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      rmSync(socket, { force: true })
      rmSync(directory, { recursive: true, force: true })
    }
  }, 30_000)

  it("handles aborted downloads under a low descriptor limit", async () => {
    const { directory, asset: largeAsset } = createLargeClient()
    const socket = join(TMP, "low-fds.sock")
    const { child, stderr } = spawnProcess({
      socket,
      handlerMode: "normal",
      lowFdLimit: 64,
      clientDirOverride: directory,
    })
    const exited = new Promise<number | null>((resolveExit) => child.once("exit", resolveExit))
    try {
      await waitForHealth(socket, child, stderr)
      await abortManyDownloads(socket, largeAsset)
      const pid = child.pid
      if (pid === undefined) throw new Error("child has no pid")
      await waitForNoClientFiles(pid, [directory, clientDir])
      expect((await request(socket, "/")).status).toBe(200)
      expect((await request(socket, "/health/ready")).status).toBe(200)

      child.kill("SIGTERM")
      expect(await exited).toBe(0)
      expect(stderr()).toBe("")
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      rmSync(socket, { force: true })
      rmSync(directory, { recursive: true, force: true })
    }
  }, 30_000)

  it("enforces the configured shutdown timeout for a request that never finishes", async () => {
    const socket = join(TMP, "hang.sock")
    const eventFile = join(TMP, "hang.events")
    const { child, stderr } = spawnProcess({
      socket,
      handlerMode: "hang",
      timeoutMs: 3_000,
      eventFile,
    })
    const exited = new Promise<number | null>((resolveExit) => child.once("exit", resolveExit))
    try {
      await waitForHealth(socket, child, stderr)
      const hanging = request(socket, "/hang").catch(() => undefined)
      await waitForEvent(eventFile, "request", child, stderr)
      const started = Date.now()
      child.kill("SIGTERM")
      const exitCode = await exited
      const elapsed = Date.now() - started
      await hanging
      expect(exitCode, stderr()).toBe(0)
      expect(elapsed).toBeGreaterThanOrEqual(2_800)
      expect(elapsed).toBeLessThan(3_600)
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL")
      try {
        unlinkSync(socket)
      } catch {
        // The child may have left no socket after the forced exit.
      }
    }
  }, 20_000)
})
