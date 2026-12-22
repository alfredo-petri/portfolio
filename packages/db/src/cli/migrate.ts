import { runMigrations } from "../migrate.ts"
import { describeCliError } from "../safe-error.ts"

const connectionString = process.env.DATABASE_URL
if (!connectionString) {
  process.stderr.write("DATABASE_URL is required to run migrations.\n")
  process.exit(1)
}

try {
  await runMigrations(connectionString)
  process.stdout.write("Migrations applied.\n")
} catch (error) {
  process.stderr.write(`migrate failed: ${describeCliError(error)}\n`)
  process.exitCode = 1
}
