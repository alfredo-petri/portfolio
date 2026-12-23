import { readFileSync } from "node:fs"

import { describe, expect, it, vi } from "vitest"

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

const CANONICAL_ORIGIN = "https://alfredopetri.dev.br"

const production = {
  NODE_ENV: "production",
  PORTFOLIO_RUNTIME_ENV: "production",
  DEPLOYMENT_ENVIRONMENT: "production",
  DATABASE_URL: "postgres://portfolio_api:db-password-value@postgres:5432/portfolio",
  PORTFOLIO_ORGANIZATION_ID: ORG,
  OPERATION_HASH_SECRET: secret,
  BETTER_AUTH_SECRET: authSecret,
  CONTACT_RATE_LIMIT_SECRET: "contact-rate-limit-secret-with-32-characters",
  PUBLIC_ORIGIN: CANONICAL_ORIGIN,
  BETTER_AUTH_URL: CANONICAL_ORIGIN,
  WEB_ORIGINS: CANONICAL_ORIGIN,
  GITHUB_CLIENT_ID: "github-client",
  GITHUB_CLIENT_SECRET: "github-secret",
  API_SOCKET_PATH: "/run/portfolio/api/a.sock",
  SERVICE_VERSION: "1.2.3",
  SERVICE_COMMIT_SHA: "0123456789abcdef0123456789abcdef01234567",
  OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector:4318",
} satisfies NodeJS.ProcessEnv

const failure = (...args: Parameters<typeof loadApiConfig>): string => {
  try {
    loadApiConfig(...args)
  } catch (error) {
    return (error as Error).message
  }
  throw new Error("Expected the configuration to be refused")
}

