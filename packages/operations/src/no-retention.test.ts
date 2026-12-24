import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

const SRC = new URL(".", import.meta.url)

const productionSources = (): string[] =>
  readdirSync(SRC)
    .filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".int.test.ts")
    )
    .map((name) => readFileSync(new URL(name, SRC), "utf8"))

describe("GFS retention stays exclusively in R2 bucket locks and lifecycle (T14)", () => {
  it("implements no delete, lifecycle or lock configuration in Portfolio code", () => {
    const sources = productionSources()
    expect(sources.length).toBeGreaterThan(10)
    for (const source of sources) {
      expect(source).not.toMatch(
        /DeleteObject|deleteObject|PutBucketLifecycle|putBucketLifecycle|PutObjectLock|putObjectLock|lifecycleConfiguration/
      )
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
