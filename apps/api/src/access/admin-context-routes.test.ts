import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { describe, expect, it } from "vitest"

import type { AccessGrant } from "@portfolio/access"
import { createTelemetry } from "@portfolio/telemetry"

import { createAuthLogger } from "../auth/logger.ts"
import type { ApiContext } from "../context.ts"
import { UnavailableError } from "../http/errors.ts"
import { setRequestTrace } from "../http/trace.ts"
import { registerAdminContextRoutes } from "./admin-context-routes.ts"
import type { AdminContextStore } from "./admin-context-store.ts"

const ORGANIZATION_ID = "0190d5a0-0000-7000-8000-00000000000a"
const EXPIRES_AT = new Date("2027-01-07T12:00:00.123Z")
const SESSION = { session: { expiresAt: EXPIRES_AT }, user: { id: "user-1" } }
const GRANT: AccessGrant = {
  organizationId: ORGANIZATION_ID,
  id: "0190d5a0-0000-7000-8000-00000000000b",
  userId: "user-1",
  role: "admin",
  locales: [],
  expiresAt: null,
  revokedAt: null,
}
const CAPABILITIES = [{ action: "operation.read", locales: null }]

type Handler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>

// The handler alone, with a fake store: no server or database.
const harness = ({
  session = async () => SESSION as unknown,
  grants = async () => [GRANT],
  commit = async () => {},
} = {}) => {
  const asked: unknown[] = []
  const steps: string[] = []
  let handler: Handler | undefined
  const app = {
    get: (url: string, registered: Handler) => {
      if (url === "/context") handler = registered
    },
  } as unknown as FastifyInstance
  const context = {
    config: { organizationId: ORGANIZATION_ID },
    clock: { now: () => new Date("2026-12-31T12:00:00Z") },
  } as unknown as ApiContext
  const store = {
    auth: {
      api: {
        getSession: async (input: { query: unknown }) => {
          asked.push(input.query)
          return session()
        },
      },
    },
    ports: {
      grants: {
        findForUser: async () => {
          steps.push("grants")
          return grants()
        },
      },
      audit: { record: async () => void steps.push("audit") },
    },
    run: async (work: () => Promise<unknown>) => {
      const result = await work()
      await commit()
      steps.push("commit")
      return result
    },
  } as unknown as AdminContextStore
  registerAdminContextRoutes(app, context, store)

  const call = async (
    query: Record<string, string> = {},
    trace?: { traceId: string; spanId: string }
  ) => {
    const request = { headers: {}, query } as unknown as FastifyRequest
    if (trace) {
      const span = { spanContext: () => ({ ...trace, traceFlags: 1 }) }
      setRequestTrace(request, { span } as unknown as Parameters<typeof setRequestTrace>[1])
    }
    const answer = { status: 200, body: undefined as unknown }
    const reply = {
      status: (status: number) => {
        answer.status = status
        return reply
      },
      send: (body: unknown) => {
        steps.push("send")
        answer.body = body
        return reply
      },
    }
    await handler!(request, reply as unknown as FastifyReply)
    return answer
  }
  return { call, asked, steps }
}

describe("GET /context handler", () => {
  it("answers the capabilities and the session expiry in UTC", async () => {
    expect(await harness().call()).toEqual({
      status: 200,
      body: { capabilities: CAPABILITIES, expiresAt: "2027-01-07T12:00:00.123Z" },
    })
  })

  it("reads the session without cookie cache or renewal, whatever the client asks", async () => {
    const { call, asked } = harness()

    await call()
    await call({ disableRefresh: "false", disableCookieCache: "false" })

    expect(asked).toEqual([
      { disableCookieCache: true, disableRefresh: true },
      { disableCookieCache: true, disableRefresh: true },
    ])
  })

  it("gives Better Auth the trace of each of two concurrent requests", async () => {
    const lines: string[] = []
    const logger = createAuthLogger(
      createTelemetry({
        serviceName: "example",
        serviceVersion: "0.0.0",
        environment: "test",
        logDestination: { write: (line: string) => void lines.push(line) },
      })
    )
    const { call } = harness({
      session: async () => {
        await Promise.resolve()
        logger.log("error", "Bearer secret-token")
        return SESSION
      },
    })
    const traces = ["a", "b"].map((digit) => ({
      traceId: digit.repeat(32),
      spanId: digit.repeat(16),
    }))

    await Promise.all(traces.map((trace) => call({}, trace)))

    expect(
      lines.map((line) => JSON.parse(line)).map(({ trace_id, span_id }) => ({ trace_id, span_id }))
    ).toEqual(traces.map(({ traceId, spanId }) => ({ trace_id: traceId, span_id: spanId })))
    expect(lines.join("")).not.toContain("secret-token")
  })

  it("answers 401 without a session and reads nothing else", async () => {
    const { call, steps } = harness({ session: async () => null })

    expect(await call()).toEqual({ status: 401, body: { error: { code: "unauthenticated" } } })
    expect(steps).toEqual(["commit", "send"])
  })

  it("refuses a client field before reading any grant", async () => {
    const { call, steps } = harness()

    expect(await call({ organizationId: "other" })).toEqual({
      status: 400,
      body: {
        error: { code: "validation_failed", fields: [{ path: "query", code: "invalid_query" }] },
      },
    })
    expect(steps).toEqual(["commit", "send"])
  })

  it("answers 403 to an actor without capabilities", async () => {
    const { call, steps } = harness({ grants: async () => [] })

    expect(await call()).toEqual({ status: 403, body: { error: { code: "forbidden" } } })
    expect(steps).toEqual(["grants", "audit", "commit", "send"])
  })

  it("answers only after the commit", async () => {
    const { call, steps } = harness()

    await call()

    expect(steps).toEqual(["grants", "audit", "commit", "send"])
  })

  const fail = async () => {
    throw new Error("store is down")
  }

  it.each([
    ["session", "session_read_failed"],
    ["grants", "transaction_failed"],
    ["commit", "transaction_failed"],
  ] as const)("is unavailable when the %s fails", async (failing, reason) => {
    const { call, steps } = harness({ [failing]: fail })

    await expect(call()).rejects.toMatchObject({ event: "admin-context.unavailable", reason })
    expect(steps).not.toContain("send")
  })

  it("keeps the reason that the store gives", async () => {
    const failure = new UnavailableError("admin-context.unavailable", "admission_failed")
    const { call } = harness({
      commit: async () => {
        throw failure
      },
    })

    await expect(call()).rejects.toBe(failure)
  })
})
