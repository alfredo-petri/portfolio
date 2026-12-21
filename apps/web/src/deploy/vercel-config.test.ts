import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

import { Ajv } from "ajv"
import { getTransformedRoutes } from "@vercel/routing-utils"
import { describe, expect, it } from "vitest"

import vercelSchema from "./vercel.schema.json"
import { buildVercelConfig, serializeVercelConfig } from "./vercel-config"

// Snapshot of https://openapi.vercel.sh/vercel.json taken on 2026-12-21. It declares draft-04 but
// uses draft-07 keywords (numeric exclusiveMinimum), so it is compiled as draft-07.
const schema = Object.fromEntries(Object.entries(vercelSchema).filter(([key]) => key !== "$schema"))
const validate = new Ajv({ strict: false, allErrors: true }).compile(schema)

describe("generated vercel.json", () => {
  it("is valid against the official schema without extra properties", () => {
    const valid = validate(buildVercelConfig())
    expect(validate.errors ?? []).toEqual([])
    expect(valid).toBe(true)
  })

  it("rejects fields outside the schema, such as caseSensitive on redirects", () => {
    const config = buildVercelConfig()
    const [first, ...rest] = config.redirects
    expect(validate({ ...config, redirects: [{ ...first, caseSensitive: true }, ...rest] })).toBe(
      false
    )
  })

  it("compiles with the Vercel routing utilities", () => {
    expect(getTransformedRoutes(buildVercelConfig()).error).toBeNull()
  })

  it("does not enable trailingSlash, which would run before the redirects", () => {
    expect(buildVercelConfig()).not.toHaveProperty("trailingSlash")
  })
})

describe("versioned vercel.json", () => {
  it("is the generated configuration (run `pnpm vercel:config` after changing the rules)", () => {
    const path = resolve(import.meta.dirname, "../../../../vercel.json")
    expect(existsSync(path), "vercel.json at the repository root").toBe(true)
    expect(readFileSync(path, "utf8")).toBe(serializeVercelConfig(buildVercelConfig()))
  })
})
