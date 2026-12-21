import { text, uuid } from "drizzle-orm/pg-core"
import { describe, expect, it } from "vitest"

import { MIGRATIONS_FOLDER } from "./migrate.ts"
import { pendingMigrationStatements } from "./migration-check.ts"
import * as appSchema from "./schema/app.ts"
import * as authSchema from "./schema/auth.ts"

const schema = { ...appSchema, ...authSchema }

describe("pendingMigrationStatements", () => {
  it("finds nothing pending for the committed schema", async () => {
    expect(await pendingMigrationStatements(schema, MIGRATIONS_FOLDER)).toEqual([])
  })

  it("reports the statements of a schema change without a migration", async () => {
    const changed = {
      ...schema,
      example: appSchema.app.table("example", {
        id: uuid("id").primaryKey(),
        label: text("label"),
      }),
    }

    const statements = await pendingMigrationStatements(changed, MIGRATIONS_FOLDER)

    expect(statements).toHaveLength(1)
    expect(statements[0]).toContain('CREATE TABLE "app"."example"')
  })
})
