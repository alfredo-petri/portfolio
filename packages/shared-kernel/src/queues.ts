export const QUEUES = {
  contactNotify: "contact.notify",
  contactNotifyDead: "contact.notify.dead",
  contactErase: "contact.erase",
  contactEraseDead: "contact.erase.dead",
  operationsPurge: "operations.purge",
} as const

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES]
