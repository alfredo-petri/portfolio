import { parseArgs } from "node:util"

import { canonicalUuid } from "@portfolio/shared-kernel"

import { revokeAccessGrant } from "../revoke-grant.ts"
import {
  CONNECT_TIMEOUT_MESSAGE,
  parseConnectTimeout,
  runDatabaseCommand,
} from "./database-command.ts"
import { exitAfterWriting } from "./exit.ts"

const USAGE =
  "Usage: DATABASE_URL=... PORTFOLIO_ORGANIZATION_ID=<uuid> revoke-grant --grant-id <uuid> --confirm [--connect-timeout-ms <ms>]\n"
const INVALID_ARGUMENTS = "revoke-grant: invalid arguments. Use --grant-id and --confirm.\n"

const main = async (): Promise<void> => {
  const fail = (message: string) => exitAfterWriting(process.stderr, message, 1)

  let values: { "grant-id"?: string; confirm?: boolean; "connect-timeout-ms"?: string } = {}
  try {
    values = parseArgs({
      options: {
        "grant-id": { type: "string" },
        confirm: { type: "boolean" },
        "connect-timeout-ms": { type: "string" },
      },
    }).values
  } catch {
    return fail(INVALID_ARGUMENTS)
  }

  const connectionString = process.env.DATABASE_URL
  if (!connectionString || !values["grant-id"]) return fail(USAGE)
  const grantId = canonicalUuid(values["grant-id"])
  if (!grantId) return fail("revoke-grant: --grant-id must be a UUID.\n")
  const organizationId = canonicalUuid(process.env.PORTFOLIO_ORGANIZATION_ID)
  if (!organizationId) return fail("PORTFOLIO_ORGANIZATION_ID is required and must be a UUID.\n")
  const connectTimeoutMs = parseConnectTimeout(values["connect-timeout-ms"])
  if (connectTimeoutMs === null) return fail(`revoke-grant: ${CONNECT_TIMEOUT_MESSAGE}`)
  if (!values.confirm) {
    return fail("revoke-grant: nothing was revoked. Repeat with --confirm to revoke the grant.\n")
  }

  await runDatabaseCommand({
    name: "revoke-grant",
    connectionString,
    connectTimeoutMs,
    run: async (db) => {
      const result = await revokeAccessGrant(db, { organizationId, grantId })
      if (result === "not-found") {
        return { ok: false, message: "the grant does not exist in this organization" }
      }
      const state = result === "revoked" ? "revoked" : "already revoked"
      return { ok: true, message: `organization ${organizationId}: grant ${grantId} ${state}` }
    },
  })
}

await main()
