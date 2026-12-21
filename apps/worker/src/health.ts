import { createServer, type Server } from "node:http"

import { isDatabaseReady } from "@portfolio/db"

import type { WorkerContext } from "./context.ts"

// Minimal internal health server; the worker has no other HTTP surface.
export const createHealthServer = (context: WorkerContext, isRunning: () => boolean): Server =>
  createServer((request, response) => {
    const send = (statusCode: number, status: "ok" | "unavailable") => {
      response.writeHead(statusCode, {
        "content-type": "application/json",
        "cache-control": "no-store",
      })
      response.end(JSON.stringify({ status, version: context.config.serviceVersion }))
    }
    if (request.method !== "GET") return send(404, "unavailable")
    if (request.url === "/health/live") return send(200, "ok")
    if (request.url === "/health/ready") {
      if (!isRunning()) return send(503, "unavailable")
      void isDatabaseReady(context.pool, context.boss).then((ready) =>
        send(ready ? 200 : 503, ready ? "ok" : "unavailable")
      )
      return
    }
    send(404, "unavailable")
  })
