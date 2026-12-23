import { ROLE_PASSWORD_ENV, provisionDatabaseRoles, readRolePasswords } from "../roles.ts"
import { describeCliError } from "../safe-error.ts"
import { exitAfterWriting } from "./exit.ts"

const USAGE =
  "provision-roles: DATABASE_ADMIN_URL and PORTFOLIO_MIGRATION_PASSWORD, PORTFOLIO_API_PASSWORD, PORTFOLIO_WORKER_PASSWORD, PORTFOLIO_BACKUP_PASSWORD are required.\n"
const INVALID_ARGUMENTS = "provision-roles: invalid arguments. It takes no arguments.\n"

const main = async (): Promise<void> => {
  if (process.argv.slice(2).length > 0) {
    await exitAfterWriting(process.stderr, INVALID_ARGUMENTS, 1)
    return
  }
  const connectionString = process.env.DATABASE_ADMIN_URL
  const missingPasswords = Object.values(ROLE_PASSWORD_ENV).some(
    (name) => !process.env[name] || process.env[name]?.length === 0
  )
  if (!connectionString || missingPasswords) {
    await exitAfterWriting(process.stderr, USAGE, 1)
    return
  }
  try {
    await provisionDatabaseRoles(connectionString, readRolePasswords(process.env))
    await exitAfterWriting(process.stdout, "PostgreSQL roles provisioned.\n", 0)
  } catch (error) {
    await exitAfterWriting(
      process.stderr,
      `provision-roles failed: ${describeCliError(error)}\n`,
      1
    )
  }
}

await main()
