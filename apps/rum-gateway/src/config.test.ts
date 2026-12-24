import { readFileSync } from "node:fs"

import { describe, expect, it, vi } from "vitest"

import { loadGatewayConfig, type VersionPair } from "./config.ts"

const VERSION = "1.2.3"
const COMMIT = "a".repeat(40)
const SOCKET = "/run/portfolio/rum/a.sock"
const CANONICAL = "https://alfredopetri.dev.br"
const ENDPOINT = "http://collector:4318"
const PRODUCT_VERSION = (
  JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as {
    version: string
  }
).version

const production = (extra: Record<string, string | undefined> = {}) => ({
  PORTFOLIO_RUNTIME_ENV: "production",
  DEPLOYMENT_ENVIRONMENT: "production",
  SERVICE_VERSION: VERSION,
  SERVICE_COMMIT_SHA: COMMIT,
  WEB_ORIGINS: CANONICAL,
  RUM_GATEWAY_SOCKET_PATH: SOCKET,
  OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT,
  ...extra,
})

const load = (
  env: Record<string, string | undefined>,
  options: { readManifestVersion?: () => string; extraVersionPairs?: readonly VersionPair[] } = {}
) =>
  loadGatewayConfig(env as NodeJS.ProcessEnv, {
    readManifestVersion: options.readManifestVersion ?? (() => "9.9.9"),
    ...(options.extraVersionPairs ? { extraVersionPairs: options.extraVersionPairs } : {}),
  })

const expectError = (env: Record<string, string | undefined>, pattern: RegExp) => {
  expect(() => load(env)).toThrow(pattern)
}

