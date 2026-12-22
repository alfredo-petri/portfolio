import { parseArgs } from "node:util"

import { drizzle } from "drizzle-orm/node-postgres"
import pg from "pg"

import { canonicalUuid, isUuid } from "@portfolio/shared-kernel"

import { bootstrapOwner } from "../bootstrap.ts"
import { closePool, listenPoolErrors } from "../pool.ts"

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
    "Usage: DATABASE_URL=... PORTFOLIO_ORGANIZATION_ID=<uuid> bootstrap-owner --email <email> --name <name> --organization-name <name>\n"
  )
  process.exit(1)
}
const rawOrganizationId = process.env.PORTFOLIO_ORGANIZATION_ID
const organizationId = canonicalUuid(rawOrganizationId)
if (!rawOrganizationId || !isUuid(rawOrganizationId) || !organizationId) {
  process.stderr.write("PORTFOLIO_ORGANIZATION_ID is required and must be a UUID.\n")
  process.exit(1)
}

const describeError = (error: unknown): string => {
  if (!(error instanceof Error)) return "unknown error"
  const code = (error as { code?: unknown }).code
  const suffix = typeof code === "string" && code.length > 0 ? ` (${code})` : ""
  const message = error.message.replace(/postgres(?:ql)?:\/\/\S+/g, "[redacted-url]")
  return `${error.name}: ${message}${suffix}`
}

const pool = new pg.Pool({ connectionString })
listenPoolErrors(pool, (error) => {
  process.stderr.write(`bootstrap-owner database pool error: ${describeError(error)}\n`)
})
try {
  const result = await bootstrapOwner(drizzle({ client: pool }), {
    organizationId,
    organizationName: values["organization-name"],
    email: values.email,
    name: values.name,
  })
  process.stdout.write(
    `organization ${result.organizationId}: owner grant ${result.created ? "created" : "already active"}\n`
  )
} catch (error) {
  process.stderr.write(`bootstrap-owner failed: ${describeError(error)}\n`)
  process.exitCode = 1
} finally {
  try {
    await closePool(pool)
  } catch (error) {
    process.stderr.write(`bootstrap-owner failed to close database pool: ${describeError(error)}\n`)
    process.exitCode = 1
  }
}
