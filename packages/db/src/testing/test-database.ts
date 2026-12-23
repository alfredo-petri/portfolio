import pg from "pg"
import { afterAll, beforeAll, inject } from "vitest"

import { uuidv7 } from "@portfolio/shared-kernel"
import { closePool, listenPoolErrors } from "../pool.ts"
import { testDatabaseUrlForRole } from "../roles.ts"
import { databaseUrl, cloneDatabase, dropDatabase, uniqueTestDatabaseName } from "./index.ts"

export type TestDatabase = {
  url: string
  pool: pg.Pool
  adminPool: pg.Pool
  apiUrl: string
  workerUrl: string
  backupUrl: string
  createOrganization: (id?: string) => Promise<string>
  // Barrier: resolves only when exactly `count` sessions of this database wait for a lock.
  waitForBlocked: (count: number) => Promise<void>
}

// Closes the pool before dropping the database. Returns a rejection instead of ignoring a
// closePool timeout, so teardown never drops a database while a client socket is still open.
export const closeTestDatabase = async (
  adminUrl: string,
  name: string,
  pool: pg.Pool | undefined,
  options?: { timeoutMs?: number }
): Promise<void> => {
  if (pool) {
    const drained = await closePool(pool, options)
    if (!drained) {
      throw new Error("Test database pool did not close in time; refusing to DROP DATABASE")
    }
  }
  await dropDatabase(adminUrl, name)
}

export const waitForBlocked = async (pool: pg.Pool, count: number): Promise<void> => {
  const deadline = Date.now() + 10_000
  for (;;) {
    const { rows } = await pool.query<{ total: number }>(
      `select count(*)::int as total from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`
    )
    if (rows[0]?.total === count) return
    if (Date.now() > deadline) throw new Error(`Expected ${count} blocked sessions`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

// Clones the migrated template into a database owned by the calling test file.
export const setupTestDatabase = (): TestDatabase => {
  const adminUrl = inject("adminDatabaseUrl")
  const template = inject("templateDatabase")
  const name = uniqueTestDatabaseName()
  const state = {} as TestDatabase

  beforeAll(async () => {
    state.url = await cloneDatabase(adminUrl, template, name)
    state.pool = new pg.Pool({ connectionString: state.url, max: 4 })
    // Only prevents an unhandled background socket error; query failures still reject.
    listenPoolErrors(state.pool, () => undefined)
    state.adminPool = new pg.Pool({ connectionString: databaseUrl(adminUrl, name), max: 4 })
    listenPoolErrors(state.adminPool, () => undefined)
    state.apiUrl = testDatabaseUrlForRole(adminUrl, name, "api")
    state.workerUrl = testDatabaseUrlForRole(adminUrl, name, "worker")
    state.backupUrl = testDatabaseUrlForRole(adminUrl, name, "backup")
    state.createOrganization = async (id = uuidv7()) => {
      await state.pool.query("insert into app.organization (id, name) values ($1, $2)", [
        id,
        "Example organization",
      ])
      return id
    }
    state.waitForBlocked = async (count) => {
      const deadline = Date.now() + 10_000
      for (;;) {
        const { rows } = await state.adminPool.query<{ total: number }>(
          `select count(*)::int as total from pg_stat_activity
            where datname = $1 and wait_event_type = 'Lock'`,
          [name]
        )
        if (rows[0]?.total === count) return
        if (Date.now() > deadline) throw new Error(`Expected ${count} blocked sessions`)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
  })

  afterAll(async () => {
    await closePool(state.adminPool).catch(() => false)
    await closeTestDatabase(adminUrl, name, state.pool)
  })

  return state
}