describe("loadApiConfig in production", () => {
  it.each([
    ["HOST", "0.0.0.0"],
    ["PORT", "4000"],
  ])("refuses a TCP listener configured through %s", (name, value) => {
    expect(() => loadApiConfig({ ...production, [name]: value })).toThrow(name)
  })

  it("listens on the Unix socket of the configured slot", () => {
    expect(loadApiConfig(production)).toMatchObject({
      listen: { kind: "socket", path: "/run/portfolio/api/a.sock" },
      runtimeEnv: "production",
      deploymentEnvironment: "production",
      serviceVersion: "1.2.3",
      webOrigins: [CANONICAL_ORIGIN],
      auth: { baseURL: CANONICAL_ORIGIN, testCredentials: false },
    })
    expect(
      loadApiConfig({ ...production, API_SOCKET_PATH: "/run/portfolio/api/b.sock" }).listen
    ).toEqual({ kind: "socket", path: "/run/portfolio/api/b.sock" })
  })

  it.each([
    ["another service", "/run/portfolio/web/a.sock"],
    ["another slot", "/run/portfolio/api/c.sock"],
    ["another directory", "/tmp/api/a.sock"],
    ["a traversal", "/run/portfolio/api/../web/a.sock"],
    ["a relative path", "run/portfolio/api/a.sock"],
    ["an empty value", ""],
  ])("refuses the socket of %s without echoing it", (_case, path) => {
    const message = failure({ ...production, API_SOCKET_PATH: path })
    expect(message).toContain("API_SOCKET_PATH")
    if (path) expect(message).not.toContain(path)
  })

  it.each([
    ["API_SOCKET_PATH"],
    ["PUBLIC_ORIGIN"],
    ["GITHUB_CLIENT_ID"],
    ["GITHUB_CLIENT_SECRET"],
    ["CONTACT_RATE_LIMIT_SECRET"],
    ["DEPLOYMENT_ENVIRONMENT"],
    ["SERVICE_VERSION"],
    ["SERVICE_COMMIT_SHA"],
    ["OTEL_EXPORTER_OTLP_ENDPOINT"],
  ])("requires %s", (name) => {
    const env: NodeJS.ProcessEnv = { ...production }
    delete env[name]
    expect(() => loadApiConfig(env)).toThrow(name)
  })

  it.each([
    ["BETTER_AUTH_TRUSTED_ORIGINS", "https://foreign.example.com"],
    ["BETTER_AUTH_SECRETS", "2:another-secret-with-32-characters-or-more"],
    ["BETTER_AUTH_TELEMETRY", "1"],
    ["BETTER_AUTH_TEST_CREDENTIALS", "true"],
    ["TEST", "enabled-value"],
    ["TEST", ""],
  ])("refuses %s, which Better Auth reads outside this inventory", (name, value) => {
    const message = failure({ ...production, [name]: value })
    expect(message).toBe(`Invalid configuration: ${name}: must not be set in production`)
  })

  it("requires the GitHub credentials even when both are missing", () => {
    const env: NodeJS.ProcessEnv = { ...production }
    delete env.GITHUB_CLIENT_ID
    delete env.GITHUB_CLIENT_SECRET
    const message = failure(env)
    expect(message).toContain("GITHUB_CLIENT_ID")
    expect(message).toContain("GITHUB_CLIENT_SECRET")
  })

  it.each([
    ["DEPLOYMENT_ENVIRONMENT", "staging"],
    ["DEPLOYMENT_ENVIRONMENT", "test"],
    ["DEPLOYMENT_ENVIRONMENT", "preview"],
    ["DEPLOYMENT_ENVIRONMENT", "isolated"],
    ["DEPLOYMENT_ENVIRONMENT", "development"],
    ["PUBLIC_ORIGIN", "https://www.alfredopetri.dev.br"],
    ["BETTER_AUTH_URL", "https://auth.example.com"],
    ["WEB_ORIGINS", "https://test-host.example.com"],
    ["WEB_ORIGINS", `${CANONICAL_ORIGIN},https://test-host.example.com`],
    ["NODE_ENV", "test"],
    ["TEST_DATABASE_URL", "postgres://user:pass@127.0.0.1:5432/portfolio"],
    ["TEST_DATABASE_URL", ""],
    ["DATABASE_URL", "postgres://portfolio_api@postgres:5432/portfolio"],
    ["DATABASE_URL", "postgres://:unnamed-password@postgres:5432/portfolio"],
    ["SERVICE_VERSION", "1.2.3+local"],
    ["SERVICE_VERSION", "1.2.3-dirty"],
    ["SERVICE_VERSION", "local"],
    ["SERVICE_COMMIT_SHA", "0123456"],
    ["OTEL_EXPORTER_OTLP_ENDPOINT", ""],
  ])("refuses %s=%s", (name, value) => {
    const message = failure({ ...production, [name]: value })
    expect(message).toContain(name)
    if (value.includes("://") && value !== CANONICAL_ORIGIN) expect(message).not.toContain(value)
  })

  it.each([
    ["OPERATION_HASH_SECRET", "BETTER_AUTH_SECRET"],
    ["CONTACT_RATE_LIMIT_SECRET", "BETTER_AUTH_SECRET"],
    ["CONTACT_RATE_LIMIT_SECRET", "OPERATION_HASH_SECRET"],
  ] as const)("refuses %s equal to %s", (name, other) => {
    const message = failure({ ...production, [name]: production[other] })
    expect(message).toContain(name)
    expect(message).not.toContain(production[other])
  })

  it("refuses repeated secrets in preview too, naming the variables", () => {
    const preview = { ...production, PORTFOLIO_RUNTIME_ENV: "preview" }
    expect(loadApiConfig(preview).runtimeEnv).toBe("preview")
    expect(failure({ ...preview, CONTACT_RATE_LIMIT_SECRET: secret })).toBe(
      "Invalid configuration: " +
        "OPERATION_HASH_SECRET: must differ from the other secrets; " +
        "CONTACT_RATE_LIMIT_SECRET: must differ from the other secrets"
    )
  })
})

