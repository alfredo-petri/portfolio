import rateLimit from "@fastify/rate-limit"
import Fastify, { LogController, type FastifyInstance } from "fastify"

import { normalizeRoute, SpanStatusCode, startServerSpan } from "@portfolio/telemetry"

import { registerAuthRoutes } from "./auth/routes.ts"
import { registerContactAdminRoutes } from "./contact/admin-routes.ts"
import { registerContactRoutes } from "./contact/routes.ts"
import type { ApiContext } from "./context.ts"
import { registerHealthRoutes } from "./health/routes.ts"
import { registerAdminScope } from "./http/admin.ts"
import { registerErrorHandling } from "./http/errors.ts"
import { getRequestTrace, setRequestTrace } from "./http/trace.ts"
import { createTrustProxy } from "./http/trust-proxy.ts"

export const buildApp = async (context: ApiContext): Promise<FastifyInstance> => {
  const app = Fastify({
    loggerInstance: context.telemetry.logger,
    trustProxy: createTrustProxy(context.config.listen, context.config.runtimeEnv),
    logController: new LogController({ disableRequestLogging: true }),
  }) as unknown as FastifyInstance

  app.addHook("onRequest", async (request) => {
    const route = normalizeRoute(request.routeOptions?.url ?? "unmatched")
    const span = startServerSpan(
      context.telemetry,
      request.method,
      route,
      typeof request.headers.traceparent === "string"
        ? request.headers.traceparent
        : request.headers.traceparent?.[0]
    )
    const spanContext = span.spanContext()
    setRequestTrace(request, {
      span,
      logger: context.telemetry.logger.child({
        trace_id: spanContext.traceId,
        span_id: spanContext.spanId,
      }),
      startedAt: performance.now(),
      method: request.method,
      route,
    })
  })

  app.addHook("onResponse", async (request, reply) => {
    const trace = getRequestTrace(request)
    if (!trace) return
    trace.span.setAttribute("http.response.status_code", reply.statusCode)
    if (reply.statusCode >= 500) trace.span.setStatus({ code: SpanStatusCode.ERROR })
    trace.span.end()
    const durationMs = performance.now() - trace.startedAt
    context.telemetry.recordHttpRequest({
      method: trace.method,
      route: trace.route,
      statusCode: reply.statusCode,
      durationMs,
    })
    trace.logger.info(
      {
        event: "http.request",
        http_method: trace.method,
        http_route: trace.route,
        status_code: reply.statusCode,
        duration_ms: Math.round(durationMs),
      },
      "request completed"
    )
  })

  app.removeContentTypeParser("text/plain")
  registerErrorHandling(app)
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_request, ctx) =>
      Object.assign(new Error("rate limited"), {
        statusCode: ctx.statusCode,
        code: "RATE_LIMITED",
      }),
  })
  registerAdminScope(app, context.config.webOrigins, (scope) => {
    registerContactAdminRoutes(scope, context)
  })
  registerHealthRoutes(app, context)
  registerAuthRoutes(app, context.auth)
  registerContactRoutes(app, context)
  return app
}
