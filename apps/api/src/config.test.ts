import { describe, expect, it } from "vitest"

import { CONTACT_RATE_LIMIT, loadApiConfig } from "./config.ts"

const ORG = "0190d5a0-0000-7000-8000-00000000a0b1"
const secret = "operation-hash-secret-with-32-characters-min"
const authSecret = "better-auth-secret-with-32-characters-min"

const valid = {
  DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/portfolio",
  PORTFOLIO_ORGANIZATION_ID: ORG,
  OPERATION_HASH_SECRET: secret,
  BETTER_AUTH_SECRET: authSecret,
  BETTER_AUTH_URL: "http://127.0.0.1:4000",
  WEB_ORIGINS: "https://web.example.com,https://www.example.com",
  GITHUB_CLIENT_ID: "github-client",
  GITHUB_CLIENT_SECRET: "github-secret",
} satisfies NodeJS.ProcessEnv

describe("loadApiConfig", () => {
  it("parses a valid environment and never enables test credentials", () => {
    const config = loadApiConfig({
      ...valid,
      PORT: "4100",
      HOST: "127.0.0.1",
      SERVICE_VERSION: "1.2.3",
      DEPLOYMENT_ENVIRONMENT: "staging",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
      BETTER_AUTH_TEST_CREDENTIALS: "true",
    })

    expect(config).toMatchObject({
      databaseUrl: valid.DATABASE_URL,
      organizationId: ORG,
      operationHashSecret: secret,
      serviceVersion: "1.2.3",
      deploymentEnvironment: "staging",
      port: 4100,
      host: "127.0.0.1",
      contactRateLimit: CONTACT_RATE_LIMIT,
      webOrigins: ["https://web.example.com", "https://www.example.com"],
      otelEndpoint: "http://127.0.0.1:4318",
      auth: {
        secret: authSecret,
        baseURL: "http://127.0.0.1:4000",
        trustedOrigins: ["https://web.example.com", "https://www.example.com"],
        github: { clientId: "github-client", clientSecret: "github-secret" },
        testCredentials: false,
      },
    })
  })

  it("canonicalizes the organization UUID to lowercase", () => {
    const config = loadApiConfig({ ...valid, PORTFOLIO_ORGANIZATION_ID: ORG.toUpperCase() })
    expect(config.organizationId).toBe(ORG)
  })

  it("uses safe defaults for optional values", () => {
    const withoutGithub: NodeJS.ProcessEnv = { ...valid }
    delete withoutGithub.GITHUB_CLIENT_ID
    delete withoutGithub.GITHUB_CLIENT_SECRET
    const config = loadApiConfig(withoutGithub)

    expect(config.port).toBe(4000)
    expect(config.host).toBe("127.0.0.1")
    expect(config.deploymentEnvironment).toBe("development")
    expect(config.auth.github).toBeNull()
    expect(config.serviceVersion).toMatch(/^\d+\.\d+\.\d+/)
    expect(config.otelEndpoint).toBeUndefined()
  })

  it.each([
    ["DATABASE_URL"],
    ["PORTFOLIO_ORGANIZATION_ID"],
    ["OPERATION_HASH_SECRET"],
    ["BETTER_AUTH_SECRET"],
    ["BETTER_AUTH_URL"],
    ["WEB_ORIGINS"],
  ])("rejects missing %s without echoing values", (name) => {
    const env = { ...valid }
    delete env[name as keyof typeof env]

    expect(() => loadApiConfig(env)).toThrow(name)
  })

  it("rejects invalid organization id, short secrets and partial GitHub credentials", () => {
    expect(() => loadApiConfig({ ...valid, PORTFOLIO_ORGANIZATION_ID: "not-a-uuid" })).toThrow(
      "PORTFOLIO_ORGANIZATION_ID"
    )
    expect(() => loadApiConfig({ ...valid, OPERATION_HASH_SECRET: "short-secret-value" })).toThrow(
      "OPERATION_HASH_SECRET"
    )
    expect(() => loadApiConfig({ ...valid, BETTER_AUTH_SECRET: "short" })).toThrow(
      "BETTER_AUTH_SECRET"
    )
    const partial = { ...valid }
    delete (partial as Partial<typeof valid>).GITHUB_CLIENT_SECRET
    expect(() => loadApiConfig(partial)).toThrow("GITHUB_CLIENT_SECRET")
    expect(() => loadApiConfig({ ...valid, WEB_ORIGINS: "not-a-url" })).toThrow("WEB_ORIGINS")
    expect(() => loadApiConfig({ ...valid, PORT: "70000" })).toThrow("PORT")
  })

  it("does not print secret values in validation errors", () => {
    let message = ""
    try {
      loadApiConfig({ ...valid, OPERATION_HASH_SECRET: "tiny-secret-value" })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain("OPERATION_HASH_SECRET")
    expect(message).not.toContain("tiny-secret-value")
    expect(message).not.toContain(authSecret)
    expect(message).not.toContain("github-secret")
  })
})
