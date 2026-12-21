import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { authSchema, type Database } from "@portfolio/db"

export type AuthConfig = {
  secret: string
  baseURL: string
  trustedOrigins: string[]
  github: { clientId: string; clientSecret: string } | null
  // Email and password exist only so tests can create sessions; never enabled in production.
  testCredentials: boolean
}

// Identity and sessions only. Sign-up is closed: GitHub signs in existing users, whose permissions
// come from app.access_grant (Spec 003, approved decisions).
export const createAuth = (db: Database, config: AuthConfig) =>
  betterAuth({
    secret: config.secret,
    baseURL: config.baseURL,
    basePath: "/auth",
    trustedOrigins: config.trustedOrigins,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: {
        user: authSchema.user,
        session: authSchema.session,
        account: authSchema.account,
        verification: authSchema.verification,
      },
    }),
    emailAndPassword: { enabled: config.testCredentials },
    socialProviders: config.github
      ? {
          github: {
            clientId: config.github.clientId,
            clientSecret: config.github.clientSecret,
            disableSignUp: true,
          },
        }
      : {},
    account: { accountLinking: { enabled: true, trustedProviders: ["github"] } },
    advanced: { ipAddress: { disableIpTracking: true } },
    telemetry: { enabled: false },
  })

export type Auth = ReturnType<typeof createAuth>
