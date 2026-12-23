import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

import { ESLint } from "eslint"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../../..", import.meta.url))

const lint = async (packageDir: string, file: string, code: string) => {
  const cwd = join(root, packageDir)
  const filePath = join(root, file)
  const eslint = new ESLint({ cwd })
  expect(await eslint.isPathIgnored(filePath)).toBe(false)
  const [result] = await eslint.lintText(code, { filePath })
  return (result?.messages ?? []).map((message) => ({
    ruleId: message.ruleId,
    message: message.message,
  }))
}

const cliFails = (packageDir: string, file: string, code: string) => {
  const path = join(root, file)
  writeFileSync(path, code)
  try {
    const result = spawnSync("pnpm", ["lint"], { cwd: join(root, packageDir), encoding: "utf8" })
    expect(result.status).not.toBe(0)
    expect(`${result.stdout}\n${result.stderr}`).toContain("portfolio/")
  } finally {
    rmSync(path, { force: true })
  }
}

describe("ESLint AST boundaries (CA23)", () => {
  it.each([
    ["static", 'import Fastify from "fastify"'],
    ["side-effect", 'import "fastify"'],
    ["dynamic", 'export const load = () => import("fastify/routes")'],
    ["reexport", 'export * from "drizzle-orm/pg-core"'],
    ["named reexport", 'export { pg } from "pg"'],
    ["require", 'const auth = require("better-auth/node")'],
    ["subpath", 'import "pg-boss/api"'],
    ["workspace adapter", 'import { createDatabase } from "@portfolio/db/testing"'],
    ["telemetry", 'import "pino"'],
  ])("rejects a %s forbidden import in the domain", async (_name, code) => {
    const messages = await lint("packages/contact", "packages/contact/src/__fixture__.ts", code)
    expect(
      messages.some((message) => message.ruleId === "portfolio/no-domain-forbidden-imports")
    ).toBe(true)
  })

  it("accepts legitimate domain imports", async () => {
    const messages = await lint(
      "packages/contact",
      "packages/contact/src/__fixture__.ts",
      'import { isUuid } from "@portfolio/shared-kernel"\nimport { createAccessPolicy } from "@portfolio/access"\nexport const load = () => import("@portfolio/shared-kernel")'
    )
    expect(messages).toEqual([])
  })

  it("fails the real contact lint command for a forbidden fixture", () => {
    cliFails("packages/contact", "packages/contact/src/__eslint_fixture__.ts", 'import "fastify"')
  })

  it("fails the real access lint command for a forbidden fixture", () => {
    cliFails("packages/access", "packages/access/src/__eslint_fixture__.ts", 'import "drizzle-orm"')
  })

  it("fails the real runtime-config lint command for a forbidden fixture", () => {
    cliFails(
      "packages/runtime-config",
      "packages/runtime-config/src/__eslint_fixture__.ts",
      'import "pg"'
    )
  })

  it("fails the real unix-socket lint command for a forbidden fixture", () => {
    cliFails(
      "packages/unix-socket",
      "packages/unix-socket/src/__eslint_fixture__.ts",
      'import "fastify"'
    )
  })
})

describe("ESLint AST usage boundaries (CA24)", () => {
  it.each([
    ["query builder import", 'import { sql } from "drizzle-orm"'],
    ["driver import", 'import pg from "pg"'],
    ["SQL literal", 'export const q = "select * from app.contact_message"'],
    ["quoted SQL", 'export const q = \'select * from "app"."contact_message"\''],
    ["SQL template", "export const q = `delete from auth.user where id = $1`"],
  ])("rejects %s in an API route", async (_name, code) => {
    const messages = await lint("apps/api", "apps/api/src/contact/routes.ts", code)
    expect(messages.some((message) => message.ruleId?.startsWith("portfolio/"))).toBe(true)
  })

  it("accepts composition and shared use cases in routes", async () => {
    const messages = await lint(
      "apps/api",
      "apps/api/src/contact/routes.ts",
      'import { submitContactMessage } from "@portfolio/contact"\nimport { createContactUnitOfWork } from "@portfolio/db"\nimport { fromDrizzle } from "pg-boss"\nexport const path = "/v1/admin/contact-messages"'
    )
    expect(messages).toEqual([])
  })

  it("rejects direct table access and driver imports in worker handlers and passes composition", async () => {
    const bad = await lint(
      "apps/worker",
      "apps/worker/src/handlers/erase-contact-message.ts",
      'import { sql } from "drizzle-orm"\nexport const q = "update app.operation set status = $1"'
    )
    expect(bad.some((message) => message.ruleId === "portfolio/no-usage-forbidden-imports")).toBe(
      true
    )
    expect(bad.some((message) => message.ruleId === "portfolio/no-direct-table-access")).toBe(true)

    const good = await lint(
      "apps/worker",
      "apps/worker/src/handlers/erase-contact-message.ts",
      'import { eraseContactMessage } from "@portfolio/contact"\nimport { fromDrizzle } from "pg-boss"\nexport const path = "/v1/admin/operations"'
    )
    expect(good).toEqual([])
  })

  it("fails the real worker lint command for a direct table access fixture", () => {
    cliFails(
      "apps/worker",
      "apps/worker/src/handlers/__eslint_fixture__.ts",
      'export const q = "delete from app.contact_message"'
    )
  })
})
