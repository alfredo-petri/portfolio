import { readFileSync } from "node:fs"

import { describe, expect, it, vi } from "vitest"

import { loadWorkerConfig } from "./config.ts"

const valid = {
  DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/portfolio",
} satisfies NodeJS.ProcessEnv

const production = {
  NODE_ENV: "production",
  PORTFOLIO_RUNTIME_ENV: "production",
  DEPLOYMENT_ENVIRONMENT: "production",
  DATABASE_URL: "postgres://portfolio_worker:db-password-value@postgres:5432/portfolio",
  SERVICE_VERSION: "1.2.3",
  SERVICE_COMMIT_SHA: "0123456789abcdef0123456789abcdef01234567",
  OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector:4318",
} satisfies NodeJS.ProcessEnv

describe("loadWorkerConfig in production", () => {
  it("accepts a complete environment", () => {
    expect(loadWorkerConfig(production)).toMatchObject({
      runtimeEnv: "production",
      deploymentEnvironment: "production",
      serviceVersion: "1.2.3",
      background: true,
      healthHost: "127.0.0.1",
    })
  })

  it.each([
    ["DEPLOYMENT_ENVIRONMENT"],
    ["SERVICE_VERSION"],
    ["SERVICE_COMMIT_SHA"],
    ["OTEL_EXPORTER_OTLP_ENDPOINT"],
  ])("requires %s", (name) => {
    const env: NodeJS.ProcessEnv = { ...production }
    delete env[name]
    expect(() => loadWorkerConfig(env)).toThrow(name)
  })

  it.each([
    ["WORKER_BACKGROUND", "false"],
    ["NODE_ENV", "test"],
    ["DEPLOYMENT_ENVIRONMENT", "staging"],
    ["TEST_DATABASE_URL", "postgres://user:pass@127.0.0.1:5432/portfolio"],
    ["DATABASE_URL", "postgres://portfolio_worker@postgres:5432/portfolio"],
    ["SERVICE_VERSION", "1.2.3+local"],
  ])("refuses %s=%s", (name, value) => {
    expect(() => loadWorkerConfig({ ...production, [name]: value })).toThrow(name)
  })
})

describe("loadWorkerConfig limits", () => {
  it("uses the approved defaults", () => {
    expect(loadWorkerConfig(valid)).toMatchObject({
      concurrency: 2,
      shutdownTimeoutMs: 13_000,
      traceSampleRatio: 1,
    })
  })

  it("accepts the boundaries and the IPv6 loopback", () => {
    expect(
      loadWorkerConfig({
        ...valid,
        WORKER_CONCURRENCY: "4",
        SHUTDOWN_TIMEOUT_MS: "12500",
        WORKER_HEALTH_HOST: "::1",
      })
    ).toMatchObject({ concurrency: 4, shutdownTimeoutMs: 12_500, healthHost: "::1" })
  })

  it.each([
    ["WORKER_CONCURRENCY", "0"],
    ["WORKER_CONCURRENCY", "5"],
    ["WORKER_CONCURRENCY", "-1"],
    ["WORKER_CONCURRENCY", "1.5"],
    ["WORKER_CONCURRENCY", "two"],
    ["SHUTDOWN_TIMEOUT_MS", "12499"],
    ["SHUTDOWN_TIMEOUT_MS", "13001"],
    ["WORKER_HEALTH_HOST", "0.0.0.0"],
    ["WORKER_HEALTH_HOST", "10.0.0.5"],
    ["WORKER_HEALTH_HOST", "localhost"],
  ])("refuses %s=%s", (name, value) => {
    expect(() => loadWorkerConfig({ ...valid, [name]: value })).toThrow(name)
  })
})

describe("loadWorkerConfig environment", () => {
  it("refuses unknown PORTFOLIO_ variables and ignores tools and other services", () => {
    expect(() => loadWorkerConfig({ ...valid, PORTFOLIO_TYPO: "1" })).toThrow("PORTFOLIO_TYPO")
    expect(
      loadWorkerConfig({
        ...valid,
        PATH: "/usr/bin",
        HOSTNAME: "3f1c2a",
        PORTFOLIO_DOCKER_CONTEXT: "rootless",
        PORTFOLIO_ORGANIZATION_ID: "read-by-the-api-only",
        HOST: "read-by-the-api-only",
      })
    ).toEqual(loadWorkerConfig(valid))
  })

  it("reads the real product manifest when SERVICE_VERSION is absent", () => {
    const expected = (
      JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as {
        version: string
      }
    ).version
    expect(loadWorkerConfig(valid).serviceVersion).toBe(expected)
  })

  it("does not read package.json when SERVICE_VERSION is set", () => {
    const readManifestVersion = vi.fn(() => "9.9.9")
    loadWorkerConfig({ ...valid, SERVICE_VERSION: "1.2.3" }, { readManifestVersion })
    expect(readManifestVersion).not.toHaveBeenCalled()
    expect(loadWorkerConfig(valid, { readManifestVersion }).serviceVersion).toBe("9.9.9")
  })
})

describe("loadWorkerConfig", () => {
  it("parses a valid environment with defaults", () => {
    const config = loadWorkerConfig(valid)

    expect(config).toMatchObject({
      databaseUrl: valid.DATABASE_URL,
      background: true,
      healthPort: 9464,
      healthHost: "127.0.0.1",
      deploymentEnvironment: "development",
    })
    expect(config.serviceVersion).toMatch(/^\d+\.\d+\.\d+/)
    expect(config.otelEndpoint).toBeUndefined()
  })

  it("accepts explicit values", () => {
    expect(
      loadWorkerConfig({
        ...valid,
        SERVICE_VERSION: "2.0.0",
        DEPLOYMENT_ENVIRONMENT: "staging",
        WORKER_HEALTH_PORT: "19464",
        WORKER_HEALTH_HOST: "::1",
        WORKER_BACKGROUND: "false",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
      })
    ).toMatchObject({
      serviceVersion: "2.0.0",
      deploymentEnvironment: "staging",
      healthPort: 19464,
      healthHost: "::1",
      background: false,
      otelEndpoint: "http://127.0.0.1:4318",
    })
  })

  it("rejects missing or invalid values without echoing them", () => {
    expect(() => loadWorkerConfig({})).toThrow("DATABASE_URL")
    expect(() => loadWorkerConfig({ ...valid, DATABASE_URL: "not-a-url" })).toThrow("DATABASE_URL")
    expect(() => loadWorkerConfig({ ...valid, WORKER_HEALTH_PORT: "99999" })).toThrow(
      "WORKER_HEALTH_PORT"
    )
    expect(() => loadWorkerConfig({ ...valid, WORKER_BACKGROUND: "maybe" })).toThrow(
      "WORKER_BACKGROUND"
    )
    expect(() => loadWorkerConfig({ ...valid, OTEL_EXPORTER_OTLP_ENDPOINT: "not-a-url" })).toThrow(
      "OTEL_EXPORTER_OTLP_ENDPOINT"
    )
  })
})