describe("loadApiConfig runtime environments", () => {
  it.each(["preview", "isolated"])(
    "runs the production digest in %s without the production gates",
    (runtimeEnv) => {
      const config = loadApiConfig({
        ...valid,
        CONTACT_RATE_LIMIT_SECRET: production.CONTACT_RATE_LIMIT_SECRET,
        PORTFOLIO_RUNTIME_ENV: runtimeEnv,
        DEPLOYMENT_ENVIRONMENT: "production",
        PUBLIC_ORIGIN: CANONICAL_ORIGIN,
        BETTER_AUTH_URL: CANONICAL_ORIGIN,
        WEB_ORIGINS: `${CANONICAL_ORIGIN},https://test-host.example.com`,
      })
      expect(config).toMatchObject({ runtimeEnv, deploymentEnvironment: "production" })
      expect(config.webOrigins).toEqual([CANONICAL_ORIGIN, "https://test-host.example.com"])
      expect(config.contactRateLimitSecret).toBe(production.CONTACT_RATE_LIMIT_SECRET)
    }
  )

  it("counts submissions in memory only in development and isolated", () => {
    const env = { ...valid, BETTER_AUTH_URL: CANONICAL_ORIGIN }
    for (const runtimeEnv of ["development", "isolated"]) {
      expect(
        loadApiConfig({ ...env, PORTFOLIO_RUNTIME_ENV: runtimeEnv }).contactRateLimitSecret
      ).toBeUndefined()
    }
    expect(failure({ ...env, PORTFOLIO_RUNTIME_ENV: "preview" })).toBe(
      "Invalid configuration: CONTACT_RATE_LIMIT_SECRET: is required in preview"
    )
  })

  it.each(["preview", "isolated"])("refuses plain HTTP origins in %s", (runtimeEnv) => {
    const env = { ...valid, PORTFOLIO_RUNTIME_ENV: runtimeEnv, BETTER_AUTH_URL: CANONICAL_ORIGIN }
    expect(() => loadApiConfig({ ...env, WEB_ORIGINS: "http://localhost:4321" })).toThrow(
      "WEB_ORIGINS"
    )
    expect(() => loadApiConfig({ ...env, BETTER_AUTH_URL: "http://127.0.0.1:4000" })).toThrow(
      "BETTER_AUTH_URL"
    )
    expect(() => loadApiConfig({ ...env, PUBLIC_ORIGIN: "http://127.0.0.1:4321" })).toThrow(
      "PUBLIC_ORIGIN"
    )
  })

  it("accepts HTTP only for loopback origins in development", () => {
    expect(
      loadApiConfig({ ...valid, WEB_ORIGINS: "http://localhost:4321,http://[::1]:4321" }).webOrigins
    ).toEqual(["http://localhost:4321", "http://[::1]:4321"])
    expect(() => loadApiConfig({ ...valid, WEB_ORIGINS: "http://web.example.com" })).toThrow(
      "WEB_ORIGINS"
    )
  })

  it.each(["NODE_ENV", "DEPLOYMENT_ENVIRONMENT"])(
    "refuses a missing runtime environment when %s is production",
    (name) => {
      expect(() => loadApiConfig({ ...valid, [name]: "production" })).toThrow(
        "PORTFOLIO_RUNTIME_ENV"
      )
    }
  )

  it("refuses unknown environment names", () => {
    expect(() => loadApiConfig({ ...valid, PORTFOLIO_RUNTIME_ENV: "prod" })).toThrow(
      "PORTFOLIO_RUNTIME_ENV"
    )
    expect(() => loadApiConfig({ ...valid, DEPLOYMENT_ENVIRONMENT: "prod" })).toThrow(
      "DEPLOYMENT_ENVIRONMENT"
    )
    expect(() => loadApiConfig({ ...valid, NODE_ENV: "staging" })).toThrow("NODE_ENV")
  })

  it("refuses a socket combined with a TCP listener in any environment", () => {
    expect(() =>
      loadApiConfig({
        ...valid,
        PORTFOLIO_RUNTIME_ENV: "development",
        API_SOCKET_PATH: "/run/portfolio/api/a.sock",
        PORT: "4000",
      })
    ).toThrow(/: PORT: [^;]*$/)
  })

  it("refuses a socket when the runtime environment is not declared", () => {
    const env = { ...valid, API_SOCKET_PATH: "/run/portfolio/api/a.sock" }
    expect(failure(env)).toBe(
      "Invalid configuration: PORTFOLIO_RUNTIME_ENV: is required when API_SOCKET_PATH is set"
    )
    expect(loadApiConfig({ ...env, PORTFOLIO_RUNTIME_ENV: "development" }).listen).toEqual({
      kind: "socket",
      path: "/run/portfolio/api/a.sock",
    })
  })
})

describe("loadApiConfig exact origins (P2-OP-01)", () => {
  it.each([
    ["a trailing slash", "https://web.example.com/"],
    ["a path", "https://web.example.com/app"],
    ["a query", "https://web.example.com?draft=1"],
    ["a fragment", "https://web.example.com#top"],
    ["credentials", "https://user:pass@web.example.com"],
    ["a wildcard host", "https://*.example.com"],
    ["a wildcard", "*"],
    ["uppercase letters", "https://Web.example.com"],
    ["the default port", "https://web.example.com:443"],
    ["another protocol", "ftp://web.example.com"],
    ["the null origin", "null"],
    ["an empty entry", "https://web.example.com,,https://www.example.com"],
    ["a trailing comma", "https://web.example.com,"],
    ["only an empty value", ""],
  ])("refuses WEB_ORIGINS with %s", (_case, value) => {
    const message = failure({ ...valid, WEB_ORIGINS: value })
    expect(message).toContain("WEB_ORIGINS")
    if (value.length > 4) expect(message).not.toContain(value)
  })

  it.each([
    ["PUBLIC_ORIGIN", "https://web.example.com/"],
    ["BETTER_AUTH_URL", "https://web.example.com/auth"],
  ])("refuses %s that is not an exact origin", (name, value) => {
    expect(() => loadApiConfig({ ...valid, [name]: value })).toThrow(name)
  })
})

