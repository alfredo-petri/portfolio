import { createHash, createHmac, pbkdf2, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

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

// Clients normalize other characters in different ways (SASLprep) before they authenticate, so a
// verifier calculated here could refuse the right password.
const PASSWORD_PATTERN = /^[\x20-\x7e]+$/

// Names the variables whose value cannot be a password, never the values.
export const invalidPasswordVariables = (passwords: RolePasswords): string[] =>
  LOGIN_ROLES.filter((role) => !PASSWORD_PATTERN.test(passwords[role])).map(
    (role) => ROLE_PASSWORD_ENV[role]
  )

export const readRolePasswords = (env: NodeJS.ProcessEnv): RolePasswords => ({
  migration: env[ROLE_PASSWORD_ENV.migration] ?? "",
  api: env[ROLE_PASSWORD_ENV.api] ?? "",
  worker: env[ROLE_PASSWORD_ENV.worker] ?? "",
  backup: env[ROLE_PASSWORD_ENV.backup] ?? "",
})

const SCRAM_ITERATIONS = 4096

// What PostgreSQL stores for a password (RFC 5803). Sending it instead of the password keeps the
// password out of the server log, whatever the log settings and the outcome of the statement.
const scramVerifier = async (password: string): Promise<string> => {
  const salt = randomBytes(16)
  const salted = await promisify(pbkdf2)(password, salt, SCRAM_ITERATIONS, 32, "sha256")
  const hmac = (text: string) => createHmac("sha256", salted).update(text).digest()
  const storedKey = createHash("sha256").update(hmac("Client Key")).digest("base64")
  const serverKey = hmac("Server Key").toString("base64")
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString("base64")}$${storedKey}:${serverKey}`
}

// Packages with ACL entries shared by provisioning and every disposable test database. The target
// database name is quoted as an identifier; no password enters the SQL text.
export const configureDatabaseAccess = async (
  client: pg.Client,
  databaseName: string
): Promise<void> => {
  const db = quoteIdentifier(databaseName)
  const roles = DATABASE_ROLE_NAMES
  await client.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`)
  await client.query(
    `REVOKE ALL ON DATABASE ${db} FROM ${roles.migration}, ${roles.api}, ${roles.worker}, ${roles.backup}, ${roles.erasureTrigger}`
  )
  await client.query(`GRANT CONNECT, CREATE ON DATABASE ${db} TO ${roles.migration}`)
  await client.query(
    `GRANT CONNECT ON DATABASE ${db} TO ${roles.api}, ${roles.worker}, ${roles.backup}`
  )
  await client.query(`REVOKE ALL ON SCHEMA public FROM PUBLIC`)
  await client.query(
    `REVOKE ALL ON SCHEMA public FROM ${roles.migration}, ${roles.api}, ${roles.worker}, ${roles.backup}, ${roles.erasureTrigger}`
  )
  await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${roles.migration}`)
  // Marks a database configured as the Portfolio application database so later provisioning of a
  // different database on the same server does not strip its legitimate role grants.
  await client.query(`COMMENT ON DATABASE ${db} IS 'portfolio:application-database'`)
}

// Roles are cluster-wide and PostgreSQL grants CONNECT/TEMPORARY to PUBLIC on every database by
// default. Provisioning locks down every other existing non-template database, leaving the
// administrative login able to reach the lock database ("postgres"), where the provisioning
// advisory lock lives. Test database clones only configure their own database so parallel suites
// do not revoke each other's grants.
const configureServerDatabaseAccess = async (
  client: pg.Client,
  adminRole: string
): Promise<void> => {
  const roles = DATABASE_ROLE_NAMES
  const { rows } = await client.query<{ name: string }>(
    `SELECT datname AS name
       FROM pg_catalog.pg_database
      WHERE datistemplate = false
        AND datname <> current_database()
        AND datname NOT LIKE 'portfolio_test_%'
        AND coalesce(pg_catalog.shobj_description(oid, 'pg_database'), '') <> 'portfolio:application-database'
      ORDER BY datname`
  )
  for (const { name } of rows) {
    const db = quoteIdentifier(name)
    await client.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`)
    await client.query(
      `REVOKE ALL ON DATABASE ${db} FROM ${roles.migration}, ${roles.api}, ${roles.worker}, ${roles.backup}, ${roles.erasureTrigger}`
    )
    if (name === LOCK_DATABASE) {
      // The administrative connection opened the lock transaction before this revoke; keep its
      // future connects working even when the login is not a superuser or database owner.
      await client.query(`GRANT CONNECT ON DATABASE ${db} TO ${quoteIdentifier(adminRole)}`)
    }
  }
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

// Every server has this database. Advisory locks belong to one database while roles belong to the
// whole server, so provisioning runs of different databases meet here.
const LOCK_DATABASE = "postgres"

// Creates the five cluster roles and configures the current database. All logins are least
// privilege; the trigger owner is NOLOGIN and migration may only SET ROLE into it.
export const provisionDatabaseRoles = async (
  adminConnectionString: string,
  passwords: RolePasswords,
  { connectTimeoutMs = PROVISION_CONNECT_TIMEOUT_MS }: { connectTimeoutMs?: number } = {}
): Promise<void> => {
  const invalid = invalidPasswordVariables(passwords)
  if (invalid.length > 0) throw new Error(`${invalid.join(", ")} must be printable ASCII text`)
  const lockUrl = new URL(adminConnectionString)
  lockUrl.pathname = `/${LOCK_DATABASE}`
  await withClient(lockUrl.toString(), connectTimeoutMs, async (lock) => {
    // Released with this connection, after the transaction below ends.
    await lock.query("SELECT pg_advisory_lock($1)", [ROLE_PROVISION_LOCK])
    await withClient(adminConnectionString, connectTimeoutMs, async (client) => {
      await client.query("BEGIN")
      try {
        await client.query(sql("roles.sql"))
        for (const role of LOGIN_ROLES) {
          const verifier = client.escapeLiteral(await scramVerifier(passwords[role]))
          await client.query(`ALTER ROLE ${DATABASE_ROLE_NAMES[role]} PASSWORD ${verifier}`)
        }
        const { rows } = await client.query<{ name: string }>("SELECT current_database() AS name")
        const databaseName = rows[0]?.name
        if (!databaseName) throw new Error("the provisioned database name is unavailable")
        const admin = await client.query<{ name: string }>("SELECT current_user AS name")
        const adminRole = admin.rows[0]?.name
        if (!adminRole) throw new Error("the administrative role name is unavailable")
        await configureDatabaseAccess(client, databaseName)
        await configureServerDatabaseAccess(client, adminRole)
        await grantBackupPreMigrationAccess(client)
        await client.query("COMMIT")
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined)
        throw error
      }
    })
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

// Existing databases need the backup read path before db:migrate can run (Spec 004, 6.1/6.2/8.1).
// Called by provisioning after adopting existing objects; future objects still wait for grants.sql.
export const grantBackupPreMigrationAccess = async (client: pg.Client): Promise<void> => {
  await client.query(sql("backup-access.sql"))
}
