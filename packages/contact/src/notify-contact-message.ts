import type { Clock } from "@portfolio/shared-kernel"

import type { ContactMessageRepository, ContactNotificationLog, ContactNotifier } from "./ports.ts"

export type NotifyContactMessageCommand = { organizationId: string; messageId: string }

export type NotifyContactMessageResult =
  | "notified"
  | "already-notified"
  | "skipped-erased"
  | "skipped-missing"

export type NotifyContactMessageDeps = {
  messages: Pick<ContactMessageRepository, "findCurrent">
  notifications: Pick<ContactNotificationLog, "exists">
  notifier: ContactNotifier
  // Persists the notification record; the worker binds it to the job completion transaction.
  // Revalidates the message state under a row lock and may skip recording an erased/missing message.
  record: (
    organizationId: string,
    messageId: string,
    at: Date
  ) => Promise<"recorded" | "already-recorded" | "skipped-erased" | "skipped-missing">
  clock: Clock
}

// Reads the current message instead of trusting the job payload (Spec 003, I4).
export const notifyContactMessage =
  ({ messages, notifications, notifier, record, clock }: NotifyContactMessageDeps) =>
  async ({
    organizationId,
    messageId,
  }: NotifyContactMessageCommand): Promise<NotifyContactMessageResult> => {
    const current = await messages.findCurrent(organizationId, messageId)
    if (!current) return "skipped-missing"
    if (current.state === "erased") return "skipped-erased"
    if (await notifications.exists(organizationId, messageId)) return "already-notified"

    await notifier.notify({ organizationId, messageId, locale: current.locale })
    const recorded = await record(organizationId, messageId, clock.now())
    if (recorded === "recorded") return "notified"
    if (recorded === "already-recorded") return "already-notified"
    return recorded
  }
