import { parseArgs } from "node:util"

import { drizzle } from "drizzle-orm/node-postgres"
import pg from "pg"

import { bootstrapOwner } from "../bootstrap.ts"

const { values } = parseArgs({
  options: {
    email: { type: "string" },
    name: { type: "string" },
    "organization-name": { type: "string" },
  },
})

const connectionString = process.env.DATABASE_URL
if (!connectionString || !values.email || !values.name || !values["organization-name"]) {
  process.stderr.write(
    "Usage: DATABASE_URL=... [PORTFOLIO_ORGANIZATION_ID=...] bootstrap-owner --email <email> --name <name> --organization-name <name>\n"
  )
  process.exit(1)
}

const pool = new pg.Pool({ connectionString })
try {
  const result = await bootstrapOwner(drizzle({ client: pool }), {
    organizationId: process.env.PORTFOLIO_ORGANIZATION_ID ?? null,
    organizationName: values["organization-name"],
    email: values.email,
    name: values.name,
  })
  process.stdout.write(
    `organization ${result.organizationId}: owner grant ${result.created ? "created" : "already active"}\n`
  )
} finally {
  await pool.end()
}
