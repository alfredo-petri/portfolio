import { createServer, type Server } from "node:http"

import { drizzle } from "drizzle-orm/node-postgres"
import pg from "pg"
import { genericOAuth } from "better-auth/plugins"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { bootstrapOwner, closePool, createDatabase } from "@portfolio/db"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { createAuth, type Auth } from "./auth.ts"

const API = "http://api.example.com"
const WEB = "https://web.example.com"
const OWNER_EMAIL = "owner@example.com"

describe("GitHub account linking (R2)", () => {
  const database = setupTestDatabase()
  let provider: Server
  let providerUrl: string
  let profile = { email: OWNER_EMAIL, emailVerified: true }
  let auth: Auth
  let apiPool: pg.Pool

  beforeAll(async () => {
    apiPool = new pg.Pool({ connectionString: database.apiUrl, max: 2 })
    apiPool.on("error", () => undefined)
    provider = createServer((request, response) => {
      if (request.url === "/token") {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(
          JSON.stringify({ access_token: "token", token_type: "Bearer", expires_in: 3600 })
        )
        return
      }
      if (request.url === "/userinfo") {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(
          JSON.stringify({
            id: "github-1001",
            login: "owner",
            name: "Example Owner",
            email: profile.email,
            email_verified: profile.emailVerified,
          })
        )
        return
      }
      response.writeHead(404).end()
    })
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve))
    const address = provider.address()
    const port = typeof address === "object" && address ? address.port : 0
    providerUrl = `http://127.0.0.1:${port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => provider.close(() => resolve()))
    await closePool(apiPool)
  })

  beforeEach(async () => {
    await database.pool.query(
      "delete from app.access_grant; delete from auth.account; delete from auth.session; delete from auth.user"
    )
    await bootstrapOwner(drizzle({ client: database.pool }), {
      organizationId: "0190d5a0-0000-7000-8000-00000000a0a1",
      organizationName: "Example Portfolio",
      email: OWNER_EMAIL,
      name: "Example Owner",
    })
    profile = { email: OWNER_EMAIL, emailVerified: true }
    auth = createAuth(
      createDatabase({ client: apiPool }),
      {
        secret: "test-better-auth-secret-with-enough-entropy",
        baseURL: API,
        trustedOrigins: [WEB],
        github: null,
        testCredentials: false,
      },
      {
        plugins: [
          genericOAuth({
            config: [
              {
                providerId: "github",
                clientId: "client-id",
                clientSecret: "client-secret",
                authorizationUrl: `${providerUrl}/authorize`,
                tokenUrl: `${providerUrl}/token`,
                userInfoUrl: `${providerUrl}/userinfo`,
                disableSignUp: true,
              },
            ],
          }),
        ],
      }
    )
  })

  const signIn = async () => {
    const start = await auth.handler(
      new Request(`${API}/auth/sign-in/social`, {
        method: "POST",
        headers: { origin: WEB, "content-type": "application/json" },
        body: JSON.stringify({ provider: "github", callbackURL: `${WEB}/` }),
      })
    )
    expect(start.status).toBe(200)
    const cookie = start.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ")
    const { url } = (await start.json()) as { url: string }
    const state = new URL(url).searchParams.get("state")
    expect(state).toBeTruthy()
    const callback = await auth.handler(
      new Request(`${API}/auth/callback/github?code=example-code&state=${state}`, {
        headers: { cookie },
      })
    )
    return { callback, cookie }
  }

  const counts = async () => {
    const result = await database.pool.query(
      `select
         (select count(*)::int from auth.user) as users,
         (select count(*)::int from auth.account where provider_id = 'github') as accounts,
         (select count(*)::int from auth.session) as sessions`
    )
    return result.rows[0]
  }

  it("links the owner once when the provider verifies the email", async () => {
    const { callback } = await signIn()

    expect(callback.status).toBe(302)
    expect(callback.headers.get("location")).toBe(`${WEB}/`)
    expect(await counts()).toEqual({ users: 1, accounts: 1, sessions: 1 })
    const linked = await database.pool.query(
      "select u.email, u.email_verified from auth.account a join auth.user u on u.id = a.user_id where a.provider_id = 'github'"
    )
    expect(linked.rows).toEqual([{ email: OWNER_EMAIL, email_verified: true }])

    const second = await signIn()
    expect(second.callback.status).toBe(302)
    expect(await counts()).toEqual({ users: 1, accounts: 1, sessions: 2 })
  })

  it("refuses to link when the provider has not verified the email", async () => {
    profile = { email: OWNER_EMAIL, emailVerified: false }

    const { callback } = await signIn()

    expect(callback.status).toBe(302)
    expect(callback.headers.get("location")).toContain("error=")
    expect(await counts()).toEqual({ users: 1, accounts: 0, sessions: 0 })
  })

  it("refuses an unregistered user without creating an account", async () => {
    profile = { email: "stranger@example.com", emailVerified: true }

    const { callback } = await signIn()

    expect(callback.status).toBe(302)
    expect(callback.headers.get("location")).toContain("error=")
    expect(await counts()).toEqual({ users: 1, accounts: 0, sessions: 0 })
  })

  it("keeps unlink-account unavailable with the API login and leaves the linked account", async () => {
    const { cookie } = await signIn()
    const response = await auth.handler(
      new Request(`${API}/auth/unlink-account`, {
        method: "POST",
        headers: { origin: WEB, "content-type": "application/json", cookie },
        body: JSON.stringify({ providerId: "github" }),
      })
    )
    expect(response.status).toBe(404)
    expect(await counts()).toEqual({ users: 1, accounts: 1, sessions: 1 })
  })

  it("refuses email and password credentials outside tests", () => {
    const previous = process.env.NODE_ENV
    process.env.NODE_ENV = "production"
    try {
      expect(() =>
        createAuth(createDatabase({ client: apiPool }), {
          secret: "test-better-auth-secret-with-enough-entropy",
          baseURL: API,
          trustedOrigins: [WEB],
          github: null,
          testCredentials: true,
        })
      ).toThrow("only allowed in tests")
    } finally {
      process.env.NODE_ENV = previous
    }
  })
})
