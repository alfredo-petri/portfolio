import { runMigrations } from "../migrate.ts"
import { describeCliError } from "../safe-error.ts"
import { exitAfterWriting } from "./exit.ts"

const main = async (): Promise<void> => {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    await exitAfterWriting(process.stderr, "DATABASE_URL is required to run migrations.\n", 1)
    return
  }

  try {
    await runMigrations(connectionString)
    await exitAfterWriting(process.stdout, "Migrations applied.\n", 0)
  } catch (error) {
    await exitAfterWriting(process.stderr, `migrate failed: ${describeCliError(error)}\n`, 1)
  }
}

await main()
