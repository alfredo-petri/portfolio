import { MIGRATIONS_FOLDER } from "../migrate.ts"
import { pendingMigrationStatements } from "../migration-check.ts"
import * as schema from "../schema/app.ts"

const statements = await pendingMigrationStatements(schema, MIGRATIONS_FOLDER)
if (statements.length > 0) {
  process.stderr.write(
    "The schema has changes without a committed migration. Run pnpm db:generate.\n"
  )
  process.stderr.write(`${statements.join("\n")}\n`)
  process.exit(1)
}
process.stdout.write("Migrations match the schema.\n")
