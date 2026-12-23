import { once } from "node:events"
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import type { AddressInfo, Socket } from "node:net"

export type CapturedRequest = {
  method: string
  path: string
  headers: IncomingHttpHeaders
  rawHeaders: string[]
  body: Buffer
  text: string
  json: unknown
}

export type CollectorHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  body: Buffer,
  index: number
) => void | Promise<void>

export type Collector = {
  url: string
  requests: CapturedRequest[]
  setHandler: (handler: CollectorHandler) => void
  close: () => Promise<void>
}

const defaultHandler: CollectorHandler = (_request, response) => {
  response.writeHead(200, { "content-type": "application/json" }).end("{}")
}

export const startCollector = async (
  handler: CollectorHandler = defaultHandler
): Promise<Collector> => {
  let current = handler
  const requests: CapturedRequest[] = []
  const sockets = new Set<Socket>()
  const server = createServer((request, response) => {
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
      const captured: CapturedRequest = {
        method: request.method ?? "",
        path: request.url ?? "",
        headers: request.headers,
        rawHeaders: request.rawHeaders,
        body,
        text: body.toString("utf8"),
        json,
      }
      requests.push(captured)
      void Promise.resolve(current(request, response, body, requests.length - 1)).catch(() => {
        response.destroy()
      })
    })
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  server.on("clientError", (_error, socket) => socket.destroy())
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    setHandler: (next) => {
      current = next
    },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
