import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import pg from "pg"

const GUIDE = fileURLToPath(new URL("../../../../aicontext/infraestrutura.md", import.meta.url))

// The query that the guide gives under a heading, with what the operator fills in.
export const guideSql = (heading: string, values: Record<string, string> = {}): string => {
  const guide = readFileSync(GUIDE, "utf8")
  const start = guide.indexOf(`\n#### ${heading}\n`)
  if (start < 0) throw new Error(`the guide has no section "${heading}"`)
  const section = guide.slice(start, guide.indexOf("\n#", start + 5))
  const blocks = [...section.matchAll(/```sql\n([\s\S]*?)```/g)]
  if (blocks.length !== 1) throw new Error(`"${heading}" must have one query`)
  let sql = blocks[0]![1]!
  for (const [name, value] of Object.entries(values)) {
    if (!sql.includes(`<${name}>`)) throw new Error(`the query does not ask for <${name}>`)
    sql = sql.replaceAll(`<${name}>`, value)
  }
  const missing = /<[^>\n]+>/.exec(sql)
  if (missing) throw new Error(`nothing fills ${missing[0]}`)
  return sql
}

// The rows of each select of the block, read with the login that the guide names.
export const runGuideSql = async (
  connectionString: string,
  heading: string,
  values?: Record<string, string>
): Promise<Record<string, unknown>[][]> => {
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    const results = (await client.query(guideSql(heading, values))) as unknown as pg.QueryResult[]
    return results.filter(({ command }) => command === "SELECT").map(({ rows }) => rows)
  } finally {
    await client.end()
  }
}
