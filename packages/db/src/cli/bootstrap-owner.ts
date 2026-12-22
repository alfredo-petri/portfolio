import { parseArgs } from "node:util"

import pg from "pg"

import { canonicalUuid, isUuid } from "@portfolio/shared-kernel"

import { bootstrapOwner } from "../bootstrap.ts"
import { createDatabase } from "../database.ts"
import { closePool, listenPoolErrors } from "../pool.ts"
import { describeCliError } from "../safe-error.ts"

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

const pool = new pg.Pool({ connectionString })
listenPoolErrors(pool, (error) => {
  process.stderr.write(`bootstrap-owner database pool error: ${describeCliError(error)}\n`)
})
try {
  const result = await bootstrapOwner(createDatabase({ client: pool }), {
    organizationId,
    organizationName: values["organization-name"],
    email: values.email,
    name: values.name,
  })
  process.stdout.write(
    `organization ${result.organizationId}: owner grant ${result.created ? "created" : "already active"}\n`
  )
} catch (error) {
  process.stderr.write(`bootstrap-owner failed: ${describeCliError(error)}\n`)
  process.exitCode = 1
} finally {
  try {
    const drained = await closePool(pool)
    if (!drained) {
      process.stderr.write("bootstrap-owner failed: database pool did not close in time\n")
      process.exitCode = 1
    }
  } catch (error) {
    process.stderr.write(`bootstrap-owner failed: ${describeCliError(error)}\n`)
    process.exitCode = 1
  }
}
