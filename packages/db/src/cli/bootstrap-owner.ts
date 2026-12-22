import { parseArgs } from "node:util"

import pg from "pg"

import { canonicalUuid, isUuid } from "@portfolio/shared-kernel"

import { bootstrapOwner } from "../bootstrap.ts"
import { createDatabase } from "../database.ts"
import { closePool, listenPoolErrors } from "../pool.ts"
import { describeCliError } from "../safe-error.ts"
import { exitAfterWriting, writeToStream } from "./exit.ts"

const USAGE =
  "Usage: DATABASE_URL=... PORTFOLIO_ORGANIZATION_ID=<uuid> bootstrap-owner --email <email> --name <name> --organization-name <name>\n"
const INVALID_ARGUMENTS =
  "bootstrap-owner: invalid arguments. Use --email, --name and --organization-name.\n"

const main = async (): Promise<void> => {
  let values: {
    email?: string | null
    name?: string | null
    "organization-name"?: string | null
  } = {}
  try {
    values = parseArgs({
      options: {
        email: { type: "string" },
        name: { type: "string" },
        "organization-name": { type: "string" },
      },
    }).values
  } catch {
    await exitAfterWriting(process.stderr, INVALID_ARGUMENTS, 1)
    return
  }

  const connectionString = process.env.DATABASE_URL
  if (!connectionString || !values.email || !values.name || !values["organization-name"]) {
    await exitAfterWriting(process.stderr, USAGE, 1)
    return
  }
  const rawOrganizationId = process.env.PORTFOLIO_ORGANIZATION_ID
  const organizationId = canonicalUuid(rawOrganizationId)
  if (!rawOrganizationId || !isUuid(rawOrganizationId) || !organizationId) {
    await exitAfterWriting(
      process.stderr,
      "PORTFOLIO_ORGANIZATION_ID is required and must be a UUID.\n",
      1
    )
    return
  }

  const pool = new pg.Pool({ connectionString })
  listenPoolErrors(pool, (error) => {
    process.stderr.write(`bootstrap-owner database pool error: ${describeCliError(error)}\n`)
  })

  let completed = false
  let failureMessage: string | undefined
  try {
    const result = await bootstrapOwner(createDatabase({ client: pool }), {
      organizationId,
      organizationName: values["organization-name"],
      email: values.email,
      name: values.name,
    })
    completed = true
    await writeToStream(
      process.stdout,
      `organization ${result.organizationId}: owner grant ${result.created ? "created" : "already active"}\n`
    )
  } catch (error) {
    failureMessage = `bootstrap-owner failed: ${describeCliError(error)}\n`
  }

  let drained = true
  try {
    drained = await closePool(pool)
  } catch (error) {
    failureMessage = `${failureMessage ?? ""}bootstrap-owner failed: ${describeCliError(error)}\n`
  }

  if (!drained) {
    const timeoutMessage = completed
      ? "bootstrap-owner completed, but the database pool did not close in time\n"
      : "bootstrap-owner did not complete, and the database pool did not close in time\n"
    failureMessage = `${failureMessage ?? ""}${timeoutMessage}`
  }

  if (failureMessage) {
    await exitAfterWriting(process.stderr, failureMessage, 1)
  }
}

await main()
