import type { Queue } from "pg-boss"

export const PGBOSS_SCHEMA = "pgboss"

export const QUEUES = {
  contactNotify: "contact.notify",
  contactNotifyDead: "contact.notify.dead",
  contactErase: "contact.erase",
  contactEraseDead: "contact.erase.dead",
  operationsPurge: "operations.purge",
} as const

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES]

type QueueDefinition = Omit<Queue, "name"> & { name: QueueName }

// Dead letter queues come first: pg-boss requires them to exist before they are referenced.
export const QUEUE_DEFINITIONS: readonly QueueDefinition[] = [
  { name: QUEUES.contactNotifyDead, policy: "standard", retryLimit: 0 },
  {
    name: QUEUES.contactNotify,
    policy: "standard",
    retryLimit: 5,
    retryDelay: 5,
    retryBackoff: true,
    deadLetter: QUEUES.contactNotifyDead,
  },
  { name: QUEUES.contactEraseDead, policy: "standard", retryLimit: 0 },
  {
    name: QUEUES.contactErase,
    policy: "standard",
    retryLimit: 3,
    retryDelay: 5,
    retryBackoff: true,
    deadLetter: QUEUES.contactEraseDead,
  },
  { name: QUEUES.operationsPurge, policy: "standard", retryLimit: 1 },
]

export const SCHEDULES = [{ name: QUEUES.operationsPurge, cron: "0 * * * *" }] as const
