import { AsyncLocalStorage } from "node:async_hooks"

import pg from "pg"

import type { AdminContextPorts } from "@portfolio/access"
import { createAuditLog, createDatabase, createGrantReader } from "@portfolio/db"

import { createAuth, type Auth } from "../auth/auth.ts"
import { createAuthLogger } from "../auth/logger.ts"
import type { ApiContext } from "../context.ts"
import { UnavailableError } from "../http/errors.ts"

export const UNAVAILABLE_EVENT = "admin-context.unavailable"

// Below the 2 s that the pool waits for a connection, even with the grace: whoever is queued behind
// blocked requests of this route still gets one.
const BUDGET_MS = 1_000
// Kept for the confirmation of the server limit, which a request needs before its first statement.
// The opening waits no longer than this, without the grace below: a later answer admits nothing.
const SETUP_MS = 200
// The server ends the transaction first; the client gives up a little later only if the server does
// not answer.
const CLIENT_GRACE_MS = 500

// One snapshot for the session and the grants. Otherwise, after waiting for a revocation, the
// grants could be newer than the session, and the audit would tell a decision that never was
// possible. A row changed since the snapshot fails the transaction (40001), which is not retried.
const BEGIN = "begin isolation level repeatable read"

type Query = (config: pg.QueryConfig, values?: unknown[]) => Promise<pg.QueryResult>
type Run = <T>(work: () => Promise<T>) => Promise<T>

export type AdminContextStore = {
  auth: { api: Pick<Auth["api"], "getSession"> }
  ports: AdminContextPorts
  run: Run
}

// An error that the server reports at COMMIT means a rollback. After any other failure, such as a
// lost connection, nobody knows whether the transaction was kept.
const isRefusedCommit = (error: unknown): boolean =>
  error instanceof pg.DatabaseError && error.severity === "ERROR"

// The server closes the connection of a transaction that reaches its limit. Without a listener, the
// error event of a connection in use would end the process; its next statement fails anyway.
const ignoreError = () => undefined

// `run` gives its work one transaction, opened by the first `query` and committed before `run`
// resolves. A single budget covers the wait for a connection and the whole transaction, which
// PostgreSQL itself ends. `query` finds the transaction of its caller and fails without one.
export const createBoundedTransactions = (pool: pg.Pool): { query: Query; run: Run } => {
  const current = new AsyncLocalStorage<Query>()

  const query: Query = async (config, values) => {
    const execute = current.getStore()
    if (!execute) throw new Error("the admin context transaction is not open")
    return execute(config, values)
  }

  const run: Run = async (work) => {
    const deadline = performance.now() + BUDGET_MS
    let opening: Promise<pg.PoolClient> | undefined
    let client: pg.PoolClient | undefined
    let admissionFailure: UnavailableError | undefined
    let closed = false

    const remaining = (reserved = 0) => {
      const left = Math.floor(deadline - performance.now() - reserved)
      if (left <= 0) throw new Error("the admin context deadline has passed")
      return left
    }
    const assertOpen = () => {
      if (closed) throw new Error("the admin context transaction is not open")
    }
    // The types of pg do not declare query_timeout.
    const bounded = (config: pg.QueryConfig) => ({
      ...config,
      query_timeout: remaining() + CLIENT_GRACE_MS,
    })

    const open = async () => {
      let connection: pg.PoolClient | undefined
      try {
        connection = await pool.connect()
        assertOpen()
        const limit = remaining(SETUP_MS)
        // Changing an active limit does not restart its clock: turn off one that the role may set.
        const setLimit = `set local transaction_timeout = 0; set local transaction_timeout = ${limit}`
        const batch = { text: `${BEGIN}; ${setLimit}`, query_timeout: remaining(limit) }
        client = connection
        connection.on("error", ignoreError)
        await connection.query(batch)
        // The clock of the server started before this confirmation, however long it took to arrive.
        // While the whole limit still fits in the budget, the transaction ends within it. Otherwise
        // the connection is closed with nothing else sent: at most an empty transaction is left.
        remaining(limit)
        return connection
      } catch (cause) {
        // Too late for the budget, the connection goes back to the pool without any SQL.
        if (!client) connection?.release()
        admissionFailure = new UnavailableError(UNAVAILABLE_EVENT, "admission_failed", { cause })
        throw admissionFailure
      }
    }
    const execute: Query = async (config, values) => {
      assertOpen()
      opening ??= open()
      const connection = await opening
      assertOpen()
      return connection.query(bounded(config), values)
    }
    const commit = async (connection: pg.PoolClient) => {
      const statement = bounded({ text: "commit" })
      let result: pg.QueryResult
      try {
        result = await connection.query(statement)
      } catch (cause) {
        if (isRefusedCommit(cause)) throw cause
        throw new UnavailableError(UNAVAILABLE_EVENT, "commit_unconfirmed", { cause })
      }
      // PostgreSQL answers the commit of a failed transaction with a rollback, not with an error.
      if (result.command !== "COMMIT") {
        throw new Error("the admin context transaction was rolled back")
      }
    }

    let broken = true
    try {
      const result = await current.run(execute, work)
      closed = true
      if (admissionFailure) throw admissionFailure
      if (client) await commit(client)
      broken = false
      return result
    } catch (error) {
      // Better Auth wraps what its queries throw.
      throw admissionFailure ?? error
    } finally {
      closed = true
      await opening?.catch(() => undefined)
      // Closing the connection of a failed transaction also rolls it back.
      client?.release(broken)
      client?.off("error", ignoreError)
    }
  }

  return { query, run }
}

// The session, the grants and the audit of one request share its bounded transaction. This instance
// of Better Auth only reads sessions for this route: it has the configuration of `context.auth`,
// which keeps the pool, and its handler is never mounted.
export const createAdminContextStore = (context: ApiContext): AdminContextStore => {
  const { query, run } = createBoundedTransactions(context.pool)
  // Drizzle only calls `query` on its client outside `transaction`, which nothing here uses.
  const db = createDatabase({ client: { query } as unknown as pg.Pool })
  return {
    auth: createAuth(db, context.config.auth, { logger: createAuthLogger(context.telemetry) }),
    ports: { grants: createGrantReader(db), audit: createAuditLog(db) },
    run,
  }
}
