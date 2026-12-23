import type { Queue } from "pg-boss"

import { QUEUES, type QueueName } from "@portfolio/shared-kernel"

export { QUEUES, type QueueName }

export const PGBOSS_SCHEMA = "pgboss"

type QueueDefinition = Omit<Queue, "name"> & { name: QueueName }

// The dead letter is what tells an exhausted erasure, which waits for a decision, from one that lost
// its job, which is queued again. The default retention of 14 days would erase that difference.
const ERASURE_DEAD_LETTER_RETENTION_SECONDS = 10 * 365 * 24 * 60 * 60

// Dead letter queues come first: pg-boss requires them to exist before they are referenced.
// pg-boss `retryLimit` counts retries, so the total number of runs is `retryLimit + 1` (Spec 003).
export const QUEUE_DEFINITIONS: readonly QueueDefinition[] = [
  { name: QUEUES.contactNotifyDead, policy: "standard", retryLimit: 0 },
  {
    name: QUEUES.contactNotify,
    policy: "standard",
    retryLimit: 4,
    retryDelay: 5,
    retryBackoff: true,
    deadLetter: QUEUES.contactNotifyDead,
  },
  {
    name: QUEUES.contactEraseDead,
    policy: "standard",
    retryLimit: 0,
    retentionSeconds: ERASURE_DEAD_LETTER_RETENTION_SECONDS,
  },
  {
    name: QUEUES.contactErase,
    policy: "standard",
    retryLimit: 2,
    retryDelay: 5,
    retryBackoff: true,
    deadLetter: QUEUES.contactEraseDead,
  },
  { name: QUEUES.operationsPurge, policy: "standard", retryLimit: 1 },
]

export const SCHEDULES = [{ name: QUEUES.operationsPurge, cron: "0 * * * *" }] as const
