import { drizzle } from "drizzle-orm/node-postgres"
import type pg from "pg"

import type { Database, Transaction } from "./adapters/unit-of-work.ts"

// Drizzle 0.45.4 releases a pooled client only in the try/finally after BEGIN. If the connection
// drops during BEGIN, the checked-out client leaks forever. Check out the client here, bind a
// non-pooled Drizzle instance to it, and release exactly once in our finally. COMMIT, ROLLBACK and
// savepoints stay with Drizzle.
export const createDatabase = ({ client }: { client: pg.Pool }): Database => {
  const database = drizzle({ client })
  const transaction = async <T>(
    work: (tx: Transaction) => Promise<T>,
    config?: Parameters<Database["transaction"]>[1]
  ): Promise<T> => {
    const connection = await client.connect()
    try {
      return await drizzle({ client: connection }).transaction(work, config)
    } finally {
      connection.release()
    }
  }
  database.transaction = transaction as Database["transaction"]
  return database
}
