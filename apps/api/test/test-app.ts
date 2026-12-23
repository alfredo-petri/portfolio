import { randomUUID } from "node:crypto"

import type { FastifyInstance } from "fastify"
import { afterAll, beforeAll } from "vitest"

import type { Role } from "@portfolio/access"
import { createDatabase, insertGrant, revokeGrant, type UnitOfWorkOptions } from "@portfolio/db"
import type { TelemetryConfig } from "@portfolio/telemetry"
import { setupTestDatabase, type TestDatabase } from "@portfolio/db/testing/vitest"
import type { Locale } from "@portfolio/shared-kernel"

import { buildApp } from "../src/app.ts"
import type { ApiConfig } from "../src/config.ts"
import { createApiContext, type ApiContext } from "../src/context.ts"

export const WEB_ORIGIN = "https://web.example.com"
export const API_ORIGIN = "http://api.example.com"

export type SignedInUser = { userId: string; cookie: string }

export type TestApp = {
  database: TestDatabase
  context: ApiContext
  app: FastifyInstance
  countRows: (table: string) => Promise<number>
  signIn: () => Promise<SignedInUser>
  grant: (
    userId: string,
    role: Role,
    locales: Locale[] | "all",
    organizationId?: string
  ) => Promise<string>
  revoke: (grantId: string) => Promise<void>
}

const COUNTABLE = new Set([
  "app.audit_entry",
  "app.contact_message",
  "app.domain_event",
  "app.operation",
  "pgboss.job",
])

// Builds the API against a database cloned for the calling test file.
// Rate limiting is generous by default so that tests submitting many messages are not throttled.
export const setupTestApp = (
  unitOfWork: UnitOfWorkOptions = {},
  config: Partial<
    Pick<
      ApiConfig,
      | "contactRateLimit"
      | "otelEndpoint"
      | "serviceVersion"
      | "runtimeEnv"
      | "deploymentEnvironment"
      | "listen"
    >
  > = {},
  telemetry: Partial<TelemetryConfig> = { logLevel: "silent" }
): TestApp => {
  const database = setupTestDatabase()
  const state = { database } as TestApp

  beforeAll(async () => {
    const organizationId = await database.createOrganization()
    state.context = await createApiContext(
      {
        databaseUrl: database.url,
        organizationId,
        operationHashSecret: "test-operation-hash-secret",
        serviceVersion: "0.0.0-test",
        deploymentEnvironment: "test",
        runtimeEnv: "development",
        listen: { kind: "tcp", host: "127.0.0.1", port: 0 },
        shutdownTimeoutMs: 4_000,
        traceSampleRatio: 1,
        contactRateLimit: { max: 10_000, windowMs: 60_000 },
        webOrigins: [WEB_ORIGIN],
        auth: {
          secret: "test-better-auth-secret-with-enough-entropy",
          baseURL: API_ORIGIN,
          trustedOrigins: [WEB_ORIGIN],
          github: null,
          testCredentials: true,
        },
        ...config,
      },
      { unitOfWork, telemetry }
    )
    state.app = await buildApp(state.context)
    const db = createDatabase({ client: database.pool })

    state.countRows = async (table) => {
      if (!COUNTABLE.has(table)) throw new Error(`Unexpected table ${table}`)
      const result = await database.pool.query<{ total: number }>(
        `select count(*)::int as total from ${table}`
      )
      return result.rows[0]?.total ?? 0
    }

    // Creates a user through the mounted Better Auth routes and returns its session cookie.
    state.signIn = async () => {
      const response = await state.app.inject({
        method: "POST",
        url: "/auth/sign-up/email",
        headers: { origin: WEB_ORIGIN },
        payload: {
          name: "Example Admin",
          email: `admin-${randomUUID()}@example.com`,
          password: "example-password-123",
        },
      })
      if (response.statusCode !== 200) throw new Error(`Sign-up failed: ${response.statusCode}`)
      const setCookie = response.headers["set-cookie"]
      const cookies = (Array.isArray(setCookie) ? setCookie : [setCookie ?? ""]).map(
        (value) => value.split(";")[0]
      )
      const body = response.json<{ user: { id: string } }>()
      return { userId: body.user.id, cookie: cookies.join("; ") }
    }

    state.grant = (userId, role, locales, organizationId = state.context.config.organizationId) =>
      insertGrant(db, { organizationId, userId, role, locales, grantedBy: null })
    state.revoke = (grantId) =>
      revokeGrant(db, state.context.config.organizationId, grantId, new Date())
  })

  afterAll(async () => {
    await state.app?.close()
    await state.context?.close()
  })

  return state
}
