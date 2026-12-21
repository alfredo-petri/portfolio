import Fastify, { type FastifyInstance } from "fastify"

import { registerContactRoutes } from "./contact/routes.ts"
import type { ApiContext } from "./context.ts"

export const buildApp = async (context: ApiContext): Promise<FastifyInstance> => {
  const app = Fastify({ logger: false })
  registerContactRoutes(app, context)
  return app
}
