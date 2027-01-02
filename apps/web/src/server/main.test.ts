import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { astroEnvironment, exitStatusOf } from "../test/app-copy.ts"
import { checkoutBuild } from "../test/checkout-build.ts"
import { TEST_CONTENT_MARK } from "./content-mark.ts"

const APP = resolve(import.meta.dirname, "../..")
const ROOT = resolve(APP, "../..")
const CACHE = join(APP, "node_modules/.cache")
mkdirSync(CACHE, { recursive: true })
const OUT_ROOT = mkdtempSync(join(CACHE, "web-main-build-"))
const OUT = join(OUT_ROOT, "node")
const TMP = mkdtempSync(join(tmpdir(), "web-main-"))
const SOCKETS = join(TMP, "sockets")
mkdirSync(SOCKETS, { recursive: true })
const MAIN = resolve(import.meta.dirname, "main.ts")
const REDIRECT_SOCKET = pathToFileURL(resolve(APP, "test/fixtures/redirect-socket.ts")).href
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

type Response = {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
  text: string
}

const request = (socket: string, path: string): Promise<Response> =>
  new Promise((resolveRequest, reject) => {
    const req = http.request({ socketPath: socket, path }, (res) => {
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

let child: ChildProcess | undefined

beforeAll(() => buildNode(APP, OUT), 180_000)

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const processToStop = child
    processToStop.kill("SIGKILL")
    await new Promise<void>((resolveExit) => processToStop.once("exit", () => resolveExit()))
  }
  rmSync(OUT_ROOT, { recursive: true, force: true })
  rmSync(TMP, { recursive: true, force: true })
})

const launchMain = (socket: string, extraEnv: Record<string, string> = {}) => {
  let stderr = ""
  const main = spawn(process.execPath, ["--import", REDIRECT_SOCKET, MAIN], {
    cwd: APP,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? "",
      NODE_OPTIONS: "--conditions=development",
      NODE_DISABLE_COMPILE_CACHE: "1",
      PORTFOLIO_RUNTIME_ENV: "development",
      DEPLOYMENT_ENVIRONMENT: "development",
      PUBLIC_ORIGIN: ORIGIN,
      WEB_SOCKET_PATH: "/run/portfolio/web/a.sock",
      TEST_WEB_SOCKET: socket,
      TEST_WEB_ENTRY_URL: pathToFileURL(join(OUT, "server", "entry.mjs")).href,
      TEST_WEB_SERVER_DIR: join(OUT, "server"),
      ...extraEnv,
    },
    stdio: ["ignore", "ignore", "pipe"],
  })
  main.stderr?.setEncoding("utf8")
  main.stderr?.on("data", (chunk: string) => (stderr += chunk))
  child = main
  return { child: main, stderr: () => stderr }
}

const waitForHealth = async (
  socket: string,
  main: ChildProcess,
  stderr: () => string,
  timeoutMs = 10_000
): Promise<Response> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (main.exitCode !== null || main.signalCode !== null) {
      throw new Error(
        `child exited early code=${main.exitCode} signal=${main.signalCode}: ${stderr()}`
      )
    }
    try {
      const response = await request(socket, "/health/ready")
      if (response.status === 200) return response
    } catch {
      // The socket may not be ready yet.
    }
    if (Date.now() > deadline) throw new Error(`web child did not become ready: ${stderr()}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
}

const waitForFile = async (
  path: string,
  main: ChildProcess,
  stderr: () => string,
  timeoutMs = 10_000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (main.exitCode !== null || main.signalCode !== null) {
      throw new Error(
        `child exited early code=${main.exitCode} signal=${main.signalCode}: ${stderr()}`
      )
    }
    if (Date.now() > deadline) throw new Error(`file never appeared: ${stderr()}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
}

