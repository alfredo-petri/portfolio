import { createHmac } from "node:crypto"
import { isIP } from "node:net"

import rateLimit, { normalizeIP, type FastifyRateLimitStore } from "@fastify/rate-limit"
import type { FastifyInstance } from "fastify"

import { createRateLimitStore, safeErrorCode, type RateLimitStore } from "@portfolio/db"
import { logBackgroundError, type Telemetry } from "@portfolio/telemetry"

import type { ApiContext } from "../context.ts"
import { UnavailableError } from "../http/errors.ts"

const UNAVAILABLE_EVENT = "contact.rate-limit-unavailable"

// Expired counts leave the database at most 60 s after their window (Spec 004, D-032): one failed
// run is still within the tolerance.
const CLEANUP_INTERVAL_MS = 20_000

const scheduleCleanup = (app: FastifyInstance, store: RateLimitStore, telemetry: Telemetry) => {
  let timer: NodeJS.Timeout | undefined
  let running: Promise<void> | undefined
  let closing = false
  const deleteAll = async () => {
    let more = true
    while (more && !closing) ({ more } = await store.deleteExpired())
  }
  const run = () => {
    running ??= deleteAll()
      .catch((error: unknown) => {
        logBackgroundError(
          telemetry,
          "contact.rate-limit-cleanup-failed",
          error,
          "expired rate limit counts were not deleted",
          safeErrorCode(error)
        )
      })
      .finally(() => {
        running = undefined
      })
  }
  app.addHook("onReady", async () => {
    run()
    timer = setInterval(run, CLEANUP_INTERVAL_MS)
  })
  app.addHook("onClose", async () => {
    closing = true
    clearInterval(timer)
    await running
  })
}

const sharedStore = (store: RateLimitStore) =>
  class SharedStore implements FastifyRateLimitStore {
    incr: FastifyRateLimitStore["incr"] = (key, callback, windowMs) => {
      store.hit(key, windowMs).then(
        ({ hits, ttlMs }) => callback(null, { current: hits, ttl: ttlMs }),
        (cause: unknown) =>
          callback(new UnavailableError(UNAVAILABLE_EVENT, "store_failed", { cause }))
      )
    }

    child(): FastifyRateLimitStore {
      return this
    }
  }

// With CONTACT_RATE_LIMIT_SECRET, every instance counts in PostgreSQL under a key derived from the
// client address. Without it, which only development and isolated allow, each process counts in
// memory (Spec 004, D-032).
export const registerContactRateLimit = async (
  app: FastifyInstance,
  context: ApiContext
): Promise<void> => {
  const secret = context.config.contactRateLimitSecret
  const store = secret ? createRateLimitStore(context.pool) : undefined
  if (store) scheduleCleanup(app, store, context.telemetry)
  await app.register(rateLimit, {
    global: false,
    keyGenerator: (request) => {
      // Behind the socket only X-Forwarded-For identifies the client. Without a valid address, all
      // clients would share one key.
      if (!isIP(request.ip ?? "")) {
        throw new UnavailableError(UNAVAILABLE_EVENT, "client_address_missing")
      }
      const client = normalizeIP(request.ip)
      return secret ? createHmac("sha256", secret).update(client).digest("hex") : client
    },
    ...(store ? { store: sharedStore(store) } : {}),
    errorResponseBuilder: (_request, { statusCode }) =>
      Object.assign(new Error("rate limited"), { statusCode, code: "RATE_LIMITED" }),
  })
}
