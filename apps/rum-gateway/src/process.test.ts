import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { connect, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { afterEach, describe, expect, it } from "vitest"

import { createGatewayLifecycle, type ProcessLike } from "./process.ts"
import { startCollector } from "./testing/collector.ts"
import {
  COMMIT,
  ORIGIN,
  VERSION,
  browserTracePayloads,
  parseRawBody,
  parseRawStatus,
  request,
  startTestGateway,
  validPayload,
  waitFor,
} from "./testing/gateway.ts"

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type FakeServer = Server & {
  finishClose: (error?: Error) => void
  closeCalled: boolean
}

const createFakeServer = (listening = true): FakeServer => {
  let callback: ((error?: Error) => void) | undefined
  const server = {
    listening,
    closeCalled: false,
    close(next: (error?: Error) => void) {
      server.closeCalled = true
      callback = next
    },
    finishClose(error?: Error) {
      callback?.(error)
    },
  } as unknown as FakeServer
  return server
}

const createFakeProcess = () => {
  const listeners = new Map<string, (() => void)[]>()
  const exits: number[] = []
  let stderr = ""
  const processRef: ProcessLike & {
    emit: (signal: "SIGTERM" | "SIGINT") => void
    exits: () => number[]
    stderrText: () => string
  } = {
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return processRef
    },
    exit(code) {
      exits.push(code)
    },
    stderr: {
      write(chunk: string) {
        stderr += chunk
        return true
      },
    },
    emit(signal) {
      for (const listener of listeners.get(signal) ?? []) listener()
    },
    exits: () => exits,
    stderrText: () => stderr,
  }
  return processRef
}

describe("createGatewayLifecycle", () => {
  it("drains once, ignores repeated signals and closes cleanly with code 0", async () => {
    const processRef = createFakeProcess()
    const server = createFakeServer()
    const lifecycle = createGatewayLifecycle({ shutdownTimeoutMs: 1_000, processRef })
    let drained = 0
    let after = 0
    lifecycle.bind(
      server,
      () => {
        drained++
      },
      async () => {
        after++
      }
    )
    processRef.emit("SIGTERM")
    processRef.emit("SIGTERM")
    processRef.emit("SIGINT")
    expect(drained).toBe(1)
    expect(server.closeCalled).toBe(true)
    server.finishClose()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(after).toBe(1)
    expect(processRef.exits()).toEqual([0])
    expect(processRef.stderrText()).toBe("")
  })

  it("writes a fixed message and exits 1 when closing fails", async () => {
    const processRef = createFakeProcess()
    const server = createFakeServer()
    const lifecycle = createGatewayLifecycle({ shutdownTimeoutMs: 1_000, processRef })
    lifecycle.bind(
      server,
      () => {},
      async () => {}
    )
    const closing = lifecycle.shutdown()
    server.finishClose(new Error("secret detail"))
    await closing
    expect(processRef.exits()).toEqual([1])
    expect(processRef.stderrText()).toBe("RUM gateway shutdown failed.\n")
    expect(processRef.stderrText()).not.toContain("secret detail")
  })

  it("exits 0 at the shutdown ceiling when the close callback never arrives", async () => {
    const processRef = createFakeProcess()
    const server = createFakeServer()
    const lifecycle = createGatewayLifecycle({ shutdownTimeoutMs: 30, processRef })
    lifecycle.bind(
      server,
      () => {},
      async () => {}
    )
    const started = Date.now()
    await lifecycle.shutdown()
    expect(Date.now() - started).toBeGreaterThanOrEqual(20)
    expect(processRef.exits()).toEqual([0])
    expect(processRef.stderrText()).toBe("")
  })

  it("flushes and exits 0 when a signal arrives before listening", async () => {
    const processRef = createFakeProcess()
    const server = createFakeServer(false)
    const lifecycle = createGatewayLifecycle({ shutdownTimeoutMs: 1_000, processRef })
    let drained = 0
    let flushed = 0
    lifecycle.bind(
      server,
      () => {
        drained++
      },
      async () => {
        flushed++
      }
    )
    processRef.emit("SIGINT")
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(drained).toBe(1)
    expect(flushed).toBe(1)
    expect(processRef.exits()).toEqual([0])
  })
})