const tcpListenersOwnedBy = (pid: number): string[] => {
  if (!existsSync(`/proc/${pid}/fd`)) return []
  const inodes = new Set<string>()
  for (const entry of readdirSync(`/proc/${pid}/fd`)) {
    try {
      const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${entry}`))
      if (match?.[1]) inodes.add(match[1])
    } catch {
      // A descriptor may disappear while it is inspected.
    }
  }
  const listeners: string[] = []
  for (const file of ["tcp", "tcp6"]) {
    let lines: string[]
    try {
      lines = readFileSync(`/proc/${pid}/net/${file}`, "utf8").trim().split("\n").slice(1)
    } catch {
      continue
    }
    for (const line of lines) {
      const columns = line.trim().split(/\s+/)
      if (columns.length >= 10 && columns[3] === "0A" && inodes.has(columns[9] ?? "")) {
        listeners.push(`${file}:${columns[1]}`)
      }
    }
  }
  return listeners
}

describe("build that this process serves", () => {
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

describe("web process entrypoint src/server/main.ts", () => {
  it("serves the default Node build without SERVICE_VERSION and exits cleanly on SIGTERM", async () => {
    const socket = join(SOCKETS, "main.sock")
    const { child: main, stderr } = launchMain(socket)
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit) =>
        main.once("exit", (code, signal) => resolveExit({ code, signal: signal ?? null }))
    )
    try {
      const health = await waitForHealth(socket, main, stderr)
      expect(JSON.parse(health.text)).toEqual({ status: "ok", version: VERSION })
      if (main.pid !== undefined) expect(tcpListenersOwnedBy(main.pid)).toEqual([])

      const home = await request(socket, "/")
      expect(home.status).toBe(200)
      expect(home.body.equals(readFileSync(join(OUT, "client", "index.html")))).toBe(true)

      const ptBr = await request(socket, "/pt-br")
      expect(ptBr.status).toBe(200)
      expect(ptBr.body.equals(readFileSync(join(OUT, "client", "pt-br", "index.html")))).toBe(true)

      main.kill("SIGTERM")
      expect(await exited).toEqual({ code: 0, signal: null })
      expect(stderr()).toBe("")
      expect(existsSync(socket)).toBe(false)
    } finally {
      if (main.exitCode === null && main.signalCode === null) main.kill("SIGKILL")
      rmSync(socket, { force: true })
    }
  }, 20_000)

  it("exits 1 before listening when the page list does not match the registry", async () => {
    const socket = join(SOCKETS, "pages.sock")
    const serverDir = mkdtempSync(join(TMP, "server-"))
    const pages = JSON.parse(readFileSync(join(OUT, "server", "pages.json"), "utf8")) as {
      home: Record<string, string>
    }
    pages.home.en = "/pt-br/sobre"
    writeFileSync(join(serverDir, "pages.json"), JSON.stringify(pages))
    const { child: main, stderr } = launchMain(socket, { TEST_WEB_SERVER_DIR: serverDir })
    try {
      const code = await new Promise<number | null>((resolveExit) => main.once("exit", resolveExit))
      expect(code).toBe(1)
      expect(stderr()).toContain("Invalid dist/server/pages.json")
      expect(existsSync(socket)).toBe(false)
    } finally {
      if (main.exitCode === null && main.signalCode === null) main.kill("SIGKILL")
      rmSync(socket, { force: true })
    }
  }, 20_000)

  it("never serves test content in production, whatever else is valid (CA-40)", async () => {
    const production = {
      PORTFOLIO_RUNTIME_ENV: "production",
      DEPLOYMENT_ENVIRONMENT: "production",
      SERVICE_VERSION: VERSION,
      SERVICE_COMMIT_SHA: COMMIT,
    }
    const marked = mkdtempSync(join(TMP, "server-"))
    cpSync(join(OUT, "server", "pages.json"), join(marked, "pages.json"))
    // Its name alone counts, also when nobody can read it.
    mkdirSync(join(marked, TEST_CONTENT_MARK))
    const start = async (name: string, env: Record<string, string>) => {
      const socket = join(SOCKETS, `${name}.sock`)
      const { child: main, stderr } = launchMain(socket, env)
      const exited = new Promise<number | null>((resolveExit) => main.once("exit", resolveExit))
      try {
        const robots = await Promise.race([
          exited.then(() => undefined),
          waitForHealth(socket, main, stderr).then(
            () => request(socket, "/"),
            () => undefined
          ),
        ])
        if (robots) {
          main.kill("SIGTERM")
          return { code: await exited, robots: robots.headers["x-robots-tag"], stderr: stderr() }
        }
        return { code: await exited, stderr: stderr(), socket: existsSync(socket) }
      } finally {
        if (main.exitCode === null && main.signalCode === null) main.kill("SIGKILL")
        rmSync(socket, { force: true })
      }
    }
    expect(await start("real", production)).toEqual({ code: 0, robots: undefined, stderr: "" })
    // Neither the environment nor its absence changes what the build recorded.
    const selectors: Record<string, string>[] = [{}, { WEB_CONTENT: "site" }]
    for (const selector of selectors) {
      const refused = await start("marked", {
        ...production,
        ...selector,
        TEST_WEB_SERVER_DIR: marked,
      })
      expect(refused).toMatchObject({ code: 1, socket: false })
      expect(refused.stderr).toContain("A build with test content must not run in production")
    }
    expect(
      await start("isolated", {
        ...production,
        PORTFOLIO_RUNTIME_ENV: "isolated",
        TEST_WEB_SERVER_DIR: marked,
      })
    ).toEqual({ code: 0, robots: "noindex", stderr: "" })
  }, 40_000)

  it("exits 0 when SIGTERM arrives while the socket bind is still starting", async () => {
    const socket = join(SOCKETS, "starting.sock")
    const marker = join(SOCKETS, "starting.marker")
    const { child: main, stderr } = launchMain(socket, {
      TEST_WEB_LISTEN_MARKER: marker,
      TEST_WEB_LISTEN_DELAY_MS: "10000",
    })
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit) =>
        main.once("exit", (code, signal) => resolveExit({ code, signal: signal ?? null }))
    )
    try {
      await waitForFile(marker, main, stderr)
      const started = Date.now()
      main.kill("SIGTERM")
      expect(await exited).toEqual({ code: 0, signal: null })
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(stderr()).toBe("")
      expect(existsSync(socket)).toBe(false)
    } finally {
      if (main.exitCode === null && main.signalCode === null) main.kill("SIGKILL")
      rmSync(socket, { force: true })
    }
  }, 20_000)

  it("exits 0 when SIGTERM arrives while the entry module is still loading", async () => {
    const socket = join(SOCKETS, "entry.sock")
    const marker = join(SOCKETS, "entry.marker")
    const { child: main, stderr } = launchMain(socket, {
      TEST_WEB_ENTRY_MARKER: marker,
      TEST_WEB_ENTRY_DELAY_MS: "10000",
    })
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit) =>
        main.once("exit", (code, signal) => resolveExit({ code, signal: signal ?? null }))
    )
    try {
      await waitForFile(marker, main, stderr)
      const started = Date.now()
      main.kill("SIGTERM")
      expect(await exited).toEqual({ code: 0, signal: null })
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(stderr()).toBe("")
      expect(existsSync(socket)).toBe(false)
    } finally {
      if (main.exitCode === null && main.signalCode === null) main.kill("SIGKILL")
      rmSync(socket, { force: true })
    }
  }, 20_000)

  it("refuses a second process on the same socket with WEB_SOCKET_PATH while the first keeps serving", async () => {
    const socket = join(SOCKETS, "occupied.sock")
    const first = launchMain(socket)
    const firstExited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit) =>
        first.child.once("exit", (code, signal) => resolveExit({ code, signal: signal ?? null }))
    )
    let second: ReturnType<typeof launchMain> | undefined
    try {
      await waitForHealth(socket, first.child, first.stderr)
      const secondRun = launchMain(socket)
      second = secondRun
      const secondExited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) =>
          secondRun.child.once("exit", (code, signal) =>
            resolveExit({ code, signal: signal ?? null })
          )
      )
      expect(await secondExited).toEqual({ code: 1, signal: null })
      expect(secondRun.stderr()).toContain("WEB_SOCKET_PATH")
      const health = await request(socket, "/health/ready")
      expect(health.status).toBe(200)
      expect(JSON.parse(health.text)).toEqual({ status: "ok", version: VERSION })
      first.child.kill("SIGTERM")
      expect(await firstExited).toEqual({ code: 0, signal: null })
      expect(first.stderr()).toBe("")
    } finally {
      for (const processToStop of [first.child, second?.child]) {
        if (processToStop && processToStop.exitCode === null && processToStop.signalCode === null) {
          processToStop.kill("SIGKILL")
          await new Promise<void>((resolveExit) => processToStop.once("exit", () => resolveExit()))
        }
      }
      rmSync(socket, { force: true })
    }
  }, 20_000)
})
