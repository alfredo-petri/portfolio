import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import * as ts from "typescript"
import { describe, expect, it } from "vitest"

import { exportedAttributeKeys } from "./redaction.ts"

const root = fileURLToPath(new URL("../../..", import.meta.url))
const LOG_METHODS = new Set(["child", "debug", "info", "warn", "error", "fatal"])
const CONTEXT_KEYS = new Set(["event", "trace_id", "span_id"])

const sourceFiles = (directory: string): string[] =>
  existsSync(directory)
    ? readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) return sourceFiles(path)
        return entry.name.endsWith(".ts") &&
          !entry.name.endsWith(".test.ts") &&
          !entry.name.endsWith(".int.test.ts")
          ? [path]
          : []
      })
    : []

const workspaceSources = [
  ...["apps", "packages"].flatMap((group) => {
    const parent = join(root, group)
    if (!existsSync(parent)) return []
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => sourceFiles(join(parent, entry.name, "src")))
  }),
]

const loggedKeys = (source: string, path: string): string[] => {
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.ES2024, true)
  const keys: string[] = []
  const collect = (node: ts.Expression): void => {
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) {
          collect(property.expression)
        } else if (
          ts.isPropertyAssignment(property) ||
          ts.isShorthandPropertyAssignment(property) ||
          ts.isMethodDeclaration(property)
        ) {
          if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) {
            const key = property.name.text
            if (!CONTEXT_KEYS.has(key)) keys.push(key)
          }
        }
      }
    } else if (ts.isConditionalExpression(node)) {
      collect(node.whenTrue)
      collect(node.whenFalse)
    } else if (ts.isParenthesizedExpression(node)) {
      collect(node.expression)
    }
  }
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      LOG_METHODS.has(node.expression.name.text)
    ) {
      const [payload] = node.arguments
      if (payload) collect(payload)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return keys
}

describe("fields of the code log entries (D-044)", () => {
  it("lists every field used by a logger call in the workspace", () => {
    expect(workspaceSources.length).toBeGreaterThan(5)
    const used = new Map<string, string[]>()
    for (const path of workspaceSources) {
      for (const key of loggedKeys(readFileSync(path, "utf8"), path)) {
        used.set(key, [...(used.get(key) ?? []), relative(root, path)])
      }
    }
    const missing = [...used].filter(([key]) => !exportedAttributeKeys.has(key))
    expect(missing).toEqual([])
    expect(used.has("requeued")).toBe(true)
    expect(used.has("exhausted")).toBe(true)
    expect(used.has("error_code")).toBe(true)
    expect(used.has("queue")).toBe(true)
  })
})
