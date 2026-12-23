import { parseArgs } from "node:util"

import { canonicalUuid, isUuid } from "@portfolio/shared-kernel"

import { ActiveOwnerError, bootstrapOwner } from "../bootstrap.ts"
import {
  CONNECT_TIMEOUT_MESSAGE,
  parseConnectTimeout,
  runDatabaseCommand,
} from "./database-command.ts"
import { exitAfterWriting } from "./exit.ts"

const USAGE =
  "Usage: DATABASE_URL=... PORTFOLIO_ORGANIZATION_ID=<uuid> bootstrap-owner --email <email> --name <name> --organization-name <name> [--connect-timeout-ms <ms>]\n"
const INVALID_ARGUMENTS =
  "bootstrap-owner: invalid arguments. Use --email, --name and --organization-name.\n"

const main = async (): Promise<void> => {
  let values: {
    email?: string | null
    name?: string | null
    "organization-name"?: string | null
    "connect-timeout-ms"?: string
  } = {}
  try {
    values = parseArgs({
      options: {
        email: { type: "string" },
        name: { type: "string" },
        "organization-name": { type: "string" },
        "connect-timeout-ms": { type: "string" },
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

  const connectTimeoutMs = parseConnectTimeout(values["connect-timeout-ms"])
  if (connectTimeoutMs === null) {
    await exitAfterWriting(process.stderr, `bootstrap-owner: ${CONNECT_TIMEOUT_MESSAGE}`, 1)
    return
  }

  const input = {
    organizationId,
    organizationName: values["organization-name"],
    email: values.email,
    name: values.name,
  }
  await runDatabaseCommand({
    name: "bootstrap-owner",
    connectionString,
    connectTimeoutMs,
    run: async (db) => {
      try {
        const result = await bootstrapOwner(db, input)
        const state = result.created ? "created" : "already active"
        return { ok: true, message: `organization ${result.organizationId}: owner grant ${state}` }
      } catch (error) {
        if (!(error instanceof ActiveOwnerError)) throw error
        return {
          ok: false,
          message: `another owner grant is active (${error.grantIds.join(", ")}). Revoke it with revoke-grant first.`,
        }
      }
    },
  })
}

await main()
