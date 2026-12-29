import { createServer as createHttpServer, type Server } from "node:http"

import { listenUnixSocket } from "@portfolio/unix-socket"

import type { SitePages } from "../i18n/routes.ts"
import { createWebHandler, type MiddlewareHandler } from "./app.ts"
import type { WebConfig } from "./config.ts"

export type ProcessLike = {
  on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown
  exit(code: number): unknown
  stderr: { write(chunk: string): unknown }
}

export type WebLifecycle = {
  bind: (server: Server, onDrainStart: () => void) => void
  shutdown: () => Promise<void>
}

export type WebLifecycleOptions = {
  shutdownTimeoutMs: number
  installSignals?: boolean
  processRef?: ProcessLike
}

// Registers persistent, idempotent shutdown listeners immediately so a signal during startup
// (before or after binding) still exits cleanly (Spec 004, 6.2).
export const createWebLifecycle = ({
  shutdownTimeoutMs,
  installSignals = true,
  processRef = process,
}: WebLifecycleOptions): WebLifecycle => {
  let server: Server | undefined
  let onDrainStart: (() => void) | undefined
  let closing: Promise<void> | undefined

  const shutdown = (): Promise<void> => {
    if (closing) return closing
    closing = new Promise<void>((resolve) => {
      let settled = false
      const finish = (code: number) => {
        if (settled) return
        settled = true
        clearTimeout(force)
        if (code !== 0) processRef.stderr.write("Web shutdown failed.\n")
        processRef.exit(code)
        resolve()
      }
      const force = setTimeout(() => finish(0), shutdownTimeoutMs)
      if (!server || !server.listening) {
        finish(0)
        return
      }
      onDrainStart?.()
      try {
        server.close((error) => finish(error ? 1 : 0))
        server.closeIdleConnections()
      } catch {
        finish(1)
      }
    })
    return closing
  }

  if (installSignals) {
    processRef.on("SIGTERM", () => void shutdown())
    processRef.on("SIGINT", () => void shutdown())
  }

  return {
    bind(nextServer, drainStart) {
      server = nextServer
      onDrainStart = drainStart
    },
    shutdown,
  }
}

export type ServeWebOptions = {
  config: WebConfig
  clientDir: string
  middlewareHandler: MiddlewareHandler
  pages: SitePages
  installSignals?: boolean
  processRef?: ProcessLike
  lifecycle?: WebLifecycle
}

export type RunningWeb = {
  server: Server
  shutdown: () => Promise<void>
}

const listen = (server: Server, path: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening)
      reject(error)
    }
    const onListening = () => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(path)
  })

export const serveWeb = async ({
  config,
  clientDir,
  middlewareHandler,
  pages,
  installSignals = true,
  processRef = process,
  lifecycle,
}: ServeWebOptions): Promise<RunningWeb> => {
  let ready = false
  const server = createHttpServer(
    createWebHandler({ config, clientDir, middlewareHandler, pages, isReady: () => ready })
  )
  const signals =
    lifecycle ??
    createWebLifecycle({
      shutdownTimeoutMs: config.shutdownTimeoutMs,
      installSignals,
      processRef,
    })
  let draining = false
  server.on("request", (_request, response) => {
    response.on("finish", () => {
      if (draining) setImmediate(() => server.closeIdleConnections())
    })
  })
  signals.bind(server, () => {
    draining = true
    ready = false
  })

  try {
    await listenUnixSocket({
      path: config.listen.path,
      variableName: "WEB_SOCKET_PATH",
      listen: (path) => listen(server, path),
    })
  } catch (error) {
    if (!draining) throw error
    await signals.shutdown()
    return { server, shutdown: signals.shutdown }
  }
  if (!draining) ready = true
  return { server, shutdown: signals.shutdown }
}
