import { randomBytes } from "node:crypto"

import pg from "pg"

import { runMigrations } from "../migrate.ts"
import { configureTestDatabaseAccess, testDatabaseUrlForRole } from "../roles.ts"

export { failAtCommit } from "./fail-at-commit.ts"

const TEST_DATABASE_PATTERN = /^portfolio_test_[a-z0-9_]+$/

export const assertTestDatabaseName = (name: string): void => {
  if (!TEST_DATABASE_PATTERN.test(name)) {
    throw new Error(
      `Refusing to touch database "${name}": test databases must match ${TEST_DATABASE_PATTERN}`
    )
  }
}

export const databaseUrl = (adminUrl: string, name: string): string => {
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  return url.toString()
}

export const uniqueTestDatabaseName = (prefix = "portfolio_test"): string =>
  `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`

const withAdmin = async <T>(
  adminUrl: string,
  work: (client: pg.Client) => Promise<T>
): Promise<T> => {
  const client = new pg.Client({ connectionString: adminUrl })
  // A lost connection emits "error" on the dedicated client; the admin query still rejects.
  client.on("error", () => undefined)
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

const identifier = (name: string): string => {
  assertTestDatabaseName(name)
  return `"${name}"`
}

export const createEmptyDatabase = async (adminUrl: string, name: string): Promise<string> => {
  const quoted = identifier(name)
  await withAdmin(adminUrl, (client) => client.query(`create database ${quoted}`))
  await configureTestDatabaseAccess(adminUrl, name)
  return testDatabaseUrlForRole(adminUrl, name, "migration")
}

export const createTemplateDatabase = async (adminUrl: string, name: string): Promise<void> => {
  const quoted = identifier(name)
  await runMigrations(await createEmptyDatabase(adminUrl, name))
  await withAdmin(adminUrl, async (client) => {
    await client.query(`alter database ${quoted} with allow_connections false`)
    await client.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()",
      [name]
    )
  })
}

export const cloneDatabase = async (
  adminUrl: string,
  template: string,
  name: string
): Promise<string> => {
  const source = identifier(template)
  const target = identifier(name)
  await withAdmin(adminUrl, (client) =>
    client.query(`create database ${target} template ${source}`)
  )
  await configureTestDatabaseAccess(adminUrl, name)
  return testDatabaseUrlForRole(adminUrl, name, "migration")
}

export const dropDatabase = async (adminUrl: string, name: string): Promise<void> => {
  const quoted = identifier(name)
  await withAdmin(adminUrl, (client) =>
    client.query(`drop database if exists ${quoted} with (force)`)
  )
}
