import type pg from "pg"

export type RateLimitHit = { hits: number; ttlMs: number }

export type RateLimitStore = {
  hit: (clientKey: string, windowMs: number) => Promise<RateLimitHit>
  deleteExpired: () => Promise<void>
}

// A blocked query must not hold a request, or the shutdown, indefinitely. The pool discards the client
// of a query that times out; the types of pg do not declare the option.
const bounded = (text: string, values: unknown[] = []): pg.QueryConfig => {
  const query = { text, values, query_timeout: 2_000 }
  return query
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

// Rows in use are left for the next run, so cleanups of several instances never block each other.
const DELETE_EXPIRED = `
  delete from app.contact_rate_limit where client_key in (
    select client_key from app.contact_rate_limit where expires_at <= now() for update skip locked
  )`

export const createRateLimitStore = (pool: pg.Pool): RateLimitStore => ({
  hit: async (clientKey, windowMs) => {
    const { rows } = await pool.query<RateLimitHit>(bounded(HIT, [clientKey, windowMs]))
    const [row] = rows
    if (!row) throw new Error("the rate limit store returned no row")
    return row
  },
  deleteExpired: async () => {
    await pool.query(bounded(DELETE_EXPIRED))
  },
})
