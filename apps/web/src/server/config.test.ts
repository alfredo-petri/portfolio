import { readFileSync } from "node:fs"

import { describe, expect, it, vi } from "vitest"

import { loadWebConfig } from "./config.ts"

const VERSION = "1.2.3"
const COMMIT = "a".repeat(40)
const SOCKET = "/run/portfolio/web/a.sock"
const ORIGIN = "https://alfredopetri.dev.br"
const PRODUCT_VERSION = (
  JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8")) as {
    version: string
  }
).version

const production = (extra: Record<string, string | undefined> = {}) => ({
  PORTFOLIO_RUNTIME_ENV: "production",
  DEPLOYMENT_ENVIRONMENT: "production",
  SERVICE_VERSION: VERSION,
  SERVICE_COMMIT_SHA: COMMIT,
  PUBLIC_ORIGIN: ORIGIN,
  WEB_SOCKET_PATH: SOCKET,
  ...extra,
})

const load = (
  env: Record<string, string | undefined>,
  readManifestVersion: () => string = () => "9.9.9"
) => loadWebConfig(env as NodeJS.ProcessEnv, { readManifestVersion })

const expectConfigError = (env: Record<string, string | undefined>, pattern: RegExp) => {
  const run = () => load(env)
  expect(run).toThrow(pattern)
}

