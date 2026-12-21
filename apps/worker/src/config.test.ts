import { describe, expect, it } from "vitest"

import { loadWorkerConfig } from "./config.ts"

const valid = {
  DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/portfolio",
} satisfies NodeJS.ProcessEnv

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
        WORKER_HEALTH_HOST: "0.0.0.0",
        WORKER_BACKGROUND: "false",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
      })
    ).toMatchObject({
      serviceVersion: "2.0.0",
      deploymentEnvironment: "staging",
      healthPort: 19464,
      healthHost: "0.0.0.0",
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
