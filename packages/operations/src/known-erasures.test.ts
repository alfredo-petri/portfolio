import { readFileSync, readdirSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const ROOT = fileURLToPath(new URL("../../../", import.meta.url))
// Everything that reads the erasure set at runtime does so through readKnownErasures (or, for the
// next sequence value, readErasureSequence) in known-erasures.ts. Only the definition of the table
// and the static check of the migrations mention the table without reading it.
const ALLOWED = new Set([
  "packages/operations/src/known-erasures.ts",
  "packages/db/src/migration-check.ts",
  "packages/db/src/schema/app.ts",
])
const ROOTS = [
  "packages/operations/src",
  "packages/db/src",
  "packages/contact/src",
  "apps/api/src",
  "apps/worker/src",
]

const files = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "testing" || entry.name === "node_modules") return []
      return files(path)
    }
    return /\.(ts|mts)$/.test(entry.name) && !/\.test\.(ts|mts)$/.test(entry.name)
      ? [relative(ROOT, path)]
      : []
  })

describe("single reader of the erasure set (Spec 004, 8.1)", () => {
  it("does not read app.erasure_registry directly outside the one function", () => {
    const found: string[] = []
    for (const file of ROOTS.flatMap((root) => files(join(ROOT, root)))) {
      if (ALLOWED.has(file)) continue
      const text = readFileSync(join(ROOT, file), "utf8")
      const lines = text.split("\n")
      lines.forEach((line, index) => {
        if (
          /\b(from|join)\s+app\.erasure_registry\b/i.test(line) &&
          !/\bdelete\s+from\s+app\.erasure_registry\b/i.test(line)
        ) {
          found.push(`${file}:${index + 1}: ${line.trim()}`)
        }
      })
    }
    expect(found).toEqual([])
  })

  it("lists the unique reader and the sequence reader", () => {
    const module = readFileSync(join(ROOT, "packages/operations/src/known-erasures.ts"), "utf8")
    expect(module).toContain("export const readKnownErasures = async")
    expect(module).toContain("export const readErasureSequence = async")
    // The export and the proof use it and do not query the table by themselves.
    for (const [file, symbol] of [
      ["packages/operations/src/erasure-export.ts", "readKnownErasures(client)"],
      ["packages/operations/src/staged-restoration.ts", "readKnownErasures(client)"],
      ["packages/operations/src/restoration.ts", "readKnownErasures(client)"],
    ] as const) {
      expect(readFileSync(join(ROOT, file), "utf8"), file).toContain(symbol)
    }
  })
})
