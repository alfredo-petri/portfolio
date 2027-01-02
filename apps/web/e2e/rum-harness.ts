import { spawn, type ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import http from "node:http"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { checkoutBuild } from "../src/test/checkout-build.ts"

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

const BUILD_TIMEOUT_MS = 120_000
const READY_TIMEOUT_MS = 10_000
const PROBE_TIMEOUT_MS = 2_000
const REQUEST_TIMEOUT_MS = 10_000
const STOP_TIMEOUT_MS = 5_000
const OUTPUT_TIMEOUT_MS = 1_000
/** For a `beforeAll` that builds, with time to also start what it serves and to undo a failure. */
export const BUILD_HOOK_TIMEOUT_MS = BUILD_TIMEOUT_MS + 30_000

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** Whether `work` ended in time. */
const endsWithin = async (work: Promise<unknown>, timeoutMs: number): Promise<boolean> => {
  let limit: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<boolean>((resolveLimit) => {
        limit = setTimeout(() => resolveLimit(false), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(limit)
  }
}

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

const watchProcess = (
  command: string,
  args: string[],
  {
    cwd,
    env,
    stopTimeoutMs = STOP_TIMEOUT_MS,
  }: { cwd: string; env: NodeJS.ProcessEnv; stopTimeoutMs?: number }
) => {
  // In the process group of Playwright, which release-e2e.mts ends as a whole.
  const child: ChildProcess = spawn(command, args, {
    cwd,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  })
  let stderr = ""
  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk: string) => (stderr += chunk))
  const ended = new Promise<string>((resolveEnd) => {
    // One that could not begin may have no "exit". Any other error leaves it alive.
    child.on("error", (error) => {
      if (child.pid === undefined) resolveEnd(error.message)
    })
    child.once("exit", (code, signal) => resolveEnd(signal ?? `exit ${code}`))
  })
  const closed = new Promise<void>((resolveClose) => child.once("close", () => resolveClose()))
  const isAlive = () =>
    child.pid !== undefined && child.exitCode === null && child.signalCode === null
  return {
    child,
    stderr: () => stderr,
    ended,
    isAlive,
    endedError: async (problem: string): Promise<Error> => {
      const reason = await ended
      // What it wrote may arrive after its end.
      await endsWithin(closed, OUTPUT_TIMEOUT_MS)
      return new Error(`${problem} (${reason}): ${stderr}`)
    },
    stop: async (signals: NodeJS.Signals[] = ["SIGTERM", "SIGKILL"]): Promise<void> => {
      for (const signal of signals) {
        if (!isAlive()) return
        child.kill(signal)
        if (await endsWithin(ended, stopTimeoutMs)) return
      }
      if (isAlive()) throw new Error("a process did not end when it was killed")
    },
  }
}

// The choices of the build are only the ones given here, as in scripts/release-measure.mts.
const BUILD_VARIABLE =
  /^(?:WEB_|VERCEL|SERVICE_)|^(?:PUBLIC_ORIGIN|GITHUB_SHA|NODE_ENV|WRITE_AGAIN|TEST_ASTRO_CACHE_DIR)$/

const buildEnvironment = (rum: boolean): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !BUILD_VARIABLE.test(name))),
  ASTRO_TELEMETRY_DISABLED: "1",
  WEB_ADAPTER: "node",
  // Without the RUM the flag has to be absent: the build refuses any other value.
  ...(rum ? { WEB_RUM: "true" } : {}),
  PUBLIC_ORIGIN: ORIGIN,
  SERVICE_VERSION: VERSION,
  SERVICE_COMMIT_SHA: COMMIT,
})

/** Also true by another path, such as a link to the checkout. */
const isCheckout = (app: string): boolean => {
  const [given, own] = [app, APP].map((path) => statSync(path, { bigint: true }))
  return given?.dev === own?.dev && given?.ino === own?.ino
}

export type WebBuild = {
  outDir: string
  clientDir: string
  serverDir: string
  entryUrl: string
  cleanup: () => void
}

/**
 * `app` may be a disposable copy of the web, with other pages or content. Only a copy can leave the
 * browser RUM out, so that the pages of the checkout are always tested with it.
 */
export const buildNodeWeb = async (
  app = APP,
  { rum = true, timeoutMs = BUILD_TIMEOUT_MS }: { rum?: boolean; timeoutMs?: number } = {}
): Promise<WebBuild> => {
  // Before the check, which follows links: with one before `..`, the two could be other folders.
  const root = resolve(app)
  const ofCheckout = isCheckout(root)
  if (ofCheckout && !rum) {
    throw new Error("only a copy of the web can be built without the RUM")
  }
  // Always below the app, where the build finds its packages.
  const cache = ofCheckout ? CACHE : root
  const { outDir, cleanup } = await startTogether(async (defer) => {
    mkdirSync(cache, { recursive: true })
    const folder = mkdtempSync(join(cache, "web-rum-e2e-"))
    const remove = () => rmSync(folder, { recursive: true, force: true })
    defer(remove)
    // The checkout build owns both the output and its sibling cache under this folder.
    const outputDir = ofCheckout ? join(folder, "out") : folder
    const own = ofCheckout
      ? checkoutBuild(outputDir)
      : { args: ["build", "--outDir", outputDir], env: {} }
    const astro = join(root, "node_modules/.bin/astro")
    const build = watchProcess(astro, own.args, {
      cwd: root,
      env: { ...buildEnvironment(rum), ...own.env },
    })
    if (!(await endsWithin(build.ended, timeoutMs))) {
      await build.stop(["SIGKILL"])
      const output = ofCheckout ? "" : `: ${build.stderr()}`
      throw new Error(`the web build did not end in ${timeoutMs} ms${output}`)
    }
    if (build.child.exitCode !== 0) {
      // The checkout output may quote the site; copies only have invented content.
      if (ofCheckout) throw new Error(`the web build failed (${await build.ended})`)
      throw await build.endedError("the web build failed")
    }
    return { outDir: outputDir, cleanup: remove }
  })
  const serverDir = join(outDir, "server")
  return {
    outDir,
    clientDir: join(outDir, "client"),
    serverDir,
    entryUrl: pathToFileURL(join(serverDir, "entry.mjs")).href,
    cleanup,
  }
}

