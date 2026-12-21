import type { FastifyInstance } from "fastify"
import { afterAll, beforeAll } from "vitest"

import type { UnitOfWorkOptions } from "@portfolio/db"
import { useTestDatabase, type TestDatabase } from "@portfolio/db/testing/vitest"

import { buildApp } from "../src/app.ts"
import { createApiContext, type ApiContext } from "../src/context.ts"

export type TestApp = {
  database: TestDatabase
  context: ApiContext
  app: FastifyInstance
  countRows: (table: string) => Promise<number>
}

const COUNTABLE = new Set([
  "app.contact_message",
  "app.domain_event",
  "app.operation",
  "pgboss.job",
])

// Builds the API against a database cloned for the calling test file.
export const useTestApp = (unitOfWork: UnitOfWorkOptions = {}): TestApp => {
  const database = useTestDatabase()
  const state = { database } as TestApp

  beforeAll(async () => {
    const organizationId = await database.createOrganization()
    state.context = await createApiContext(
      {
        databaseUrl: database.url,
        organizationId,
        operationHashSecret: "test-operation-hash-secret",
        serviceVersion: "0.0.0-test",
      },
      { unitOfWork }
    )
    state.app = await buildApp(state.context)
    state.countRows = async (table) => {
      if (!COUNTABLE.has(table)) throw new Error(`Unexpected table ${table}`)
      const result = await database.pool.query<{ total: number }>(
        `select count(*)::int as total from ${table}`
      )
      return result.rows[0]?.total ?? 0
    }
  })

  afterAll(async () => {
    await state.app?.close()
    await state.context?.close()
  })

  return state
}