describe("loadWebConfig", () => {
  it("loads a valid production configuration", () => {
    expect(load(production())).toEqual({
      serviceVersion: VERSION,
      serviceCommitSha: COMMIT,
      runtimeEnv: "production",
      deploymentEnvironment: "production",
      publicOrigin: ORIGIN,
      listen: { kind: "socket", path: SOCKET },
      shutdownTimeoutMs: 4_000,
    })
  })

  it("refuses a web socket when PORTFOLIO_RUNTIME_ENV is not declared", () => {
    const env = {
      DEPLOYMENT_ENVIRONMENT: "development",
      WEB_SOCKET_PATH: SOCKET,
    }
    expectConfigError(
      env,
      /^Invalid configuration: PORTFOLIO_RUNTIME_ENV: is required when WEB_SOCKET_PATH is set$/
    )
    expect(load({ ...env, PORTFOLIO_RUNTIME_ENV: "development" }).listen).toEqual({
      kind: "socket",
      path: SOCKET,
    })
  })

  it("accepts the four runtime modes with the canonical digest origin", () => {
    for (const mode of ["preview", "isolated", "development"] as const) {
      const config = load(
        production({
          PORTFOLIO_RUNTIME_ENV: mode,
          TEST_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/portfolio",
          NODE_ENV: "test",
        })
      )
      expect(config.runtimeEnv).toBe(mode)
      expect(config.publicOrigin).toBe(ORIGIN)
    }
  })

  it("allows an explicit local origin only in development fixtures", () => {
    const local = {
      PORTFOLIO_RUNTIME_ENV: "development",
      DEPLOYMENT_ENVIRONMENT: "test",
      PUBLIC_ORIGIN: "http://127.0.0.1:4321",
      WEB_SOCKET_PATH: "/run/portfolio/web/b.sock",
    }
    const config = load(local)
    expect(config.publicOrigin).toBe("http://127.0.0.1:4321")
    expect(config.listen).toEqual({ kind: "socket", path: "/run/portfolio/web/b.sock" })

    expectConfigError({ ...local, PORTFOLIO_RUNTIME_ENV: "preview" }, /PUBLIC_ORIGIN/)
    expectConfigError({ ...local, PUBLIC_ORIGIN: "http://example.com" }, /PUBLIC_ORIGIN/)
  })

  it.each([
    ["PORTFOLIO_RUNTIME_ENV", undefined],
    ["WEB_SOCKET_PATH", undefined],
    ["WEB_SOCKET_PATH", "/run/portfolio/web/c.sock"],
    ["WEB_SOCKET_PATH", "/run/portfolio/api/a.sock"],
    ["PUBLIC_ORIGIN", undefined],
    ["PUBLIC_ORIGIN", "https://example.com"],
    ["PUBLIC_ORIGIN", "http://127.0.0.1:4321"],
    ["DEPLOYMENT_ENVIRONMENT", "staging"],
    ["DEPLOYMENT_ENVIRONMENT", "test"],
    ["NODE_ENV", "test"],
    ["TEST_DATABASE_URL", "postgres://user:pass@127.0.0.1:5432/portfolio"],
    ["SERVICE_VERSION", undefined],
    ["SERVICE_VERSION", "1.2.3+local"],
    ["SERVICE_COMMIT_SHA", undefined],
    ["SERVICE_COMMIT_SHA", "abc123"],
  ])("refuses production with %s=%s", (name, value) => {
    const env = production({ [name]: value })
    expectConfigError(
      env,
      new RegExp(name === "PORTFOLIO_RUNTIME_ENV" ? "PORTFOLIO_RUNTIME_ENV" : name)
    )
  })

  it("requires PORTFOLIO_RUNTIME_ENV when NODE_ENV or DEPLOYMENT_ENVIRONMENT says production", () => {
    expectConfigError(
      production({ PORTFOLIO_RUNTIME_ENV: undefined, NODE_ENV: "production" }),
      /PORTFOLIO_RUNTIME_ENV/
    )
    expectConfigError(
      production({ PORTFOLIO_RUNTIME_ENV: undefined, NODE_ENV: undefined }),
      /PORTFOLIO_RUNTIME_ENV/
    )
  })

  it("requires PORTFOLIO_RUNTIME_ENV when only NODE_ENV is production", () => {
    expectConfigError(
      production({
        PORTFOLIO_RUNTIME_ENV: undefined,
        DEPLOYMENT_ENVIRONMENT: "development",
        NODE_ENV: "production",
      }),
      /PORTFOLIO_RUNTIME_ENV: is required when NODE_ENV or DEPLOYMENT_ENVIRONMENT is production/
    )
  })

  it("validates the shutdown ceiling", () => {
    expect(load(production({ SHUTDOWN_TIMEOUT_MS: "3000" })).shutdownTimeoutMs).toBe(3_000)
    expect(load(production({ SHUTDOWN_TIMEOUT_MS: "3500" })).shutdownTimeoutMs).toBe(3_500)
    for (const value of ["2999", "4001", "3500.5", "0", "abc"]) {
      expectConfigError(production({ SHUTDOWN_TIMEOUT_MS: value }), /SHUTDOWN_TIMEOUT_MS/)
    }
  })

  it("rejects unknown PORTFOLIO_* variables without echoing values", () => {
    const run = () =>
      load(
        production({
          PORTFOLIO_TYPO: "secret-value",
          PATH: "/usr/bin",
          HOSTNAME: "3f1c2a",
          PORTFOLIO_DOCKER_CONTEXT: "rootless",
        })
      )
    expect(run).toThrow(/PORTFOLIO_TYPO/)
    expect(run).not.toThrow(/secret-value/)
  })

  it("accepts a realistic container environment with tool variables ignored", () => {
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
    const readManifestVersion = vi.fn(() => "5.6.7")
    const config = load(
      {
        PORTFOLIO_RUNTIME_ENV: "development",
        WEB_SOCKET_PATH: SOCKET,
      },
      readManifestVersion
    )
    expect(readManifestVersion).toHaveBeenCalledTimes(1)
    expect(config.serviceVersion).toBe("5.6.7")

    readManifestVersion.mockClear()
    load(production(), readManifestVersion)
    expect(readManifestVersion).not.toHaveBeenCalled()
  })

  it("falls back to the real product manifest without SERVICE_VERSION outside production", () => {
    for (const mode of ["development", "preview", "isolated"] as const) {
      const env: NodeJS.ProcessEnv = {
        PORTFOLIO_RUNTIME_ENV: mode,
        DEPLOYMENT_ENVIRONMENT: mode === "development" ? "development" : "production",
        PUBLIC_ORIGIN: mode === "development" ? "http://127.0.0.1:4321" : ORIGIN,
        WEB_SOCKET_PATH: SOCKET,
      }
      expect(loadWebConfig(env).serviceVersion, mode).toBe(PRODUCT_VERSION)
    }
    const missingInProduction: NodeJS.ProcessEnv = { ...production() }
    delete missingInProduction.SERVICE_VERSION
    expect(() => loadWebConfig(missingInProduction)).toThrow("SERVICE_VERSION")
  })
})
