import type { FastifyInstance } from "fastify"

import { isDatabaseReady } from "@portfolio/db"

import type { ApiContext } from "../context.ts"

export const registerHealthRoutes = (app: FastifyInstance, context: ApiContext): void => {
  const version = context.config.serviceVersion

  app.get("/health/live", async () => ({ status: "ok", version }))

  app.get("/health/ready", async (_request, reply) => {
    const ready = await isDatabaseReady(context.pool, context.boss)
    return reply.status(ready ? 200 : 503).send({ status: ready ? "ok" : "unavailable", version })
  })
}
