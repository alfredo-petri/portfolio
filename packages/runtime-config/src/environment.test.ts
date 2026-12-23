import { describe, expect, it } from "vitest"
import { z } from "zod"

import { parseEnvironment, telemetryEnvironment } from "./environment.ts"

const shape = { HOST: z.string(), SERVICE_VERSION: z.string().min(3).optional() }
const parse = (env: NodeJS.ProcessEnv) => parseEnvironment(env, shape, z.strictObject(shape))

describe("parseEnvironment", () => {
  it("keeps only the variables declared by the service", () => {
    expect(
      parse({
        HOST: "127.0.0.1",
        PATH: "/usr/bin",
        HOSTNAME: "3f1c2a",
        PORTFOLIO_DOCKER_CONTEXT: "rootless",
        PORTFOLIO_BACKUP_POSTGRES_IMAGE: "postgres:18",
        PORTFOLIO_TEST_PG_CONTAINER: "example",
        WEB_SOCKET_PATH: "/run/portfolio/web/a.sock",
        PORTFOLIO_RUNTIME_ENV: "development",
      })
    ).toEqual({ HOST: "127.0.0.1" })
  })

  it("reports every problem by name and never echoes values", () => {
    const run = () => parse({ PORTFOLIO_TYPO: "first-value", SERVICE_VERSION: "zz" })
    expect(run).toThrow(/PORTFOLIO_TYPO.*HOST.*SERVICE_VERSION/)
    expect(run).not.toThrow(/first-value|zz/)
  })
})

describe("telemetryEnvironment", () => {
  it.each([
    ["preview", "production", "preview"],
    ["isolated", "production", "isolated"],
    ["production", "production", "production"],
    ["development", "production", "production"],
    ["development", "staging", "staging"],
    ["development", "test", "test"],
  ] as const)("labels %s with %s as %s", (runtimeEnv, deploymentEnvironment, expected) => {
    expect(telemetryEnvironment({ runtimeEnv, deploymentEnvironment })).toBe(expected)
  })
})
