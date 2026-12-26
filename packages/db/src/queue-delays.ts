import type pg from "pg"

import { PGBOSS_SCHEMA, QUEUE_DEFINITIONS, type QueueName } from "./queues.ts"

export type QueueDelay = { queue: QueueName; seconds: number }

// Dead letter queues have no consumer: their jobs stay ready until the retention removes them.
const CONSUMED_QUEUES = QUEUE_DEFINITIONS.filter(
  ({ name }) => !QUEUE_DEFINITIONS.some(({ deadLetter }) => deadLetter === name)
).map(({ name }) => name)

// Age of the oldest job ready to run per consumed queue; 0 when none is ready. pg-boss only measures
// it with `persistQueueStats`, which would make the worker create daily partitions, a privilege its
// role does not have, and write one row per queue and minute. This is one read through job_i11, whose
// predicate the filter repeats, so it only visits the jobs that are waiting.
export const readReadyQueueDelays = async (
  client: Pick<pg.Pool, "query">
): Promise<QueueDelay[]> => {
  const { rows } = await client.query<QueueDelay>(
    `select q.name as queue, coalesce(oldest.seconds, 0)::int as seconds
       from unnest($1::text[]) as q(name)
       left join lateral (
         select extract(epoch from ${PGBOSS_SCHEMA}.job_now() - min(greatest(j.created_on, j.start_after))) as seconds
           from ${PGBOSS_SCHEMA}.job j
          where j.name = q.name and j.state < 'active' and not j.blocked
            and j.start_after <= ${PGBOSS_SCHEMA}.job_now()
       ) oldest on true`,
    [CONSUMED_QUEUES]
  )
  return rows
}
