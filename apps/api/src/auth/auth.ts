import { betterAuth, type BetterAuthPlugin } from "better-auth"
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

export type AuthOptions = {
  plugins?: BetterAuthPlugin[]
  logger?: {
    disabled?: boolean
    level?: "debug" | "info" | "warn" | "error"
    log?: (level: "debug" | "info" | "warn" | "error", message: string, ...args: unknown[]) => void
  }
}

// Identity and sessions only. Sign-up is closed: GitHub signs in existing users, whose permissions
// come from app.access_grant (Spec 003, approved decisions).
export const createAuth = (db: Database, config: AuthConfig, options: AuthOptions = {}) => {
  if (config.testCredentials && process.env.NODE_ENV !== "test") {
    throw new Error("Email and password credentials are only allowed in tests")
  }
  return betterAuth({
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
    // This product signs in only through GitHub OAuth. Unlinking the sole provider would lock the
    // owner out, so the endpoint stays unavailable and the API role has no DELETE on auth.account.
    disabledPaths: ["/unlink-account"],
    emailAndPassword: { enabled: config.testCredentials },
    plugins: options.plugins ?? [],
    ...(options.logger ? { logger: options.logger as never } : {}),
    socialProviders: config.github
      ? {
          github: {
            clientId: config.github.clientId,
            clientSecret: config.github.clientSecret,
            disableSignUp: true,
          },
        }
      : {},
    // The owner is linked only by a provider-verified email; no trusted provider bypasses it.
    account: {
      accountLinking: {
        enabled: true,
        disableImplicitLinking: false,
        requireLocalEmailVerified: true,
        trustedProviders: [],
      },
    },
    advanced: { ipAddress: { disableIpTracking: true } },
    telemetry: { enabled: false },
  })
}

export type Auth = ReturnType<typeof createAuth>
