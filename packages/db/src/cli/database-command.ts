import pg from "pg"

import type { Database } from "../adapters/unit-of-work.ts"
import { createDatabase } from "../database.ts"
import { closePool, listenPoolErrors } from "../pool.ts"
import { describeCliError } from "../safe-error.ts"
import { exitAfterWriting, writeToStream } from "./exit.ts"

// Same default as the migrate CLI (MIGRATION_CONNECT_TIMEOUT_MS).
const DEFAULT_CONNECT_TIMEOUT_MS = 2_000
const MAX_CONNECT_TIMEOUT_MS = 60_000

export const CONNECT_TIMEOUT_MESSAGE = `--connect-timeout-ms must be an integer from 1 to ${MAX_CONNECT_TIMEOUT_MS}.\n`

// pg treats 0 as "no limit", so it is refused along with malformed values.
export const parseConnectTimeout = (value: string | undefined): number | null => {
  if (value === undefined) return DEFAULT_CONNECT_TIMEOUT_MS
  const timeout = /^[0-9]{1,5}$/.test(value) ? Number(value) : 0
  return timeout >= 1 && timeout <= MAX_CONNECT_TIMEOUT_MS ? timeout : null
}

// `message` is printed as is, so it must never carry personal data or connection details.
export type CommandOutcome = { ok: boolean; message: string }

export type DatabaseCommand = {
  name: string
  connectionString: string
  connectTimeoutMs: number
  run: (db: Database) => Promise<CommandOutcome>
}

// Runs one operation with a bounded connection and shutdown, and tells the operator whether it
// completed when the pool does not drain.
export const runDatabaseCommand = async ({
  name,
  connectionString,
  connectTimeoutMs,
  run,
}: DatabaseCommand): Promise<void> => {
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: connectTimeoutMs })
  listenPoolErrors(pool, (error) => {
    process.stderr.write(`${name} database pool error: ${describeCliError(error)}\n`)
  })

  let completed = false
  let failureMessage: string | undefined
  try {
    const outcome = await run(createDatabase({ client: pool }))
    completed = outcome.ok
    if (outcome.ok) await writeToStream(process.stdout, `${outcome.message}\n`)
    else failureMessage = `${name} failed: ${outcome.message}\n`
  } catch (error) {
    failureMessage = `${name} failed: ${describeCliError(error)}\n`
  }

  let drained = true
  try {
    drained = await closePool(pool)
  } catch (error) {
    failureMessage = `${failureMessage ?? ""}${name} failed: ${describeCliError(error)}\n`
  }

  if (!drained) {
    const timeoutMessage = completed
      ? `${name} completed, but the database pool did not close in time\n`
      : `${name} did not complete, and the database pool did not close in time\n`
    failureMessage = `${failureMessage ?? ""}${timeoutMessage}`
  }

  if (failureMessage) {
    await exitAfterWriting(process.stderr, failureMessage, 1)
  }
}
