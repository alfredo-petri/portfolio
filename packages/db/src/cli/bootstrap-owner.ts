import { lstatSync, readFileSync } from "node:fs"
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
  "Usage: DATABASE_URL=... PORTFOLIO_ORGANIZATION_ID=<uuid> bootstrap-owner [--email <email> --name <name> --organization-name <name>] [--connect-timeout-ms <ms>]\n" +
  '  or set PORTFOLIO_OWNER_FILE to a private 0600 JSON file {"email", "name", "organizationName"}, which keeps personal data out of the arguments.\n'
const INVALID_ARGUMENTS =
  "bootstrap-owner: invalid arguments. Use --email, --name and --organization-name, or PORTFOLIO_OWNER_FILE.\n"
const OWNER_FILE_INVALID =
  "bootstrap-owner: PORTFOLIO_OWNER_FILE must be a private 0600 regular JSON file with email, name and organizationName.\n"
const OWNER_FILE_CONFLICT =
  "bootstrap-owner: use PORTFOLIO_OWNER_FILE or the --email, --name and --organization-name options, not both.\n"

type OwnerInput = { email: string; name: string; organizationName: string }

// The owner data enters by file so that it never appears in an argument list or in the process
// history. Anything but a private regular file with exactly those three non-empty fields is refused
// without echoing its content.
const readOwnerFile = (path: string): OwnerInput | null => {
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) return null
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return null
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const keys = Object.keys(record)
  if (
    keys.length !== 3 ||
    !["email", "name", "organizationName"].every((key) => typeof record[key] === "string")
  ) {
    return null
  }
  const email = (record.email as string).trim()
  const name = (record.name as string).trim()
  const organizationName = (record.organizationName as string).trim()
  if (email === "" || name === "" || organizationName === "") return null
  return { email, name, organizationName }
}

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
  const ownerFile = process.env.PORTFOLIO_OWNER_FILE
  const optionsGiven = Boolean(values.email || values.name || values["organization-name"])
  if (
    !connectionString ||
    (!ownerFile && !(values.email && values.name && values["organization-name"]))
  ) {
    await exitAfterWriting(process.stderr, USAGE, 1)
    return
  }
  if (ownerFile && optionsGiven) {
    await exitAfterWriting(process.stderr, OWNER_FILE_CONFLICT, 1)
    return
  }
  let owner: OwnerInput
  if (ownerFile) {
    const fromFile = readOwnerFile(ownerFile)
    if (fromFile === null) {
      await exitAfterWriting(process.stderr, OWNER_FILE_INVALID, 1)
      return
    }
    owner = fromFile
  } else {
    owner = {
      email: values.email!,
      name: values.name!,
      organizationName: values["organization-name"]!,
    }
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

  const input = { organizationId, ...owner }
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
