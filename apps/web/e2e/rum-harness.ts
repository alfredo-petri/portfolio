import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import http from "node:http"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

export const ORIGIN = "https://alfredopetri.dev.br"
export const VERSION = (
  JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as {
    version: string
  }
).version
export const COMMIT = "a".repeat(40)
export const RUM_MODES = ["production", "preview", "isolated"] as const
export type RumMode = (typeof RUM_MODES)[number] | "development"

const APP = resolve(import.meta.dirname, "..")
const ROOT = resolve(APP, "../..")
const CACHE = join(APP, "node_modules/.cache")
const WEB_MAIN = join(APP, "src/server/main.ts")
const WEB_REDIRECT = pathToFileURL(join(APP, "test/fixtures/redirect-socket.ts")).href
const RUM_APP = join(ROOT, "apps/rum-gateway")
const RUM_MAIN = join(RUM_APP, "src/main.ts")
const RUM_REDIRECT = pathToFileURL(join(RUM_APP, "test/fixtures/redirect-socket.ts")).href

const BUILD_KEYS = [
  "WEB_ADAPTER",
  "WEB_RUM",
  "WEB_CONTENT",
  "VERCEL",
  "VERCEL_ENV",
  "VERCEL_GIT_COMMIT_SHA",
  "GITHUB_SHA",
  "SERVICE_VERSION",
  "SERVICE_COMMIT_SHA",
  "PUBLIC_ORIGIN",
  "NODE_ENV",
]

/** For a `beforeAll` that builds, with time to also start what it serves and to undo a failure. */
export const BUILD_HOOK_TIMEOUT_MS = 150_000

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Starts things that are closed together. `defer` takes how to undo each one, and the last one goes
 * first. If one does not start, the others are undone before the error goes on.
 */
export const startTogether = async <T extends object>(
  start: (defer: (undo: () => unknown) => void) => Promise<T>
): Promise<T & { close: () => Promise<void> }> => {
  const undos: (() => unknown)[] = []
  const undoAll = async (): Promise<void> => {
    const failures: unknown[] = []
    for (const undo of undos.reverse()) {
      try {
        await undo()
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, failures.map(messageOf).join("; "))
    }
  }
  let closing: Promise<void> | undefined
  const close = () => (closing ??= undoAll())
  try {
    const started = await start((undo) => {
      undos.push(undo)
    })
    return { ...started, close }
  } catch (error) {
    await close().catch((failure: unknown) => {
      throw new AggregateError([error, failure], `${messageOf(error)}; ${messageOf(failure)}`)
    })
    throw error
  }
}

export type WebBuild = {
  outDir: string
  clientDir: string
  serverDir: string
  entryUrl: string
  cleanup: () => void
}

/** `app` may be a disposable copy of the web, with other pages or content. */
export const buildNodeWeb = (app = APP, { rum = true }: { rum?: boolean } = {}): WebBuild => {
  // Always below the app, where the build finds its packages.
  const cache = app === APP ? CACHE : app
  mkdirSync(cache, { recursive: true })
  const outDir = mkdtempSync(join(cache, "web-rum-e2e-"))
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !BUILD_KEYS.includes(key))
  )
  execFileSync(join(app, "node_modules/.bin/astro"), ["build", "--outDir", outDir], {
    cwd: app,
    env: {
      ...base,
      ASTRO_TELEMETRY_DISABLED: "1",
      WEB_ADAPTER: "node",
      // Without the RUM the flag has to be absent: the build refuses any other value.
      ...(rum ? { WEB_RUM: "true" } : {}),
      PUBLIC_ORIGIN: ORIGIN,
      SERVICE_VERSION: VERSION,
      SERVICE_COMMIT_SHA: COMMIT,
    },
    stdio: "pipe",
  })
  const serverDir = join(outDir, "server")
  return {
    outDir,
    clientDir: join(outDir, "client"),
    serverDir,
    entryUrl: pathToFileURL(join(serverDir, "entry.mjs")).href,
    cleanup: () => rmSync(outDir, { recursive: true, force: true }),
  }
}

export type Response = { status: number; headers: http.IncomingHttpHeaders; body: Buffer }

