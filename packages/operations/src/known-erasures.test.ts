import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const ROOT = fileURLToPath(new URL("../../../", import.meta.url))
const READER = "packages/operations/src/known-erasures.ts"

// Every file that touches what the system knows about erasures. A new one fails the test until it
// is here and in the table of the guide, with what it reads.
const TOUCHES: Record<string, string> = {
  [READER]: "reads every witness of a database",
  "packages/operations/src/restoration.ts": "writes the union and the erased messages",
  "packages/operations/src/staged-restoration.ts": "proves the restored database",
  "packages/db/src/adapters/stalled-erasures.ts": "open requests of the worker",
  "packages/db/src/adapters/unit-of-work.ts": "one message or one request at a time",
  "packages/db/src/migration-check.ts": "text of the migrations",
  "packages/db/src/schema/app.ts": "definition of the tables",
  "packages/db/sql/backup-access.sql": "privileges",
  "packages/db/sql/grants.sql": "privileges",
  "packages/db/sql/roles.sql": "privileges",
  "packages/db/scripts/backup-restore.sh": "rehearsal over synthetic data",
  "packages/access/src/policy.ts": "who may ask",
  "packages/contact/src/erase-contact-message.ts": "carries out one request",
  "packages/contact/src/ports.ts": "ports of the use cases",
  "packages/contact/src/request-contact-message-erasure.ts": "registers one request",
}
const TOUCH =
  /erasure_registry|\berasureRegistry\b|contact\.message-eras|contact-message\.erase|erased_at|\berasedAt\b/

const sources = (directory: string): string[] =>
  readdirSync(join(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`
    if (entry.isDirectory()) {
      const skipped = ["node_modules", "dist", "migrations", "test", "testing", "e2e", "coverage"]
      return skipped.includes(entry.name) || entry.name.startsWith(".") ? [] : sources(path)
    }
    const isSource = /\.(?:[cm]?[jt]sx?|sql|sh|py|astro)$/.test(entry.name)
    return isSource && !/\.test\.\w+$/.test(entry.name) ? [path] : []
  })
const files = ["packages", "apps", "infra", "scripts", "docker"].flatMap(sources)
const read = (file: string): string => readFileSync(join(ROOT, file), "utf8")

// `from`, `join`, `using` or a list of tables, over any line break and quotes, and the query builder.
// The writes of the merge are not reads.
const readsRegistry = (text: string): boolean =>
  /(?<!\bdelete\s+)\b(?:from|join|using|copy|table)\s+(?:only\s+)?(?:[\w."]+(?:\s+(?:as\s+)?\w+)?\s*,\s*)*"?app"?\."?erasure_registry"?(?![\w"])/i.test(
    text.replaceAll(/\block\s+table\b/gi, "lock")
  ) || /\b(?:from|\w*[jJ]oin)\(\s*(?:\w+\.)?erasureRegistry\b|\bquery\.erasureRegistry\b/.test(text)

describe("single reader of the erasures (Spec 004, 8.1)", () => {
  it("knows every file that touches an erasure, and the guide lists the readers", () => {
    expect(files.filter((file) => TOUCH.test(read(file))).sort()).toEqual(
      Object.keys(TOUCHES).sort()
    )
    const guide = read("aicontext/infraestrutura.md")
    const start = guide.indexOf("#### Quem lê ou reduz as eliminações")
    expect(start).toBeGreaterThan(0)
    const section = guide.slice(start, guide.indexOf("\n#", start + 5))
    for (const file of Object.keys(TOUCHES).filter((name) =>
      /operations|adapters|scripts/.test(name)
    ))
      expect(section, file).toContain(file.split("/").at(-1))
  })

  it("reads app.erasure_registry in one function, whatever the form of the query", () => {
    const allowed = [READER, "packages/db/scripts/backup-restore.sh"]
    const text = Object.fromEntries(files.map((file) => [file, read(file)]))
    // The check of the migrations compares the text of the function that they create.
    const inspected = files.filter((file) => file !== "packages/db/src/migration-check.ts")
    expect(inspected.filter((file) => readsRegistry(text[file]!)).sort()).toEqual(allowed.sort())
  })

  it.each([
    "select 1 from app.erasure_registry",
    'select 1\n  from\n    "app"."erasure_registry" r',
    "select 1 from app.operation o, app.erasure_registry r",
    "select 1 from app.operation o left join app.erasure_registry r on true",
    "delete from app.operation using app.erasure_registry",
    "table app.erasure_registry",
    "tx.select().from(erasureRegistry)",
    "tx.select().from(schema.erasureRegistry)",
    "tx.select().from(operation).leftJoin(erasureRegistry, on)",
    "db.query.erasureRegistry.findMany()",
  ])("sees a read written as %j", (query) => {
    expect(readsRegistry(query)).toBe(true)
  })

  it.each([
    "delete from app.erasure_registry",
    "insert into app.erasure_registry (state) values ($1)",
    "update app.erasure_registry set state = 'done'",
    "lock table app.erasure_registry in exclusive mode",
    "select 1 from app.erasure_registry_sequence",
  ])("does not take %j for a read", (query) => {
    expect(readsRegistry(query)).toBe(false)
  })
})