describe("gateway health and drain readiness", () => {
  it("reports live 200 and ready 503 when readiness is false", async () => {
    const collector = await startCollector()
    cleanups.push(async () => {
      await collector.close()
    })
    const test = await startTestGateway({
      collectorUrl: collector.url,
      serve: { isReady: () => false },
    })
    cleanups.push(async () => {
      await test.close()
    })
    const live = await request(test.socket, { method: "GET", path: "/health/live" })
    expect(live.status).toBe(200)
    const ready = await request(test.socket, { method: "GET", path: "/health/ready" })
    expect(ready.status).toBe(503)
    expect(JSON.parse(ready.text)).toEqual({ status: "unavailable", version: VERSION })
  })
})

const APP = resolve(import.meta.dirname, "..")
const MAIN = resolve(import.meta.dirname, "main.ts")
const REDIRECT_SOCKET = pathToFileURL(resolve(APP, "test/fixtures/redirect-socket.ts")).href

let child: ChildProcess | undefined

const tempDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "rum-process-"))
  cleanups.push(() => {
    rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

const launchMain = (
  socket: string,
  collectorUrl: string,
  extraEnv: Record<string, string> = {}
) => {
  let stderr = ""
  const main = spawn(process.execPath, ["--import", REDIRECT_SOCKET, MAIN], {
    cwd: APP,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? "",
      NODE_OPTIONS: "--conditions=development",
      NODE_DISABLE_COMPILE_CACHE: "1",
      PORTFOLIO_RUNTIME_ENV: "production",
      DEPLOYMENT_ENVIRONMENT: "production",
      SERVICE_VERSION: VERSION,
      SERVICE_COMMIT_SHA: COMMIT,
      WEB_ORIGINS: ORIGIN,
      RUM_GATEWAY_SOCKET_PATH: "/run/portfolio/rum/a.sock",
      TEST_RUM_SOCKET: socket,
      OTEL_EXPORTER_OTLP_ENDPOINT: collectorUrl,
      ...extraEnv,
    },
    stdio: ["ignore", "ignore", "pipe"],
  })
  main.stderr?.setEncoding("utf8")
  main.stderr?.on("data", (chunk: string) => (stderr += chunk))
  child = main
  cleanups.push(async () => {
    if (main.exitCode === null && main.signalCode === null) {
      main.kill("SIGKILL")
      await new Promise<void>((resolveExit) => main.once("exit", () => resolveExit()))
    }
  })
  return { child: main, stderr: () => stderr }
}

const waitForHealth = async (
  socket: string,
  main: ChildProcess,
  stderr: () => string,
  timeoutMs = 10_000
) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (main.exitCode !== null || main.signalCode !== null) {
      throw new Error(
        `child exited early code=${main.exitCode} signal=${main.signalCode}: ${stderr()}`
      )
    }
    try {
      const response = await request(socket, { method: "GET", path: "/health/ready" })
      if (response.status === 200) return response
    } catch {
      // Not ready yet.
    }
    if (Date.now() > deadline) throw new Error(`gateway child did not become ready: ${stderr()}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

describe("gateway process entrypoint", () => {
  it("serves a private 0660 socket, forwards a valid payload, drains repeated signals and exits 0", async () => {
    const collector = await startCollector((_req, res, body) => {
      if (body.includes("portfolio-web")) {
        // Hold the valid request so the drain has something in flight.
        setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end("{}"), 150)
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end("{}")
      }
    })
    cleanups.push(async () => {
      await collector.close()
    })
    const dir = tempDirectory()
    const socket = join(dir, "gateway.sock")
    const { child: main, stderr } = launchMain(socket, collector.url)
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      main.once("exit", (code, signal) => resolve({ code, signal: signal ?? null }))
    )
    try {
      await waitForHealth(socket, main, stderr)
      expect(statSync(socket).mode & 0o777).toBe(0o660)
      const payload = JSON.stringify(validPayload())
      const first = request(socket, {
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: payload,
      })
      await waitFor(() => collector.requests.some((item) => item.text.includes("portfolio-web")))
      main.kill("SIGTERM")
      main.kill("SIGINT")
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(main.exitCode === null && main.signalCode === null).toBe(true)
      await expect(
        request(socket, {
          headers: { "content-type": "application/json" },
          body: payload,
        })
      ).rejects.toThrow()
      expect((await first).status).toBe(200)
      expect(await exited).toEqual({ code: 0, signal: null })
      expect(stderr()).toBe("")
      expect(existsSync(socket)).toBe(false)
    } finally {
      if (main.exitCode === null && main.signalCode === null) main.kill("SIGKILL")
      rmSync(socket, { force: true })
    }
  }, 20_000)

  it("exits 0 when a signal arrives while the socket bind is still starting", async () => {
    const collector = await startCollector()
    cleanups.push(async () => {
      await collector.close()
    })
    const dir = tempDirectory()
    const socket = join(dir, "starting.sock")
    const marker = join(dir, "starting.marker")
    const { child: main, stderr } = launchMain(socket, collector.url, {
      TEST_RUM_LISTEN_MARKER: marker,
      TEST_RUM_LISTEN_DELAY_MS: "10000",
    })
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      main.once("exit", (code, signal) => resolve({ code, signal: signal ?? null }))
    )
    try {
      await waitFor(() => existsSync(marker), 5_000)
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

  it("refuses to start when the socket path is a regular file and leaves it untouched", async () => {
    const collector = await startCollector()
    cleanups.push(async () => {
      await collector.close()
    })
    const dir = tempDirectory()
    const socket = join(dir, "not-a-socket")
    writeFileSync(socket, "keep-me")
    const { child: main, stderr } = launchMain(socket, collector.url)
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      main.once("exit", (code, signal) => resolve({ code, signal: signal ?? null }))
    )
    expect(await exited).toEqual({ code: 1, signal: null })
    expect(stderr()).toContain("RUM_GATEWAY_SOCKET_PATH is not a socket")
    expect(existsSync(socket)).toBe(true)
    expect(stderr()).not.toContain("keep-me")
  }, 20_000)

  it("loads validated contingency version pairs from RUM_VERSION_ALLOWLIST and rejects cross combinations", async () => {
    const collector = await startCollector()
    cleanups.push(async () => {
      await collector.close()
    })
    const observed = { serviceVersion: "1.2.4", vcsRevision: "f".repeat(40) }
    const dir = tempDirectory()
    const socket = join(dir, "allowlist.sock")
    const { child: main, stderr } = launchMain(socket, collector.url, {
      RUM_VERSION_ALLOWLIST: `${observed.serviceVersion}:${observed.vcsRevision}`,
    })
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      main.once("exit", (code, signal) => resolve({ code, signal: signal ?? null }))
    )
    try {
      await waitForHealth(socket, main, stderr)
      const post = (version: string, revision: string) =>
        request(socket, {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(validPayload({ version, revision })),
        })
      expect((await post(VERSION, COMMIT)).status).toBe(200)
      expect((await post(observed.serviceVersion, observed.vcsRevision)).status).toBe(200)
      expect((await post(VERSION, observed.vcsRevision)).status).toBe(400)
      expect((await post(observed.serviceVersion, COMMIT)).status).toBe(400)
      expect(browserTracePayloads(collector.requests)).toHaveLength(2)
      main.kill("SIGTERM")
      expect(await exited).toEqual({ code: 0, signal: null })
      expect(stderr()).toBe("")
    } finally {
      if (main.exitCode === null && main.signalCode === null) main.kill("SIGKILL")
      rmSync(socket, { force: true })
    }
  }, 20_000)

  it("refuses an invalid RUM_VERSION_ALLOWLIST before listening without echoing its value", async () => {
    const collector = await startCollector()
    cleanups.push(async () => {
      await collector.close()
    })
    const dir = tempDirectory()
    const socket = join(dir, "bad-allowlist.sock")
    const invalid = "1.2.4:secret-allowlist-value"
    const { child: main, stderr } = launchMain(socket, collector.url, {
      RUM_VERSION_ALLOWLIST: invalid,
    })
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      main.once("exit", (code, signal) => resolve({ code, signal: signal ?? null }))
    )
    expect(await exited).toEqual({ code: 1, signal: null })
    expect(stderr()).toContain("RUM_VERSION_ALLOWLIST")
    expect(stderr()).not.toContain("secret-allowlist-value")
    expect(existsSync(socket)).toBe(false)
  }, 20_000)

  it("finishes an accepted request whose body is still in progress when SIGTERM arrives", async () => {
    const collector = await startCollector()
    cleanups.push(async () => {
      await collector.close()
    })
    const dir = tempDirectory()
    const socket = join(dir, "drain-body.sock")
    const { child: main, stderr } = launchMain(socket, collector.url)
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      main.once("exit", (code, signal) => resolve({ code, signal: signal ?? null }))
    )
    try {
      await waitForHealth(socket, main, stderr)
      const payload = JSON.stringify(validPayload())
      const client = connect(socket)
      await new Promise<void>((resolve) => client.once("connect", () => resolve()))
      const received: Buffer[] = []
      client.on("data", (chunk: Buffer) => received.push(chunk))
      const closed = new Promise<void>((resolve) => client.once("close", () => resolve()))
      const split = Math.min(20, payload.length)
      client.write(
        `POST /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload.slice(0, split)}`
      )
      await new Promise((resolve) => setTimeout(resolve, 150))
      const started = Date.now()
      main.kill("SIGTERM")
      main.kill("SIGINT")
      await new Promise((resolve) => setTimeout(resolve, 50))
      client.write(payload.slice(split))
      await Promise.race([
        closed,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("request did not finish during drain")), 3_000)
        ),
      ])
      const response = Buffer.concat(received)
      expect(parseRawStatus(response)).toBe(200)
      expect(parseRawBody(response)).toBe("{}")
      expect(await exited).toEqual({ code: 0, signal: null })
      expect(Date.now() - started).toBeLessThan(4_000)
      expect(stderr()).toBe("")
      expect(browserTracePayloads(collector.requests)).toHaveLength(1)
    } finally {
      if (main.exitCode === null && main.signalCode === null) main.kill("SIGKILL")
      rmSync(socket, { force: true })
    }
  }, 20_000)

  it("finishes an accepted chunked request whose body is still in progress when SIGTERM arrives", async () => {
    const collector = await startCollector()
    cleanups.push(async () => {
      await collector.close()
    })
    const dir = tempDirectory()
    const socket = join(dir, "drain-chunked.sock")
    const { child: main, stderr } = launchMain(socket, collector.url)
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      main.once("exit", (code, signal) => resolve({ code, signal: signal ?? null }))
    )
    try {
      await waitForHealth(socket, main, stderr)
      const payload = JSON.stringify(validPayload())
      const client = connect(socket)
      await new Promise<void>((resolve) => client.once("connect", () => resolve()))
      const received: Buffer[] = []
      client.on("data", (chunk: Buffer) => received.push(chunk))
      const closed = new Promise<void>((resolve) => client.once("close", () => resolve()))
      const split = Math.min(20, payload.length)
      client.write(
        `POST /rum/v1/traces HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${Buffer.byteLength(payload).toString(16)}\r\n${payload.slice(0, split)}`
      )
      await new Promise((resolve) => setTimeout(resolve, 150))
      const started = Date.now()
      main.kill("SIGTERM")
      main.kill("SIGINT")
      await new Promise((resolve) => setTimeout(resolve, 50))
      client.write(`${payload.slice(split)}\r\n0\r\n\r\n`)
      await Promise.race([
        closed,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("chunked request did not finish during drain")), 3_000)
        ),
      ])
      const response = Buffer.concat(received)
      expect(parseRawStatus(response)).toBe(200)
      expect(parseRawBody(response)).toBe("{}")
      expect(await exited).toEqual({ code: 0, signal: null })
      expect(Date.now() - started).toBeLessThan(4_000)
      expect(stderr()).toBe("")
      expect(browserTracePayloads(collector.requests)).toHaveLength(1)
    } finally {
      if (main.exitCode === null && main.signalCode === null) main.kill("SIGKILL")
      rmSync(socket, { force: true })
    }
  }, 20_000)
})
