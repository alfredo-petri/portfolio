import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../../..", import.meta.url))

const sourceFiles = (directory: string): string[] => {
  const result: string[] = []
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) result.push(...sourceFiles(path))
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) result.push(path)
  }
  return result
}

const importsOf = (file: string): string[] =>
  [...readFileSync(file, "utf8").matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1] ?? "")

describe("architecture boundaries (CA23, CA24)", () => {
  it("keeps domain packages free of frameworks, ORMs, queues, auth and telemetry", () => {
    const forbidden =
      /^(fastify|@fastify|drizzle-orm|pg|pg-boss|better-auth|@portfolio\/db|@portfolio\/telemetry|pino|@opentelemetry)/

    const violations = ["packages/contact/src", "packages/access/src"]
      .flatMap((folder) => sourceFiles(join(root, folder)))
      .flatMap((file) =>
        importsOf(file)
          .filter((specifier) => forbidden.test(specifier))
          .map((specifier) => `${relative(root, file)} -> ${specifier}`)
      )

    expect(violations).toEqual([])
  })

  it("routes and worker handlers call the shared contact use cases and do not touch tables", () => {
    const apiFiles = ["apps/api/src/contact/routes.ts", "apps/api/src/contact/admin-routes.ts"]
    const workerFiles = [
      "apps/worker/src/handlers/notify-contact-message.ts",
      "apps/worker/src/handlers/erase-contact-message.ts",
      "apps/worker/src/handlers/purge-operations.ts",
    ]
    for (const file of [...apiFiles, ...workerFiles]) {
      const text = readFileSync(join(root, file), "utf8")
      expect(text).not.toMatch(/\b(?:from|into|update|delete from)\s+(?:app|auth|pgboss)\./i)
      expect(text).not.toMatch(
        /createContactUnitOfWork|createContactErasureUnitOfWork|createDatabase/
      )
    }
    const apiImports = apiFiles.flatMap((file) => importsOf(join(root, file)))
    expect(apiImports.filter((specifier) => specifier === "@portfolio/contact")).toHaveLength(2)
    const workerImports = workerFiles.flatMap((file) => importsOf(join(root, file)))
    expect(workerImports.filter((specifier) => specifier === "@portfolio/contact")).toHaveLength(3)
  })
})
