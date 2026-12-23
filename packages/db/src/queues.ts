import type { Queue } from "pg-boss"

import { QUEUES, type QueueName } from "@portfolio/shared-kernel"

export { QUEUES, type QueueName }

export const PGBOSS_SCHEMA = "pgboss"
// Internal pg-boss scheduling queue. The migration installs it; workers may only reuse it.
export const PGBOSS_SEND_IT_QUEUE = "__pgboss__send-it"

type QueueDefinition = Omit<Queue, "name"> & { name: QueueName }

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
  { name: QUEUES.contactEraseDead, policy: "standard", retryLimit: 0 },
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
