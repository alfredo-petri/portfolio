import pg from "pg"

import { toUtcTimestamp, type Clock } from "./clock.ts"

export type Queryable = {
  query<Row extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: Row[] }>
}

const quoteIdentifier = (value: string): string => `"${value.replaceAll('"', '""')}"`

export const readTableCounts = async (queryable: Queryable): Promise<Record<string, string>> => {
  const { rows } = await queryable.query<{ schemaname: string; tablename: string }>(
    `select schemaname, tablename
       from pg_catalog.pg_tables
      where schemaname in ('app', 'auth', 'pgboss')
        and (schemaname, tablename) <> ('app', 'contact_rate_limit')
      order by schemaname, tablename`
  )
  const counts: Record<string, string> = {}
  for (const { schemaname, tablename } of rows) {
    const { rows: counted } = await queryable.query<{ total: string }>(
      `select count(*)::text as total from ${quoteIdentifier(schemaname)}.${quoteIdentifier(tablename)}`
    )
    counts[`${schemaname}.${tablename}`] = counted[0]?.total ?? "0"
  }
  return counts
}

export const readMigrationsHash = async (queryable: Queryable): Promise<string> => {
  const { rows: existing } = await queryable.query<{ exists: boolean }>(
    "select to_regclass('drizzle.__drizzle_migrations') is not null as exists"
  )
  if (existing[0]?.exists !== true) return "d41d8cd98f00b204e9800998ecf8427e"
  const { rows } = await queryable.query<{ hash: string | null }>(
    "select coalesce(md5(string_agg(hash, ',' order by id)), md5('')) as hash from drizzle.__drizzle_migrations"
  )
  const hash = rows[0]?.hash
  if (typeof hash !== "string" || !/^[0-9a-f]{32}$/.test(hash)) {
    throw new Error("migration hash is unavailable")
  }
  return hash
}

export const readErasureSequence = async (
  queryable: Queryable
): Promise<{ exists: boolean; sequence: string }> => {
  const { rows } = await queryable.query<{ exists: boolean }>(
    "select to_regclass('app.erasure_registry') is not null as exists"
  )
  const exists = rows[0]?.exists === true
  if (!exists) return { exists: false, sequence: "0" }
  const { rows: sequenceRows } = await queryable.query<{ sequence: string }>(
    "select coalesce(max(sequence), 0)::text as sequence from app.erasure_registry"
  )
  return { exists: true, sequence: sequenceRows[0]?.sequence ?? "0" }
}

// A first deploy on a provably empty database skips only the pre-migration backup (Spec 004, 6.1).
// An empty drizzle migration table left by an interrupted first migration is still empty.
export const detectEmptyDatabase = async (queryable: Queryable): Promise<boolean> => {
  const { rows } = await queryable.query<{
    relations: string
    functions: string
  }>(
    `select
       (select count(*)::text
          from pg_catalog.pg_class c
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
         where n.nspname in ('app', 'auth', 'pgboss', 'public')
           and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')) as relations,
       (select count(*)::text
          from pg_catalog.pg_proc p
          join pg_catalog.pg_namespace n on n.oid = p.pronamespace
         where n.nspname in ('app', 'auth', 'pgboss', 'public')) as functions`
  )
  if (rows[0]?.relations !== "0" || rows[0]?.functions !== "0") return false
  const { rows: migrations } = await queryable.query<{ exists: boolean }>(
    `select exists(
       select 1
         from pg_catalog.pg_class c
         join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'drizzle' and c.relname = '__drizzle_migrations' and c.relkind = 'r'
     ) as exists`
  )
  if (migrations[0]?.exists !== true) return true
  try {
    const { rows: recorded } = await queryable.query<{ present: boolean }>(
      "select exists(select 1 from drizzle.__drizzle_migrations) as present"
    )
    return recorded[0]?.present !== true
  } catch (error) {
    if ((error as { code?: string }).code === "42501") {
      throw new Error("migration registry is unreadable; lack of proof of an empty database")
    }
    throw error
  }
}

export type SnapshotSession = {
  snapshotId: string
  snapshotAt: Date
  counts: Record<string, string>
  migrationsHash: string
  erasureSequence: string
  hasErasureRegistry: boolean
  client: pg.Client
  commit(): Promise<void>
  rollback(): Promise<void>
}

export type OpenSnapshotOptions = {
  connectionString: string
  clock: Clock
  connectTimeoutMs?: number
}

// Keeps the REPEATABLE READ transaction open while pg_dump copies the exported snapshot. All
// baseline values read here belong to the same snapshot; snapshotAt comes from the injected clock
// (PostgresClock in production, a controlled clock in the restoration drills).
export const openSnapshot = async ({
  connectionString,
  clock,
  connectTimeoutMs = 5_000,
}: OpenSnapshotOptions): Promise<SnapshotSession> => {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: connectTimeoutMs })
  client.on("error", () => undefined)
  await client.connect()
  let finished = false
  const finish = async (statement: "commit" | "rollback"): Promise<void> => {
    if (finished) return
    finished = true
    try {
      await client.query(statement)
    } finally {
      await client.end().catch(() => undefined)
    }
  }
  try {
    await client.query("begin transaction isolation level repeatable read read only")
    const { rows } = await client.query<{ snapshot: string }>(
      "select pg_export_snapshot() as snapshot"
    )
    const snapshotId = rows[0]?.snapshot
    if (!snapshotId) throw new Error("PostgreSQL returned no snapshot identifier")
    const snapshotAt = await clock.now()
    const counts = await readTableCounts(client)
    const migrationsHash = await readMigrationsHash(client)
    const { exists, sequence } = await readErasureSequence(client)
    return {
      snapshotId,
      snapshotAt,
      counts,
      migrationsHash,
      erasureSequence: sequence,
      hasErasureRegistry: exists,
      client,
      commit: () => finish("commit"),
      rollback: () => finish("rollback"),
    }
  } catch (error) {
    finished = true
    await client.query("rollback").catch(() => undefined)
    await client.end().catch(() => undefined)
    if ((error as { code?: string }).code === "42501") {
      throw new Error("backup login lacks access to existing objects; re-run db:provision-roles")
    }
    throw error
  }
}

export const snapshotTimestamp = (snapshot: SnapshotSession): string =>
  toUtcTimestamp(snapshot.snapshotAt)
