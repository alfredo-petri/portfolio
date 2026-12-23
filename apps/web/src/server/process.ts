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
  let ready = true
  const server = createHttpServer(
    createWebHandler({ config, clientDir, middlewareHandler, isReady: () => ready })
  )
  await listenUnixSocket({
    path: config.listen.path,
    variableName: "WEB_SOCKET_PATH",
    listen: (path) => listen(server, path),
  })

  let closing: Promise<void> | undefined
  const shutdown = (): Promise<void> => {
    if (closing) return closing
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

  return { server, shutdown }
}
