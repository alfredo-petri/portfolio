import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const SRC = fileURLToPath(new URL(".", import.meta.url))

const walkProductionSources = (directory: string): string[] => {
  const files: string[] = []
  for (const entry of readdirSync(directory)) {
    if (entry === "testing") continue
    const path = join(directory, entry)
    const stat = statSync(path)
    if (stat.isDirectory()) {
      files.push(...walkProductionSources(path))
    } else if (
      entry.endsWith(".ts") &&
      !entry.endsWith(".test.ts") &&
      !entry.endsWith(".int.test.ts")
    ) {
      files.push(path)
    }
  }
  return files.sort()
}

const productionSources = (): Array<{ path: string; source: string }> =>
  walkProductionSources(SRC).map((path) => ({
    path: relative(SRC, path),
    source: readFileSync(path, "utf8"),
  }))

const FORBIDDEN_RETENTION_MECHANISMS =
  /DeleteObject|deleteObject|method\s*:\s*["'`]DELETE["'`]|["'`]DELETE["'`]|["'`]POST["'`][\s\S]{0,200}\bdelete\b|x-amz-object-lock-mode|\?delete\b|[?&]object-lock\b|["'`]object-lock["'`]|PutBucketLifecycle|putBucketLifecycle|PutObjectLock|putObjectLock|lifecycleConfiguration/i

describe("GFS retention stays exclusively in R2 bucket locks and lifecycle (T14)", () => {
  it("implements no delete, lifecycle or lock configuration in Portfolio code or CLIs", () => {
    const sources = productionSources()
    expect(sources.length).toBeGreaterThan(15)
    expect(sources.some(({ path }) => path.startsWith("cli/"))).toBe(true)
    for (const { path, source } of sources) {
      expect(source, path).not.toMatch(FORBIDDEN_RETENTION_MECHANISMS)
    }
    const compose = readFileSync(
      new URL("../../../infra/compose/compose.production.yml", import.meta.url),
      "utf8"
    )
      .split("\n")
      .map((line) => line.replace(/\s+#.*$/, ""))
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n")
    expect(compose).not.toMatch(/lifecycle|bucket.?lock|object.?lock/i)
  })
})

describe("no-retention guard catches lock, lifecycle and delete request mutations", () => {
  const mutations: readonly [string, string][] = [
    ["x-amz-object-lock-mode header", 'headers["x-amz-object-lock-mode"] = "GOVERNANCE"'],
    ["POST ?delete query", 'send({ method: "POST", query: { delete: "" } })'],
    ["?object-lock query", 'send({ method: "PUT", path: `/${bucket}/${key}?object-lock` })'],
  ]
  for (const [label, mutation] of mutations) {
    it(`rejects ${label}`, () => {
      expect(mutation).toMatch(FORBIDDEN_RETENTION_MECHANISMS)
      for (const { path, source } of productionSources()) {
        expect(`${source}\n${mutation}`, path).toMatch(FORBIDDEN_RETENTION_MECHANISMS)
      }
    })
  }
})