describe("loadApiConfig limits", () => {
  it("uses the approved defaults", () => {
    expect(loadApiConfig(valid)).toMatchObject({ shutdownTimeoutMs: 4000, traceSampleRatio: 1 })
  })

  it("accepts the boundaries", () => {
    expect(
      loadApiConfig({
        ...valid,
        SHUTDOWN_TIMEOUT_MS: "3000",
        TRACE_SAMPLE_RATIO: "0.01",
        API_REPLICAS: "1",
      })
    ).toMatchObject({ shutdownTimeoutMs: 3000, traceSampleRatio: 0.01 })
  })

  it.each([
    ["SHUTDOWN_TIMEOUT_MS", "2999"],
    ["SHUTDOWN_TIMEOUT_MS", "4001"],
    ["SHUTDOWN_TIMEOUT_MS", "3500.5"],
    ["API_REPLICAS", "2"],
    ["API_REPLICAS", "0"],
    ["TRACE_SAMPLE_RATIO", "0"],
    ["TRACE_SAMPLE_RATIO", "0.009"],
    ["TRACE_SAMPLE_RATIO", "1.1"],
    ["TRACE_SAMPLE_RATIO", "all"],
    ["CONTACT_RATE_LIMIT_SECRET", "short"],
  ])("refuses %s=%s", (name, value) => {
    expect(() => loadApiConfig({ ...valid, [name]: value })).toThrow(name)
  })
})

describe("loadApiConfig namespace", () => {
  it("refuses unknown PORTFOLIO_ variables without echoing their values", () => {
    const message = failure({ ...valid, PORTFOLIO_TYPO: "typo-value" })
    expect(message).toContain("PORTFOLIO_TYPO")
    expect(message).not.toContain("typo-value")
  })

  it("accepts a realistic container environment and ignores tool and other-service variables", () => {
    const config = loadApiConfig({
      ...valid,
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/node",
      HOSTNAME: "3f1c2a",
      LANG: "C.UTF-8",
      PWD: "/app",
      NODE_VERSION: "26.15.1",
      NODE_OPTIONS: "--enable-source-maps",
      CI: "true",
      DOCKER_HOST: "unix:///run/user/1000/docker.sock",
      PORTFOLIO_DOCKER_CONTEXT: "rootless",
      PORTFOLIO_BACKUP_POSTGRES_IMAGE: "postgres:18",
      PORTFOLIO_TEST_PG_CONTAINER: "portfolio-test-pg",
      WORKER_CONCURRENCY: "not-read-by-the-api",
      WEB_SOCKET_PATH: "not-read-by-the-api",
    })
    expect(config).toEqual(loadApiConfig(valid))
  })
})

describe("loadApiConfig service version", () => {
  it("does not read package.json when SERVICE_VERSION is set", () => {
    const readManifestVersion = vi.fn(() => "9.9.9")
    const config = loadApiConfig({ ...valid, SERVICE_VERSION: "1.2.3" }, { readManifestVersion })
    expect(config.serviceVersion).toBe("1.2.3")
    expect(readManifestVersion).not.toHaveBeenCalled()
  })

  it("falls back to the product manifest only when SERVICE_VERSION is missing", () => {
    expect(loadApiConfig(valid, { readManifestVersion: () => "9.9.9" }).serviceVersion).toBe(
      "9.9.9"
    )
  })

  it("reads the real product manifest when SERVICE_VERSION is absent", () => {
    const expected = (
      JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as {
        version: string
      }
    ).version
    expect(loadApiConfig(valid).serviceVersion).toBe(expected)
  })

  it("asks for SERVICE_VERSION when the manifest cannot be read", () => {
    const readManifestVersion = () => {
      throw new Error("ENOENT: /srv/private/package.json")
    }
    const message = failure(valid, { readManifestVersion })
    expect(message).toContain("SERVICE_VERSION")
    expect(message).not.toContain("/srv/private")
  })
})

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
      runtimeEnv: "development",
      listen: { kind: "tcp", host: "127.0.0.1", port: 4100 },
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

    expect(config.listen).toEqual({ kind: "tcp", host: "127.0.0.1", port: 4000 })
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
