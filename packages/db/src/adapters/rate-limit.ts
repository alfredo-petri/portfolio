import type pg from "pg"

export type RateLimitHit = { hits: number; ttlMs: number }

export type RateLimitStore = {
  hit: (clientKey: string, windowMs: number) => Promise<RateLimitHit>
  // Deletes one batch; `more` tells whether another one may be needed.
  deleteExpired: () => Promise<{ more: boolean }>
}

const TIMEOUT_MS = 2_000
// The server cancels first; the client gives up a little later only if the server does not answer.
const CLIENT_GRACE_MS = 500

type Query = <Row extends pg.QueryResultRow>(
  text: string,
  values?: unknown[]
) => Promise<pg.QueryResult<Row>>

// Runs `work` in a transaction with a single deadline, which includes the wait for a connection. The
// limit is local to the transaction, so other users of the pool keep theirs. PostgreSQL cancels a
// blocked statement by itself: nothing refused stays waiting there, or is counted later.
const withinDeadline = async <T>(pool: pg.Pool, work: (query: Query) => Promise<T>): Promise<T> => {
  const deadline = performance.now() + TIMEOUT_MS
  const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()))
  const client = await pool.connect()
  const query: Query = (text, values) => {
    // The types of pg do not declare query_timeout.
    const config = { text, values, query_timeout: remaining() + CLIENT_GRACE_MS }
    return client.query(config)
  }
  let broken = true
  try {
    await query(`begin; set local statement_timeout = ${remaining()}`)
    const result = await work(query)
    await query("commit")
    broken = false
    return result
  } finally {
    // Closing the connection of a failed transaction also rolls it back.
    client.release(broken)
  }
}

// Counts in one statement: concurrent hits on a key wait for each other on its row, in any number
// of processes. The window follows the database clock, the only one the instances share.
const HIT = `
  insert into app.contact_rate_limit as existing (client_key, hits, expires_at)
  values ($1, 1, now() + $2 * interval '1 millisecond')
  on conflict (client_key) do update set
    hits = case when existing.expires_at <= now() then 1 else existing.hits + 1 end,
    expires_at = case when existing.expires_at <= now() then excluded.expires_at
                      else existing.expires_at end
  returning hits, ceil(extract(epoch from expires_at - now()) * 1000)::int as "ttlMs"`

// Each batch is its own transaction, so a cleanup that meets the deadline keeps what it deleted.
const CLEANUP_BATCH = 1_000

// Rows in use are left for the next run, so cleanups of several instances never block each other.
const DELETE_EXPIRED = `
  delete from app.contact_rate_limit where client_key in (
    select client_key from app.contact_rate_limit where expires_at <= now()
    limit ${CLEANUP_BATCH} for update skip locked
  )`

export const createRateLimitStore = (pool: pg.Pool): RateLimitStore => ({
  hit: async (clientKey, windowMs) => {
    const { rows } = await withinDeadline(pool, (query) =>
      query<RateLimitHit>(HIT, [clientKey, windowMs])
    )
    const [row] = rows
    if (!row) throw new Error("the rate limit store returned no row")
    return row
  },
  deleteExpired: async () => {
    const { rowCount } = await withinDeadline(pool, (query) => query(DELETE_EXPIRED))
    return { more: rowCount === CLEANUP_BATCH }
  },
})
