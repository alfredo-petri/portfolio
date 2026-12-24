import type { Server } from "node:net"

import type { TelemetryConfig } from "@portfolio/telemetry"
import { listenUnixSocket } from "@portfolio/unix-socket"

import type { GatewayConfig } from "./config.ts"
import {
  createGatewayServer,
  type Gateway,
  type GatewayLimits,
  type GatewayServerOptions,
} from "./server.ts"

export type ProcessLike = {
  on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown
  exit(code: number): unknown
  stderr: { write(chunk: string): unknown }
}

export type GatewayLifecycle = {
  bind: (server: Server, onDrainStart: () => void, onAfterClose: () => Promise<void>) => void
  shutdown: () => Promise<void>
}

export type GatewayLifecycleOptions = {
  shutdownTimeoutMs: number
  installSignals?: boolean
  processRef?: ProcessLike
}

// Registers persistent, idempotent shutdown listeners immediately so a signal during startup
// still exits cleanly (Spec 004, 6.2).
export const createGatewayLifecycle = ({
  shutdownTimeoutMs,
  installSignals = true,
  processRef = process,
}: GatewayLifecycleOptions): GatewayLifecycle => {
  let server: Server | undefined
  let onDrainStart: (() => void) | undefined
  let onAfterClose: (() => Promise<void>) | undefined
  let closing: Promise<void> | undefined

  const shutdown = (): Promise<void> => {
    if (closing) return closing
    closing = new Promise<void>((resolve) => {
      let settled = false
      let forced = false
      const finish = (code: number) => {
        if (settled) return
        settled = true
        clearTimeout(force)
        if (code !== 0) processRef.stderr.write("RUM gateway shutdown failed.\n")
        processRef.exit(code)
        resolve()
      }
      const force = setTimeout(() => {
        forced = true
        finish(0)
      }, shutdownTimeoutMs)
      const afterClose = async () => {
        try {
          await onAfterClose?.()
        } catch {
          if (!forced) finish(1)
          return
        }
        if (!forced) finish(0)
      }
      if (!server || !server.listening) {
        onDrainStart?.()
        void afterClose()
        return
      }
      onDrainStart?.()
      try {
        server.close((error) => {
          if (error) {
            finish(1)
            return
          }
          void afterClose()
        })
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
    bind(nextServer, drainStart, afterClose) {
      server = nextServer
      onDrainStart = drainStart
      onAfterClose = afterClose
    },
    shutdown,
  }
}

const listenNet = (server: Server, path: string): Promise<void> =>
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

export type ServeGatewayOptions = {
  config: GatewayConfig
  limits?: Partial<GatewayLimits>
  random?: () => number
  now?: () => number
  telemetryOptions?: Partial<TelemetryConfig>
  installSignals?: boolean
  processRef?: ProcessLike
  lifecycle?: GatewayLifecycle
  isReady?: () => boolean
}

export type RunningGateway = Gateway & { shutdown: () => Promise<void> }

export const serveGateway = async ({
  config,
  limits,
  random,
  now,
  telemetryOptions,
  installSignals = true,
  processRef = process,
  lifecycle,
  isReady: readyOverride,
}: ServeGatewayOptions): Promise<RunningGateway> => {
  let draining = false
  let ready = readyOverride
  const options: GatewayServerOptions = {
    config,
    ...(limits ? { limits } : {}),
    ...(random ? { random } : {}),
    ...(now ? { now } : {}),
    ...(telemetryOptions ? { telemetryOptions } : {}),
    isReady: () => !draining && (ready?.() ?? true),
  }
  const gateway = createGatewayServer(options)
  const signals =
    lifecycle ??
    createGatewayLifecycle({
      shutdownTimeoutMs: config.shutdownTimeoutMs,
      installSignals,
      processRef,
    })
  signals.bind(
    gateway.server,
    () => {
      draining = true
      gateway.drain()
    },
    () => gateway.telemetry.shutdown()
  )
  try {
    await listenUnixSocket({
      path: config.listen.path,
      variableName: "RUM_GATEWAY_SOCKET_PATH",
      listen: (path) => listenNet(gateway.server, path),
    })
  } catch (error) {
    if (!draining) {
      await gateway.close()
      throw error
    }
    await signals.shutdown()
    return { ...gateway, shutdown: signals.shutdown }
  }
  return { ...gateway, shutdown: signals.shutdown }
}
