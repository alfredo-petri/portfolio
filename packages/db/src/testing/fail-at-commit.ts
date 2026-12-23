import type pg from "pg"

// Refuses, at COMMIT, every transaction that inserts a matching row into this table. All of its
// statements have already succeeded by then, so whatever it wrote through another connection stays
// behind and the test sees it. Returns a function that removes the failure.
export const failAtCommit = async (
  pool: pg.Pool,
  table: "app.operation" | "app.domain_event" | "app.contact_notification",
  condition = "true"
): Promise<() => Promise<void>> => {
  await pool.query(`
    create function public.fail_at_commit() returns trigger language plpgsql as
    $$ begin raise exception 'failure at commit'; end $$;
    create constraint trigger fail_at_commit after insert on ${table}
      deferrable initially deferred
      for each row when (${condition}) execute function public.fail_at_commit();
  `)
  return async () => {
    await pool.query(`drop trigger fail_at_commit on ${table}`)
  }
}
