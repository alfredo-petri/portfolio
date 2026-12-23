import { chmodSync, lstatSync, unlinkSync } from "node:fs"
import { createServer as createHttpServer, type Server } from "node:http"
import { connect as connectSocket } from "node:net"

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

const clearStaleSocket = async (path: string): Promise<void> => {
  try {
    const stats = lstatSync(path)
    if (!stats.isSocket()) throw new Error(`Web socket path is not a socket: ${path}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  const active = await new Promise<boolean>((resolve) => {
    const socket = connectSocket(path)
    const done = (value: boolean) => {
      socket.destroy()
      resolve(value)
    }
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })
  if (active) throw new Error(`Web socket is already in use: ${path}`)
  try {
    unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

export const listenUnixSocket = async (server: Server, path: string): Promise<void> => {
  await clearStaleSocket(path)
  await new Promise<void>((resolve, reject) => {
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
  try {
    chmodSync(path, 0o660)
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    throw error
  }
}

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
  await listenUnixSocket(server, config.listen.path)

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
        server.close((error) => {
          try {
            unlinkSync(config.listen.path)
          } catch {
            // The socket may already be gone when the server closes.
          }
          finish(error ? 1 : 0)
        })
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
