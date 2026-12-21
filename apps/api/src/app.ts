import Fastify, { type FastifyInstance } from "fastify"

import type { ApiContext } from "./context.ts"

export const buildApp = async (_context: ApiContext): Promise<FastifyInstance> => {
  const app = Fastify({ logger: false })
  return app
}