export const requestSocket = (
  socket: string,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}
): Promise<Response> =>
  new Promise((resolveRequest, reject) => {
    const req = http.request(
      {
        socketPath: socket,
        path,
        method: init.method ?? "GET",
        headers: init.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () =>
          resolveRequest({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        )
        res.on("error", reject)
      }
    )
    req.on("error", reject)
    if (init.body) req.end(init.body)
    else req.end()
  })

const waitForHealthy = async (socket: string, child: ChildProcess, stderr: () => string) => {
  const deadline = Date.now() + 10_000
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`child exited early: ${stderr()}`)
    }
    try {
      const response = await requestSocket(socket, "/health/ready")
      if (response.status === 200) return
    } catch {
      // Socket not ready yet.
    }
    if (Date.now() > deadline) throw new Error(`child never became ready: ${stderr()}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
}

export type StartedProcess = {
  child: ChildProcess
  stderr: () => string
  stop: () => Promise<void>
}

const stopProcess = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill("SIGTERM")
  const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()))
  await Promise.race([
    exited,
    new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 5_000)),
  ])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL")
    await new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()))
  }
}

export const startWebProcess = async ({
  mode,
  socket,
  build,
  publicOrigin = ORIGIN,
  deploymentEnvironment = "production",
}: {
  mode: RumMode
  socket: string
  build: WebBuild
  publicOrigin?: string
  deploymentEnvironment?: string
}): Promise<StartedProcess> => {
  let stderr = ""
  const child = spawn(process.execPath, ["--import", WEB_REDIRECT, WEB_MAIN], {
    cwd: APP,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? "",
      NODE_OPTIONS: "--conditions=development",
      NODE_DISABLE_COMPILE_CACHE: "1",
      PORTFOLIO_RUNTIME_ENV: mode,
      DEPLOYMENT_ENVIRONMENT: deploymentEnvironment,
      SERVICE_VERSION: VERSION,
      SERVICE_COMMIT_SHA: COMMIT,
      PUBLIC_ORIGIN: publicOrigin,
      WEB_SOCKET_PATH: "/run/portfolio/web/a.sock",
      TEST_WEB_SOCKET: socket,
      TEST_WEB_ENTRY_URL: build.entryUrl,
      TEST_WEB_SERVER_DIR: build.serverDir,
    },
    stdio: ["ignore", "ignore", "pipe"],
  })
  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk: string) => (stderr += chunk))
  await waitForHealthy(socket, child, () => stderr)
  return { child, stderr: () => stderr, stop: () => stopProcess(child) }
}

export type Collector = {
  url: string
  requests: { headers: http.IncomingHttpHeaders; body: Buffer; text: string; json: unknown }[]
  close: () => Promise<void>
}

export const startCollector = async (): Promise<Collector> => {
  const requests: Collector["requests"] = []
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const body = Buffer.concat(chunks)
      let json: unknown
      try {
        json = JSON.parse(body.toString("utf8"))
      } catch {
        json = undefined
      }
      requests.push({
        headers: request.headers,
        body,
        text: body.toString("utf8"),
        json,
      })
      response.writeHead(200, { "content-type": "application/json" }).end("{}")
    })
  })
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolveListen())
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("collector has no TCP address")
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    },
  }
}

export const startGatewayProcess = async ({
  mode,
  socket,
  collectorUrl,
  webOrigins = [ORIGIN],
  deploymentEnvironment = "production",
}: {
  mode: RumMode
  socket: string
  collectorUrl: string
  webOrigins?: string[]
  deploymentEnvironment?: string
}): Promise<StartedProcess> => {
  let stderr = ""
  const child = spawn(process.execPath, ["--import", RUM_REDIRECT, RUM_MAIN], {
    cwd: RUM_APP,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? "",
      NODE_OPTIONS: "--conditions=development",
      NODE_DISABLE_COMPILE_CACHE: "1",
      PORTFOLIO_RUNTIME_ENV: mode,
      DEPLOYMENT_ENVIRONMENT: deploymentEnvironment,
      SERVICE_VERSION: VERSION,
      SERVICE_COMMIT_SHA: COMMIT,
      WEB_ORIGINS: webOrigins.join(","),
      RUM_GATEWAY_SOCKET_PATH: "/run/portfolio/rum/a.sock",
      TEST_RUM_SOCKET: socket,
      OTEL_EXPORTER_OTLP_ENDPOINT: collectorUrl,
    },
    stdio: ["ignore", "ignore", "pipe"],
  })
  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk: string) => (stderr += chunk))
  await waitForHealthy(socket, child, () => stderr)
  return { child, stderr: () => stderr, stop: () => stopProcess(child) }
}

export const tempSocket = (prefix: string): { socket: string; cleanup: () => void } => {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  return {
    socket: join(directory, "a.sock"),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  }
}

export type BrowserPost = {
  url: string
  headers: Record<string, string>
  body: string
  responseStatus: number | null
  responseHeaders: Record<string, string>
}

export const installOriginProxy = async (
  context: import("@playwright/test").BrowserContext,
  {
    webSocket,
    gatewaySocket,
    posts,
    origin = ORIGIN,
  }: {
    webSocket: string
    gatewaySocket?: string
    posts: BrowserPost[]
    origin?: string
  }
): Promise<void> => {
  await context.route(`${origin}/**`, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const isRum = url.pathname === "/rum/v1/traces" && request.method() === "POST"
    const socket = isRum ? gatewaySocket : webSocket
    if (!socket) {
      await route.abort()
      return
    }
    const body = request.postDataBuffer() ?? undefined
    const allHeaders = Object.fromEntries(
      Object.entries(await request.allHeaders()).map(([key, value]) => [key.toLowerCase(), value])
    )
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(allHeaders)) {
      if (key === "content-length" || key === "connection") continue
      headers[key] = value
    }
    if (body) headers["content-length"] = String(body.byteLength)
    const response = await requestSocket(socket, `${url.pathname}${url.search}`, {
      method: request.method(),
      headers,
      ...(body ? { body } : {}),
    })
    const responseHeaders: Record<string, string> = {}
    for (const [key, value] of Object.entries(response.headers)) {
      if (
        value === undefined ||
        key === "content-length" ||
        key === "transfer-encoding" ||
        key === "connection"
      ) {
        continue
      }
      responseHeaders[key] = Array.isArray(value) ? value.join(", ") : value
    }
    if (isRum) {
      posts.push({
        url: request.url(),
        headers: allHeaders,
        body: body?.toString("utf8") ?? "",
        responseStatus: response.status,
        responseHeaders,
      })
    }
    await route.fulfill({
      status: response.status,
      headers: responseHeaders,
      body: response.body,
    })
  })
}

export type CapturedHttpRequest = {
  method: string
  path: string
  headers: http.IncomingHttpHeaders
  body: Buffer
  text: string
  responseStatus: number
}

export type OriginHttpServer = {
  origin: string
  requests: CapturedHttpRequest[]
  close: () => Promise<void>
}

export const startOriginHttpServer = async ({
  webSocket,
  gatewaySocket,
}: {
  webSocket: string
  gatewaySocket: string
}): Promise<OriginHttpServer> => {
  const requests: CapturedHttpRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", async () => {
      const body = Buffer.concat(chunks)
      const path = request.url ?? "/"
      const isRum = path === "/rum/v1/traces" && request.method === "POST"
      const headers: Record<string, string> = {}
      for (const [key, value] of Object.entries(request.headers)) {
        if (value === undefined || key === "content-length" || key === "connection") continue
        headers[key] = Array.isArray(value) ? value.join(", ") : value
      }
      if (body.byteLength > 0) headers["content-length"] = String(body.byteLength)
      try {
        const forward = await requestSocket(isRum ? gatewaySocket : webSocket, path, {
          method: request.method ?? "GET",
          headers,
          ...(body.byteLength > 0 ? { body } : {}),
        })
        if (isRum) {
          requests.push({
            method: request.method ?? "",
            path,
            headers: request.headers,
            body,
            text: body.toString("utf8"),
            responseStatus: forward.status,
          })
        }
        const responseHeaders: Record<string, string | string[]> = {}
        for (const [key, value] of Object.entries(forward.headers)) {
          if (
            value === undefined ||
            key === "content-length" ||
            key === "transfer-encoding" ||
            key === "connection"
          ) {
            continue
          }
          responseHeaders[key] = value
        }
        response.writeHead(forward.status, responseHeaders)
        response.end(forward.body)
      } catch {
        response.destroy()
      }
    })
  })
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolveListen())
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("test origin has no TCP address")
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    },
  }
}
