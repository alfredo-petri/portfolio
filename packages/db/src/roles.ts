import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"

import pg from "pg"

export const DATABASE_ROLE_NAMES = {
  migration: "portfolio_migration",
  api: "portfolio_api",
  worker: "portfolio_worker",
  backup: "portfolio_backup",
  erasureTrigger: "portfolio_erasure_trigger",
} as const

export type DatabaseRole = keyof typeof DATABASE_ROLE_NAMES
export type LoginRole = Exclude<DatabaseRole, "erasureTrigger">

export const LOGIN_ROLES = ["migration", "api", "worker", "backup"] as const

export const ROLE_PASSWORD_ENV = {
  migration: "PORTFOLIO_MIGRATION_PASSWORD",
  api: "PORTFOLIO_API_PASSWORD",
  worker: "PORTFOLIO_WORKER_PASSWORD",
  backup: "PORTFOLIO_BACKUP_PASSWORD",
} as const

export type RolePasswords = Record<LoginRole, string>

const ROLE_PROVISION_LOCK = 7_303_005
export const PROVISION_CONNECT_TIMEOUT_MS = 2_000

const sql = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../sql/${name}`, import.meta.url)), "utf8")

const quoteIdentifier = (name: string): string => `"${name.replaceAll('"', '""')}"`

const validatePasswords = (passwords: RolePasswords): void => {
  for (const role of LOGIN_ROLES) {
    if (typeof passwords[role] !== "string" || passwords[role].length === 0) {
      throw new Error(`${ROLE_PASSWORD_ENV[role]} must not be empty`)
    }
  }
}

export const readRolePasswords = (env: NodeJS.ProcessEnv): RolePasswords => {
  const passwords = {} as RolePasswords
  for (const role of LOGIN_ROLES) {
    const name = ROLE_PASSWORD_ENV[role]
    const value = env[name]
    if (!value) throw new Error(`${name} is required to provision database roles`)
    passwords[role] = value
  }
  return passwords
}

// Database-level and public-schema ACL shared by provisioning and every disposable test database.
// The target database name is quoted as an identifier; no password enters the SQL text.
export const configureDatabaseAccess = async (
  client: pg.Client,
  databaseName: string
): Promise<void> => {
  const db = quoteIdentifier(databaseName)
  const roles = DATABASE_ROLE_NAMES
  await client.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`)
  await client.query(
    `REVOKE ALL ON DATABASE ${db} FROM ${roles.api}, ${roles.worker}, ${roles.backup}, ${roles.erasureTrigger}`
  )
  await client.query(`GRANT CONNECT, CREATE ON DATABASE ${db} TO ${roles.migration}`)
  await client.query(
    `GRANT CONNECT ON DATABASE ${db} TO ${roles.api}, ${roles.worker}, ${roles.backup}`
  )
  await client.query(`REVOKE ALL ON SCHEMA public FROM PUBLIC`)
  await client.query(
    `REVOKE ALL ON SCHEMA public FROM ${roles.api}, ${roles.worker}, ${roles.backup}, ${roles.erasureTrigger}`
  )
  await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${roles.migration}`)
}

const withClient = async <T>(
  connectionString: string,
  connectTimeoutMs: number,
  work: (client: pg.Client) => Promise<T>
): Promise<T> => {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: connectTimeoutMs })
  // A lost connection emits "error" on the dedicated client; pending queries still reject.
  client.on("error", () => undefined)
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end().catch(() => undefined)
  }
}

// Creates the five cluster roles and configures the current database. All logins are least
// privilege; the trigger owner is NOLOGIN and migration may only SET ROLE into it. Passwords are
// passed as bind parameters to ALTER ROLE, never embedded in SQL or reported in errors.
export const provisionDatabaseRoles = async (
  adminConnectionString: string,
  passwords: RolePasswords,
  { connectTimeoutMs = PROVISION_CONNECT_TIMEOUT_MS }: { connectTimeoutMs?: number } = {}
): Promise<void> => {
  validatePasswords(passwords)
  await withClient(adminConnectionString, connectTimeoutMs, async (client) => {
    await client.query("SELECT pg_advisory_lock($1)", [ROLE_PROVISION_LOCK])
    await client.query("BEGIN")
    try {
      await client.query(sql("roles.sql"))
      for (const role of LOGIN_ROLES) {
        await client.query("SELECT pg_catalog.set_config('portfolio.role_password', $1, true)", [
          passwords[role],
        ])
        await client.query(
          `DO $$ BEGIN EXECUTE format('ALTER ROLE %I PASSWORD %L', '${DATABASE_ROLE_NAMES[role]}', current_setting('portfolio.role_password')); END $$`
        )
      }
      await client.query("SELECT pg_catalog.set_config('portfolio.role_password', '', true)")
      const { rows } = await client.query<{ name: string }>("SELECT current_database() AS name")
      const databaseName = rows[0]?.name
      if (!databaseName) throw new Error("the provisioned database name is unavailable")
      await configureDatabaseAccess(client, databaseName)
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally {
      await client
        .query("SELECT pg_advisory_unlock($1)", [ROLE_PROVISION_LOCK])
        .catch(() => undefined)
    }
  })
}

// Each test inventory derives disposable role passwords from its own admin URL, so parallel Vitest
// processes provisioning the same disposable server agree without versioning a password. No value
// is ever logged or printed.
const testPassword = (adminUrl: string, role: LoginRole): string =>
  createHash("sha256").update(`${adminUrl}\0${role}\0portfolio-test-role`).digest("hex")

export const testRolePasswords = (adminUrl: string): RolePasswords => {
  const passwords = {} as RolePasswords
  for (const role of LOGIN_ROLES) passwords[role] = testPassword(adminUrl, role)
  return passwords
}

export const databaseUrlForRole = (
  adminUrl: string,
  databaseName: string,
  role: DatabaseRole,
  passwords: RolePasswords
): string => {
  const url = new URL(adminUrl)
  url.username = DATABASE_ROLE_NAMES[role]
  if (role !== "erasureTrigger") url.password = passwords[role]
  else url.password = ""
  url.pathname = `/${databaseName}`
  return url.toString()
}

export const testDatabaseUrlForRole = (
  adminUrl: string,
  databaseName: string,
  role: DatabaseRole
): string => databaseUrlForRole(adminUrl, databaseName, role, testRolePasswords(adminUrl))

export const configureTestDatabaseAccess = async (
  adminUrl: string,
  databaseName: string
): Promise<void> => {
  const url = new URL(adminUrl)
  url.pathname = `/${databaseName}`
  await withClient(url.toString(), PROVISION_CONNECT_TIMEOUT_MS, async (client) => {
    await configureDatabaseAccess(client, databaseName)
  })
}

// Executed by the migration role inside runMigrations, after Drizzle and pg-boss have installed
// their objects. The SQL file is static and contains no credentials.
export const applyDatabasePrivileges = async (client: pg.Client): Promise<void> => {
  await client.query(sql("grants.sql"))
}