export type Response = { status: number; headers: http.IncomingHttpHeaders; body: Buffer }

/** The limit is of the whole answer, also of one that begins and never ends. */
export const requestSocket = (
  socket: string,
  path: string,
  init: {
    method?: string
    headers?: Record<string, string>
    body?: Buffer
    timeoutMs?: number
  } = {}
): Promise<Response> =>
  new Promise((resolveRequest, rejectRequest) => {
    const timeoutMs = init.timeoutMs ?? REQUEST_TIMEOUT_MS
    const signal = AbortSignal.timeout(timeoutMs)
    const reject = (error: Error) =>
      rejectRequest(signal.aborted ? new Error(`no whole answer in ${timeoutMs} ms`) : error)
    const req = http.request(
      {
        socketPath: socket,
        path,
        method: init.method ?? "GET",
        headers: init.headers,
        agent: false,
        signal,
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

const waitForHealthy = async (
  socket: string,
  { isAlive, endedError, stderr }: ReturnType<typeof watchProcess>,
  timeoutMs: number
) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!isAlive()) throw await endedError("child exited early")
    const left = deadline - Date.now()
    if (left <= 0) throw new Error(`child never became ready: ${stderr()}`)
    try {
      const probe = { timeoutMs: Math.min(left, PROBE_TIMEOUT_MS) }
      const response = await requestSocket(socket, "/health/ready", probe)
      if (response.status === 200) return
    } catch {
      // Socket not ready yet.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
}

export type StartedProcess = {
  child: ChildProcess
  stderr: () => string
  stop: () => Promise<void>
}

/** Gives a process once its socket answers. One that does not get there is stopped. */
export const startProcess = async ({
  command = process.execPath,
  args,
  cwd,
  env,
  socket,
  readyTimeoutMs = READY_TIMEOUT_MS,
  stopTimeoutMs,
}: {
  command?: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  socket: string
  readyTimeoutMs?: number
  stopTimeoutMs?: number
}): Promise<StartedProcess> => {
  const { child, stderr, close } = await startTogether(async (defer) => {
    const started = watchProcess(command, args, { cwd, env, stopTimeoutMs })
    defer(() => started.stop())
    await waitForHealthy(socket, started, readyTimeoutMs)
    return started
  })
  return { child, stderr, stop: close }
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
}): Promise<StartedProcess> =>
  startProcess({
    args: ["--import", WEB_REDIRECT, WEB_MAIN],
    cwd: APP,
    socket,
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
  })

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
}): Promise<StartedProcess> =>
  startProcess({
    args: ["--import", RUM_REDIRECT, RUM_MAIN],
    cwd: RUM_APP,
    socket,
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
  })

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

// The web and the gateway never redirect. The browser would follow one by itself, without passing
// by the proxy again, and a page or a RUM message could reach the real site.
const isRedirect = (status: number): boolean => status >= 300 && status < 400

/** A redirect is aborted. A RUM message is recorded whatever its end, with `null` for no answer. */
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
    const body = request.postDataBuffer() ?? undefined
    const record = (
      headers: BrowserPost["headers"],
      responseStatus: BrowserPost["responseStatus"],
      responseHeaders: BrowserPost["responseHeaders"]
    ) => {
      if (!isRum) return
      posts.push({
        url: request.url(),
        headers,
        body: body?.toString("utf8") ?? "",
        responseStatus,
        responseHeaders,
      })
    }
    if (!socket) {
      // Nothing is sent, so there are no final headers to wait for while the page may be closing.
      record(request.headers(), null, {})
      await route.abort()
      return
    }
    const allHeaders = Object.fromEntries(
      Object.entries(await request.allHeaders()).map(([key, value]) => [key.toLowerCase(), value])
    )
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(allHeaders)) {
      if (key === "content-length" || key === "connection") continue
      headers[key] = value
    }
    if (body) headers["content-length"] = String(body.byteLength)
    let response: Response
    try {
      response = await requestSocket(socket, `${url.pathname}${url.search}`, {
        method: request.method(),
        headers,
        ...(body ? { body } : {}),
      })
    } catch (error) {
      record(allHeaders, null, {})
      await route.abort()
      throw error
    }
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
    record(allHeaders, response.status, responseHeaders)
    if (isRedirect(response.status)) {
      await route.abort()
      return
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
  responseStatus: number | null
}

export type OriginHttpServer = {
  origin: string
  requests: CapturedHttpRequest[]
  close: () => Promise<void>
}

/** Like `installOriginProxy`, for a browser that reaches it over HTTP: what is aborted is cut. */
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
      const forward = await requestSocket(isRum ? gatewaySocket : webSocket, path, {
        method: request.method ?? "GET",
        headers,
        ...(body.byteLength > 0 ? { body } : {}),
      }).catch(() => undefined)
      if (isRum) {
        requests.push({
          method: request.method ?? "",
          path,
          headers: request.headers,
          body,
          text: body.toString("utf8"),
          responseStatus: forward?.status ?? null,
        })
      }
      if (!forward || isRedirect(forward.status)) {
        response.destroy()
        return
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
