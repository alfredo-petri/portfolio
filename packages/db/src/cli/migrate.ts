import { runMigrations } from "../migrate.ts"

const connectionString = process.env.DATABASE_URL
if (!connectionString) {
  process.stderr.write("DATABASE_URL is required to run migrations.\n")
  process.exit(1)
}

await runMigrations(connectionString)
process.stdout.write("Migrations applied.\n")
