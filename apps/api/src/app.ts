import rateLimit from "@fastify/rate-limit"
import Fastify, { type FastifyInstance } from "fastify"

import { registerAuthRoutes } from "./auth/routes.ts"
import { registerContactAdminRoutes } from "./contact/admin-routes.ts"
import { registerContactRoutes } from "./contact/routes.ts"
import type { ApiContext } from "./context.ts"
import { registerHealthRoutes } from "./health/routes.ts"
import { registerAdminGuards } from "./http/admin.ts"
import { registerErrorHandling } from "./http/errors.ts"

export const buildApp = async (context: ApiContext): Promise<FastifyInstance> => {
  const app = Fastify({ logger: false })
  app.removeContentTypeParser("text/plain")
  registerErrorHandling(app)
  // The client address only lives in the limiter memory; it is never stored or logged.
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_request, context) =>
      Object.assign(new Error("rate limited"), {
        statusCode: context.statusCode,
        code: "RATE_LIMITED",
      }),
  })
  registerAdminGuards(app, context.config.webOrigins)
  registerHealthRoutes(app, context)
  registerAuthRoutes(app, context.auth)
  registerContactAdminRoutes(app, context)
  registerContactRoutes(app, context)
  return app
}
