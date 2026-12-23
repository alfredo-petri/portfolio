import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs"
import http from "node:http"
import { createServer as createNetServer, connect } from "node:net"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createWebHandler, type MiddlewareHandler } from "./app.ts"
import { loadWebConfig, type WebConfig } from "./config.ts"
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
const SERVICE_KEYS = [
  "WEB_ADAPTER",
  "VERCEL_ENV",
  "VERCEL_GIT_COMMIT_SHA",
  "GITHUB_SHA",
  "SERVICE_VERSION",
  "SERVICE_COMMIT_SHA",
  "PUBLIC_ORIGIN",
]

let clientDir: string
let entry: { handler: MiddlewareHandler }

beforeAll(async () => {
  const outDir = join(OUT, "node")
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !SERVICE_KEYS.includes(key))
  )
  execFileSync("pnpm", ["exec", "astro", "build", "--outDir", outDir], {
    cwd: APP,
    env: {
      ...base,
      ASTRO_TELEMETRY_DISABLED: "1",
      WEB_ADAPTER: "node",
      PUBLIC_ORIGIN: ORIGIN,
      SERVICE_VERSION: VERSION,
      SERVICE_COMMIT_SHA: COMMIT,
    },
    stdio: "pipe",
  })
  clientDir = join(outDir, "client")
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
    installSignals: false,
  })
  try {
    await run(socket, config)
  } finally {
    await new Promise<void>((resolveClose) => started.server.close(() => resolveClose()))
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
        expect(root.text).not.toContain('name="robots"')
        expect(root.text).toContain(`name="version" content="${VERSION}+${COMMIT}"`)

        const ptBr = await request(socket, "/pt-br")
        expect(ptBr.status).toBe(200)
        expect(ptBr.body.equals(blog)).toBe(true)
        expect(ptBr.headers.location).toBeUndefined()
        expect(ptBr.text).not.toContain('name="robots"')

        const missing = await request(socket, "/missing")
        expect(missing.status).toBe(404)
        expect(missing.body.equals(notFound)).toBe(true)
        expect(missing.text).toContain('<meta name="robots" content="noindex">')
        expect(missing.text).toContain('href="/pt-br"')
        expect(missing.text).toContain('href="/"')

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
        expect(response.text, path).not.toContain('"name": "portfolio"')
      }
      const malformed = await request(socket, "/%zz")
      expect(malformed.status).toBe(400)
    })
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
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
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
      await new Promise<void>((resolveClose) => started.server.close(() => resolveClose()))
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
      installSignals: false,
    })
    await new Promise<void>((resolveClose) => restarted.server.close(() => resolveClose()))
    try {
      unlinkSync(stale)
    } catch {
      // The restarted listener removed the socket on close.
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

  const spawnProcess = (socket: string, handlerMode: string, timeoutMs = 3_000) => {
    let stderr = ""
    const entryUrl = pathToFileURL(join(OUT, "node", "server", "entry.mjs")).href
    const processUrl = pathToFileURL(resolve(import.meta.dirname, "process.ts")).href
    const configUrl = pathToFileURL(resolve(import.meta.dirname, "config.ts")).href
    const code = `
      import { pathToFileURL } from "node:url"
      const { serveWeb } = await import(${JSON.stringify(processUrl)})
      const { loadWebConfig } = await import(${JSON.stringify(configUrl)})
      const entry = await import(${JSON.stringify(entryUrl)})
      const config = loadWebConfig(process.env)
      const effective = { ...config, listen: { kind: "socket", path: ${JSON.stringify(socket)} } }
      const handlerMode = ${JSON.stringify(handlerMode)}
      const handler = handlerMode === "slow"
        ? (req, res) => {
            if (req.url === "/slow") {
              setTimeout(() => { res.writeHead(200, { "content-type": "text/plain" }); res.end("done") }, 250)
              return
            }
            return entry.handler(req, res)
          }
        : handlerMode === "hang"
          ? (req, res) => {
              if (req.url === "/hang") return
              return entry.handler(req, res)
            }
          : entry.handler
      await serveWeb({ config: effective, clientDir: ${JSON.stringify(clientDir)}, middlewareHandler: handler })
    `
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: APP,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        TMPDIR: process.env.TMPDIR ?? "",
        PORTFOLIO_RUNTIME_ENV: "production",
        DEPLOYMENT_ENVIRONMENT: "production",
        SERVICE_VERSION: VERSION,
        SERVICE_COMMIT_SHA: COMMIT,
        PUBLIC_ORIGIN: ORIGIN,
        WEB_SOCKET_PATH: "/run/portfolio/web/a.sock",
        SHUTDOWN_TIMEOUT_MS: String(timeoutMs),
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    return { child, stderr: () => stderr }
  }

  it("finishes an in-flight request and exits cleanly on repeated SIGTERM before the timer", async () => {
    const socket = join(TMP, "stop.sock")
    const { child, stderr } = spawnProcess(socket, "slow", 4_000)
    const exited = new Promise<number | null>((resolveExit) => child.once("exit", resolveExit))
    try {
      await waitForHealth(socket, child, stderr)
      const pending = request(socket, "/slow")
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
      const started = Date.now()
      child.kill("SIGTERM")
      child.kill("SIGINT")
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
      const refused = await request(socket, "/health/live").catch(
        (error: NodeJS.ErrnoException) => error
      )
      expect(refused).toBeInstanceOf(Error)
      expect(["ECONNREFUSED", "ENOENT"]).toContain((refused as NodeJS.ErrnoException).code)
      const response = await pending
      expect(response.status, stderr()).toBe(200)
      expect(response.text).toBe("done")
      const exitCode = await exited
      const elapsed = Date.now() - started
      expect(exitCode, stderr()).toBe(0)
      expect(elapsed).toBeGreaterThanOrEqual(200)
      expect(elapsed).toBeLessThan(2_000)
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL")
      try {
        unlinkSync(socket)
      } catch {
        // The child removed the socket during graceful shutdown.
      }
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

  it("enforces the configured shutdown timeout for a request that never finishes", async () => {
    const socket = join(TMP, "hang.sock")
    const { child, stderr } = spawnProcess(socket, "hang", 3_000)
    const exited = new Promise<number | null>((resolveExit) => child.once("exit", resolveExit))
    try {
      await waitForHealth(socket, child, stderr)
      const hanging = request(socket, "/hang").catch(() => undefined)
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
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
