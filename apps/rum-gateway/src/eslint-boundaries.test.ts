import { spawnSync } from "node:child_process"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { ESLint } from "eslint"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../../..", import.meta.url))

const lint = async (code: string) => {
  const cwd = join(root, "apps/rum-gateway")
  const filePath = join(root, "apps/rum-gateway/src/__fixture__.ts")
  const eslint = new ESLint({ cwd })
  expect(await eslint.isPathIgnored(filePath)).toBe(false)
  const [result] = await eslint.lintText(code, { filePath })
  return (result?.messages ?? []).map((message) => ({
    ruleId: message.ruleId,
    message: message.message,
  }))
}

const cliFails = (code: string) => {
  const path = join(root, "apps/rum-gateway/src/__eslint_fixture__.ts")
  writeFileSync(path, code)
  try {
    const result = spawnSync("pnpm", ["lint"], {
      cwd: join(root, "apps/rum-gateway"),
      encoding: "utf8",
    })
    expect(result.status).not.toBe(0)
    expect(`${result.stdout}\n${result.stderr}`).toContain("portfolio/no-gateway-forbidden-imports")
  } finally {
    rmSync(path, { force: true })
  }
}

describe("RUM gateway ESLint import boundary", () => {
  it.each([
    ["database workspace package", 'import { createDatabase } from "@portfolio/db"'],
    ["database subpath", 'import "pg"'],
    ["API workspace package", 'import "@portfolio/api"'],
    ["contact package", 'export { submitContactMessage } from "@portfolio/contact"'],
    ["access package", 'import "@portfolio/access"'],
    ["shared kernel", 'const x = require("@portfolio/shared-kernel")'],
    ["fastify", 'import Fastify from "fastify"'],
    ["drizzle", 'export const load = () => import("drizzle-orm/pg-core")'],
    ["pg-boss", 'import "pg-boss"'],
    ["better-auth", 'import "better-auth/node"'],
    ["pino", 'import pino from "pino"'],
    ["OpenTelemetry direct", 'import "@opentelemetry/api"'],
  ])("rejects a %s import", async (_name, code) => {
    const messages = await lint(code)
    expect(
      messages.some((message) => message.ruleId === "portfolio/no-gateway-forbidden-imports")
    ).toBe(true)
  })

  it("accepts the runtime, telemetry and socket workspace packages", async () => {
    const messages = await lint(
      [
        'import { createTelemetry } from "@portfolio/telemetry"',
        'import { loadGatewayConfig } from "@portfolio/runtime-config"',
        'import { listenUnixSocket } from "@portfolio/unix-socket"',
        'import { z } from "zod"',
        "export const value = z.string()",
      ].join("\n")
    )
    expect(messages).toEqual([])
  })

  it("fails the real gateway lint command for a forbidden fixture", () => {
    cliFails('import { createDatabase } from "@portfolio/db"')
  }, 30_000)
})
