import { listenUnixSocket } from "@portfolio/unix-socket"
import type { FastifyInstance } from "fastify"

import type { Listen } from "../config.ts"

export const listenOn = async (app: FastifyInstance, listen: Listen): Promise<void> => {
  if (listen.kind === "tcp") {
    await app.listen({ port: listen.port, host: listen.host })
    return
  }
  await listenUnixSocket({
    path: listen.path,
    variableName: "API_SOCKET_PATH",
    listen: async (path) => {
      await app.listen({ path })
    },
  })
}
