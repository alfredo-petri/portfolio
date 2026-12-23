import { MIGRATIONS_FOLDER } from "../migrate.ts"
import {
  loggedByMistake,
  missingErasureObjects,
  pendingMigrationStatements,
} from "../migration-check.ts"
import { describeCliError } from "../safe-error.ts"
import * as appSchema from "../schema/app.ts"
import * as authSchema from "../schema/auth.ts"

try {
  const statements = await pendingMigrationStatements(
    { ...appSchema, ...authSchema },
    MIGRATIONS_FOLDER
  )
  if (statements.length > 0) {
    process.stderr.write(
      "The schema has changes without a committed migration. Run pnpm db:generate.\n"
    )
    process.stderr.write(`${statements.join("\n")}\n`)
    process.exit(1)
  }
  const logged = loggedByMistake(MIGRATIONS_FOLDER)
  if (logged.length > 0) {
    process.stderr.write(
      `The migrations must create these tables as UNLOGGED: ${logged.join(", ")}\n`
    )
    process.exit(1)
  }
  const missing = missingErasureObjects(MIGRATIONS_FOLDER)
  if (missing.length > 0) {
    process.stderr.write(
      `The migrations must end with these objects of the erasure registry: ${missing.join(", ")}\n`
    )
    process.exit(1)
  }
  process.stdout.write("Migrations match the schema.\n")
} catch (error) {
  process.stderr.write(`migration check failed: ${describeCliError(error)}\n`)
  process.exitCode = 1
}