describe("loadGatewayConfig", () => {
  it("loads a valid production configuration with conservative defaults", () => {
    expect(load(production())).toEqual({
      serviceVersion: VERSION,
      serviceCommitSha: COMMIT,
      runtimeEnv: "production",
      deploymentEnvironment: "production",
      listen: { kind: "socket", path: SOCKET },
      webOrigins: [CANONICAL],
      otelEndpoint: ENDPOINT,
      traceSampleRatio: 1,
      rumSampleRatio: 1,
      shutdownTimeoutMs: 4_000,
      acceptedVersionPairs: [{ serviceVersion: VERSION, vcsRevision: COMMIT }],
    })
  })

  it("removes the trailing slash of the collector endpoint", () => {
    expect(load(production({ OTEL_EXPORTER_OTLP_ENDPOINT: `${ENDPOINT}///` })).otelEndpoint).toBe(
      ENDPOINT
    )
  })

  it("accepts the same digest in preview and isolated with the descriptor environment", () => {
    for (const mode of ["preview", "isolated"] as const) {
      const config = load(
        production({
          PORTFOLIO_RUNTIME_ENV: mode,
          WEB_ORIGINS: `${CANONICAL},https://preview.example.test`,
          TEST_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/portfolio",
          NODE_ENV: "test",
        })
      )
      expect(config.runtimeEnv).toBe(mode)
      expect(config.deploymentEnvironment).toBe("production")
      expect(config.webOrigins).toEqual([CANONICAL, "https://preview.example.test"])
    }
  })

  it("accepts explicit local origins only in development", () => {
    const local = {
      PORTFOLIO_RUNTIME_ENV: "development",
      DEPLOYMENT_ENVIRONMENT: "test",
      SERVICE_COMMIT_SHA: COMMIT,
      WEB_ORIGINS: "http://127.0.0.1:4321,http://localhost:4321",
      RUM_GATEWAY_SOCKET_PATH: "/run/portfolio/rum/b.sock",
    }
    const config = load(local)
    expect(config.runtimeEnv).toBe("development")
    expect(config.serviceVersion).toBe("9.9.9")
    expect(config.otelEndpoint).toBeUndefined()
    expect(config.listen).toEqual({ kind: "socket", path: "/run/portfolio/rum/b.sock" })
    expectError({ ...local, PORTFOLIO_RUNTIME_ENV: "preview" }, /WEB_ORIGINS/)
    expectError({ ...local, WEB_ORIGINS: "http://example.com" }, /WEB_ORIGINS/)
  })

  it.each([
    ["PORTFOLIO_RUNTIME_ENV", undefined],
    ["PORTFOLIO_RUNTIME_ENV", "staging"],
    ["RUM_GATEWAY_SOCKET_PATH", undefined],
    ["RUM_GATEWAY_SOCKET_PATH", "/run/portfolio/rum/c.sock"],
    ["RUM_GATEWAY_SOCKET_PATH", "/run/portfolio/api/a.sock"],
    ["RUM_GATEWAY_SOCKET_PATH", "/tmp/rum.sock"],
    ["WEB_ORIGINS", undefined],
    ["WEB_ORIGINS", "https://example.com"],
    ["WEB_ORIGINS", `${CANONICAL},https://preview.example.test`],
    ["WEB_ORIGINS", `${CANONICAL}/`],
    ["WEB_ORIGINS", `${CANONICAL},`],
    ["WEB_ORIGINS", "http://alfredopetri.dev.br"],
    ["WEB_ORIGINS", "https://*.alfredopetri.dev.br"],
    ["OTEL_EXPORTER_OTLP_ENDPOINT", undefined],
    ["OTEL_EXPORTER_OTLP_ENDPOINT", "ftp://collector:4318"],
    ["OTEL_EXPORTER_OTLP_ENDPOINT", "http://user:pass@collector:4318"],
    ["OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318?x=1"],
    ["DEPLOYMENT_ENVIRONMENT", "staging"],
    ["DEPLOYMENT_ENVIRONMENT", "test"],
    ["DEPLOYMENT_ENVIRONMENT", "preview"],
    ["NODE_ENV", "test"],
    ["TEST_DATABASE_URL", "postgres://user:pass@127.0.0.1:5432/portfolio"],
    ["SERVICE_VERSION", undefined],
    ["SERVICE_VERSION", "1.2.3+local"],
    ["SERVICE_VERSION", "1.2.3-alpha"],
    ["SERVICE_COMMIT_SHA", undefined],
    ["SERVICE_COMMIT_SHA", "abc123"],
    ["SERVICE_COMMIT_SHA", "A".repeat(40)],
    ["RUM_SAMPLE_RATIO", "0.09"],
    ["RUM_SAMPLE_RATIO", "1.01"],
    ["RUM_SAMPLE_RATIO", "abc"],
    ["TRACE_SAMPLE_RATIO", "0"],
    ["TRACE_SAMPLE_RATIO", "1.1"],
    ["SHUTDOWN_TIMEOUT_MS", "2999"],
    ["SHUTDOWN_TIMEOUT_MS", "4001"],
    ["SHUTDOWN_TIMEOUT_MS", "3500.5"],
    ["HOST", "127.0.0.1"],
    ["PORT", "4100"],
  ])("refuses production with %s=%s", (name, value) => {
    expectError(production({ [name]: value }), new RegExp(name))
  })

  it("accepts sampling and shutdown bounds, including canonical socket b", () => {
    const config = load(
      production({
        RUM_SAMPLE_RATIO: "0.1",
        TRACE_SAMPLE_RATIO: "0.01",
        SHUTDOWN_TIMEOUT_MS: "3000",
        RUM_GATEWAY_SOCKET_PATH: "/run/portfolio/rum/b.sock",
      })
    )
    expect(config.rumSampleRatio).toBe(0.1)
    expect(config.traceSampleRatio).toBe(0.01)
    expect(config.shutdownTimeoutMs).toBe(3_000)
    expect(config.listen.path).toBe("/run/portfolio/rum/b.sock")
  })

  it("requires PORTFOLIO_RUNTIME_ENV when the socket or production is declared", () => {
    expectError(production({ PORTFOLIO_RUNTIME_ENV: undefined }), /PORTFOLIO_RUNTIME_ENV/)
    expectError(
      {
        PORTFOLIO_RUNTIME_ENV: undefined,
        DEPLOYMENT_ENVIRONMENT: "development",
        RUM_GATEWAY_SOCKET_PATH: SOCKET,
        SERVICE_COMMIT_SHA: COMMIT,
        WEB_ORIGINS: "http://127.0.0.1:4321",
      },
      /PORTFOLIO_RUNTIME_ENV: is required when RUM_GATEWAY_SOCKET_PATH is set/
    )
    expectError(
      production({ PORTFOLIO_RUNTIME_ENV: undefined, DEPLOYMENT_ENVIRONMENT: "development" }),
      /PORTFOLIO_RUNTIME_ENV/
    )
  })

  it("rejects unknown PORTFOLIO_* variables without echoing values", () => {
    const run = () => load(production({ PORTFOLIO_TYPO: "secret-value" }))
    expect(run).toThrow(/PORTFOLIO_TYPO/)
    expect(run).not.toThrow(/secret-value/)
  })

  it("accepts a realistic container environment and ignores known tool variables", () => {
    const config = load(
      production({
        PATH: "/usr/local/bin:/usr/bin",
        HOME: "/home/node",
        HOSTNAME: "3f1c2a",
        LANG: "C.UTF-8",
        NODE_OPTIONS: "",
        PORTFOLIO_DOCKER_CONTEXT: "rootless",
        PORTFOLIO_BACKUP_POSTGRES_IMAGE: "postgres:18",
        PORTFOLIO_TEST_PG_CONTAINER: "example",
      })
    )
    expect(config.listen).toEqual({ kind: "socket", path: SOCKET })
  })

  it("reads the manifest version only when SERVICE_VERSION is absent", () => {
    const readManifestVersion = vi.fn(() => PRODUCT_VERSION)
    const config = load(
      {
        PORTFOLIO_RUNTIME_ENV: "development",
        DEPLOYMENT_ENVIRONMENT: "development",
        SERVICE_COMMIT_SHA: COMMIT,
        WEB_ORIGINS: "http://127.0.0.1:4321",
        RUM_GATEWAY_SOCKET_PATH: SOCKET,
      },
      { readManifestVersion }
    )
    expect(readManifestVersion).toHaveBeenCalledTimes(1)
    expect(config.serviceVersion).toBe(PRODUCT_VERSION)

    readManifestVersion.mockClear()
    load(production(), { readManifestVersion })
    expect(readManifestVersion).not.toHaveBeenCalled()
  })

  it("fails closed without a readable product manifest outside production", () => {
    expect(() =>
      load(
        {
          PORTFOLIO_RUNTIME_ENV: "development",
          DEPLOYMENT_ENVIRONMENT: "development",
          SERVICE_COMMIT_SHA: COMMIT,
          WEB_ORIGINS: "http://127.0.0.1:4321",
          RUM_GATEWAY_SOCKET_PATH: SOCKET,
        },
        {
          readManifestVersion: () => {
            throw new Error("missing")
          },
        }
      )
    ).toThrow(/SERVICE_VERSION/)
  })

  it("loads optional validated contingency pairs from RUM_VERSION_ALLOWLIST", () => {
    const observed = { serviceVersion: "1.2.4", vcsRevision: "b".repeat(40) }
    const second = { serviceVersion: "1.2.5", vcsRevision: "c".repeat(40) }
    const config = load(
      production({
        RUM_VERSION_ALLOWLIST: `${observed.serviceVersion}:${observed.vcsRevision},${second.serviceVersion}:${second.vcsRevision}`,
      }),
      { extraVersionPairs: [second] }
    )
    expect(config.acceptedVersionPairs).toEqual([
      { serviceVersion: VERSION, vcsRevision: COMMIT },
      observed,
      second,
    ])
    expect(
      load(production({ RUM_VERSION_ALLOWLIST: `${VERSION}:${COMMIT}` })).acceptedVersionPairs
    ).toEqual([{ serviceVersion: VERSION, vcsRevision: COMMIT }])

    for (const invalid of [
      "",
      "1.2.4",
      "1.2.4:abc",
      "1.2.4+sha:" + "b".repeat(40),
      `1.2.4:${"B".repeat(40)}`,
      `1.2.4:${"b".repeat(40)},`,
      `,1.2.4:${"b".repeat(40)}`,
      `1.2.4:${"b".repeat(40)}:extra`,
      "secret-allowlist-value",
    ]) {
      expectError(production({ RUM_VERSION_ALLOWLIST: invalid }), /RUM_VERSION_ALLOWLIST/)
      if (invalid !== "") {
        try {
          load(production({ RUM_VERSION_ALLOWLIST: invalid }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          expect(message).not.toContain(invalid)
        }
      }
    }
  })

  it("accepts contingency descriptor pairs and rejects cross combinations by pairing", () => {
    const observed = { serviceVersion: "1.2.4", vcsRevision: "b".repeat(40) }
    const config = load(production(), { extraVersionPairs: [observed] })
    expect(config.acceptedVersionPairs).toEqual([
      { serviceVersion: VERSION, vcsRevision: COMMIT },
      observed,
    ])
    expect(() =>
      load(production(), {
        extraVersionPairs: [{ serviceVersion: "1.2.3+sha", vcsRevision: COMMIT }],
      })
    ).toThrow(/RUM_VERSION_ALLOWLIST/)
    expect(() =>
      load(production(), {
        extraVersionPairs: [{ serviceVersion: "1.2.4", vcsRevision: "UPPER" }],
      })
    ).toThrow(/RUM_VERSION_ALLOWLIST/)
  })

  it("does not echo invalid configuration values in errors", () => {
    const run = () =>
      load(
        production({
          WEB_ORIGINS: "https://secret.example/path?token=leak",
          SERVICE_COMMIT_SHA: "not-a-sha-leak",
        })
      )
    expect(run).toThrow(/WEB_ORIGINS/)
    try {
      run()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      expect(message).not.toContain("secret.example")
      expect(message).not.toContain("token=leak")
      expect(message).not.toContain("not-a-sha-leak")
    }
  })
})
