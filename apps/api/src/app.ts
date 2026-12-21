import Fastify, { type FastifyInstance } from "fastify"

import { registerContactRoutes } from "./contact/routes.ts"
import type { ApiContext } from "./context.ts"
import { registerErrorHandling } from "./http/errors.ts"

export const buildApp = async (context: ApiContext): Promise<FastifyInstance> => {
  const app = Fastify({ logger: false })
  app.removeContentTypeParser("text/plain")
  registerErrorHandling(app)
  registerContactRoutes(app, context)
  return app
}
