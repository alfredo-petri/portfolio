import type { QueueName } from "@portfolio/db"
import type { TestDatabase } from "@portfolio/db/testing/vitest"

// Makes the database refuse the transaction right after pg-boss stored a job of this queue, so the
// production code is exercised without any hook of its own.
export const failAfterEnqueue = async (database: TestDatabase, queue: QueueName): Promise<void> => {
  await database.pool.query(`
    create function public.fail_after_enqueue() returns trigger language plpgsql as
    $$ begin raise exception 'failure after enqueue'; end $$;
    create trigger fail_after_enqueue after insert on pgboss.job
      for each row when (new.name = '${queue}') execute function public.fail_after_enqueue();
  `)
}
