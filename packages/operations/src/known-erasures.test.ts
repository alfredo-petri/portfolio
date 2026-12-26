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

// The name of the table as SQL accepts it, with or without schema and quotes, after what may stand
// between it and the keyword: spaces, line breaks, parentheses and comments.
const GAP = String.raw`(?:[\s(]|/\*[\s\S]*?\*/|--[^\n]*\n)*`
const TABLE = String.raw`${GAP}(?:only\b${GAP})?(?:"?\w+"?\s*\.\s*)?"?erasure_registry"?(?!\w)`
const WRITE = String.raw`\b(?:insert\s+into|update|delete\s+from|merge\s+into|truncate)\b${TABLE}`
const SQL_READ = new RegExp(
  String.raw`(?:(?<!\bdelete\s+)\bfrom\b|(?<!\.)\b(?:join|using|copy|table)\b|,)${TABLE}|${WRITE}[^;\`]*\breturning\b`,
  "i"
)
const SQL_WRITE = new RegExp(WRITE, "i")
const BUILDER_READ =
  /(?:\b(?:from|using|\w*[jJ]oin)\(|\$count\(|\$\{)\s*(?:\w+\.)?erasureRegistry\b|\bquery\.erasureRegistry\b/
const BUILDER_WRITE = /\.(?:insert|update|delete)\(\s*(?:\w+\.)?erasureRegistry\b/

// Inside a string of the code, a quote and a line break are escaped.
const unescaped = (text: string): string => text.replaceAll('\\"', '"').replaceAll(/\\[nrt]/g, " ")
const readsRegistry = (text: string): boolean =>
  SQL_READ.test(unescaped(text).replaceAll(/\block\s+table\b/gi, "lock")) || BUILDER_READ.test(text)
const writesRegistry = (text: string): boolean =>
  SQL_WRITE.test(unescaped(text)) || BUILDER_WRITE.test(text)
// A privilege names tables in a list, like a query does, and neither reads nor writes them.
const statementsOf = (file: string): string =>
  file.endsWith(".sql") ? read(file).replaceAll(/^(?:grant|revoke)\b[^;]*;/gim, "") : read(file)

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

  it("reads and writes app.erasure_registry only in the files that may", () => {
    // The check of the migrations compares the text of the statements that they contain.
    const inspected = files.filter((file) => file !== "packages/db/src/migration-check.ts")
    const matching = (uses: (text: string) => boolean): string[] =>
      inspected.filter((file) => uses(statementsOf(file))).sort()
    expect(matching(readsRegistry)).toEqual(["packages/db/scripts/backup-restore.sh", READER])
    expect(matching(writesRegistry)).toEqual(["packages/operations/src/restoration.ts"])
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
    "select 1 from erasure_registry",
    'select 1 from "erasure_registry" r',
    'select 1 from "erasure_registry"',
    "select 1 from app . erasure_registry",
    "select 1 from only erasure_registry",
    "select 1 from (erasure_registry r join app.operation o on true)",
    "select 1 from /* all */ erasure_registry",
    "select 1 from -- all\n erasure_registry",
    "select 1 from unnest($1::uuid[]) as one, erasure_registry",
    "select 1 from app.operation o join erasure_registry r on true",
    'select 1 from app.operation o join "erasure_registry" r on true',
    "update app.operation set status = $1 from erasure_registry r",
    'update app.operation set status = $1 from "erasure_registry" r',
    "delete from app.operation using erasure_registry r",
    'delete from app.operation using "erasure_registry" r',
    "sql`select 1 from ${erasureRegistry}`",
    "sql`select 1 from app.operation join ${schema.erasureRegistry} on true`",
    "tx.$count(erasureRegistry)",
    "tx.delete(operation).using(erasureRegistry)",
    "copy erasure_registry to stdout",
    String.raw`"select 1 from \"app\".\"erasure_registry\""`,
    String.raw`"select 1\nfrom\nerasure_registry"`,
    'select 1 from"erasure_registry"',
    "SELECT 1 FROM ERASURE_REGISTRY",
    "with gone as (delete from erasure_registry returning *) select * from gone",
    'update "erasure_registry" set state = $1 returning message_id',
  ])("sees a read written as %j", (query) => {
    expect(readsRegistry(query)).toBe(true)
  })

  it.each([
    "delete from app.erasure_registry",
    "delete from erasure_registry",
    'delete from only "erasure_registry"',
    "insert into app.erasure_registry (state) values ($1)",
    'insert into "app"."erasure_registry" (state) values ($1)',
    "update app.erasure_registry set state = 'done'",
    "update erasure_registry set state = 'done'",
    'update "erasure_registry" set state = $1',
    "merge into erasure_registry r using app.operation o on true when matched then delete",
    "truncate erasure_registry",
    "DELETE FROM ERASURE_REGISTRY",
    "tx.insert(erasureRegistry)",
    "tx.delete(erasureRegistry)",
    "tx.update(schema.erasureRegistry)",
  ])("sees a write, and not a read, in %j", (query) => {
    expect(writesRegistry(query)).toBe(true)
    expect(readsRegistry(query)).toBe(false)
  })

  it.each([
    "lock table app.erasure_registry in exclusive mode",
    "lock table erasure_registry in exclusive mode",
    "select 1 from app.erasure_registry_sequence",
    'select 1 from "erasure_registry_sequence"',
    "select app.erasure_registry_state($1, $2)",
    "select 1 from app.operation for update",
  ])("takes %j for neither", (query) => {
    expect(readsRegistry(query)).toBe(false)
    expect(writesRegistry(query)).toBe(false)
  })
})
