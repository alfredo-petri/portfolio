import { randomUUID } from "node:crypto"

import type pg from "pg"

import { createDatabase, insertGrant } from "@portfolio/db"

import { buildApp } from "../../../../apps/api/src/app.ts"
import { createApiContext } from "../../../../apps/api/src/context.ts"

const WEB_ORIGIN = "https://web.example.com"

export type OwnerRequest = { statusCode: number; operationId: string; status: string }

// The confirmed request of an owner through the real API: its routes, session, authorization and
// login of the database. The status is what the API answers afterwards about the operation.
export const requestErasureAsOwner = async (options: {
  apiUrl: string
  fixtures: pg.Pool
  organizationId: string
  messageId: string
}): Promise<OwnerRequest> => {
  const { apiUrl, fixtures, organizationId, messageId } = options
  const context = await createApiContext(
    {
      databaseUrl: apiUrl,
      organizationId,
      operationHashSecret: "test-operation-hash-secret",
      serviceVersion: "0.0.0-test",
      deploymentEnvironment: "test",
      runtimeEnv: "development",
      listen: { kind: "tcp", host: "127.0.0.1", port: 0 },
      shutdownTimeoutMs: 4_000,
      traceSampleRatio: 1,
      contactRateLimit: { max: 10, windowMs: 60_000 },
      webOrigins: [WEB_ORIGIN],
      auth: {
        secret: "test-better-auth-secret-with-enough-entropy",
        baseURL: "http://api.example.com",
        trustedOrigins: [WEB_ORIGIN],
        github: null,
        testCredentials: true,
      },
    },
    { telemetry: { logDestination: { write: () => undefined } } }
  )
  try {
    const app = await buildApp(context)
    try {
      const signedUp = await app.inject({
        method: "POST",
        url: "/auth/sign-up/email",
        headers: { origin: WEB_ORIGIN },
        payload: {
          name: "Example Owner",
          email: `owner-${randomUUID()}@example.com`,
          password: "example-password-123",
        },
      })
      if (signedUp.statusCode !== 200) throw new Error(`sign-up failed: ${signedUp.statusCode}`)
      const cookie = [signedUp.headers["set-cookie"] ?? ""]
        .flat()
        .map((value) => value.split(";")[0])
        .join("; ")
      await insertGrant(createDatabase({ client: fixtures }), {
        organizationId,
        userId: signedUp.json<{ user: { id: string } }>().user.id,
        role: "owner",
        locales: "all",
        grantedBy: null,
      })
      const requested = await app.inject({
        method: "POST",
        url: `/v1/admin/contact-messages/${messageId}/erasure`,
        headers: { cookie, origin: WEB_ORIGIN, "idempotency-key": randomUUID() },
        payload: { confirm: true },
      })
      const { operationId } = requested.json<{ operationId: string }>()
      const operation = await app.inject({
        method: "GET",
        url: `/v1/admin/operations/${operationId}`,
        headers: { cookie },
      })
      return {
        statusCode: requested.statusCode,
        operationId,
        status: operation.json<{ status: string }>().status,
      }
    } finally {
      await app.close()
    }
  } finally {
    await context.close()
  }
}
