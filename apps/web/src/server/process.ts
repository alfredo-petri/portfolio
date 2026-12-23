import { createServer as createHttpServer, type Server } from "node:http"

import { listenUnixSocket } from "@portfolio/unix-socket"

import { createWebHandler, type MiddlewareHandler } from "./app.ts"
import type { WebConfig } from "./config.ts"

export type ProcessLike = {
  on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown
  exit(code: number): unknown
  stderr: { write(chunk: string): unknown }
}

export type ServeWebOptions = {
  config: WebConfig
  clientDir: string
  middlewareHandler: MiddlewareHandler
  installSignals?: boolean
  processRef?: ProcessLike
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
  installSignals = true,
  processRef = process,
}: ServeWebOptions): Promise<RunningWeb> => {
  let ready = false
  const server = createHttpServer(
    createWebHandler({ config, clientDir, middlewareHandler, isReady: () => ready })
  )
  let draining = false
  server.on("request", (_request, response) => {
    response.on("finish", () => {
      if (draining) setImmediate(() => server.closeIdleConnections())
    })
  })

  let closing: Promise<void> | undefined
  const shutdown = (): Promise<void> => {
    if (closing) return closing
    draining = true
    ready = false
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
      const force = setTimeout(() => finish(0), config.shutdownTimeoutMs)
      if (!server.listening) {
        // A signal arrived before the socket was bound: there is nothing to drain.
        finish(0)
        return
      }
      try {
        server.close((error) => finish(error ? 1 : 0))
        server.closeIdleConnections()
      } catch {
        finish(1)
      }
    })
    return closing
  }

  // The listeners stay for the whole drain, and exist before binding so a startup signal still
  // exits cleanly (Spec 004, 6.2).
  if (installSignals) {
    processRef.on("SIGTERM", () => void shutdown())
    processRef.on("SIGINT", () => void shutdown())
  }

  try {
    await listenUnixSocket({
      path: config.listen.path,
      variableName: "WEB_SOCKET_PATH",
      listen: (path) => listen(server, path),
    })
  } catch (error) {
    if (!closing) throw error
    await closing
    return { server, shutdown }
  }
  if (!closing) ready = true
  return { server, shutdown }
}
