import pg from "pg"
import { afterAll, beforeAll, inject } from "vitest"

import { uuidv7 } from "@portfolio/shared-kernel"
import { closePool, listenPoolErrors } from "../pool.ts"
import { cloneDatabase, dropDatabase, uniqueTestDatabaseName } from "./index.ts"

export type TestDatabase = {
  url: string
  pool: pg.Pool
  createOrganization: (id?: string) => Promise<string>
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
    state.createOrganization = async (id = uuidv7()) => {
      await state.pool.query("insert into app.organization (id, name) values ($1, $2)", [
        id,
        "Example organization",
      ])
      return id
    }
  })

  afterAll(async () => {
    await closeTestDatabase(adminUrl, name, state.pool)
  })

  return state
}
