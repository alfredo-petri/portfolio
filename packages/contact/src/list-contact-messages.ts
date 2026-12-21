import type { DenyReason } from "@portfolio/access"
import { LOCALES, actorKey, type Actor, type Clock, type Locale } from "@portfolio/shared-kernel"

import type { ContactMessageView, ContactReadUnitOfWork, ListCursor } from "./ports.ts"

export const READ_ACTION = "contact-message.read"
export const DEFAULT_PAGE_SIZE = 20
export const MAX_PAGE_SIZE = 50

export type ListContactMessagesQuery = {
  organizationId: string
  actor: Actor
  limit: number
  after: ListCursor | null
  traceId: string | null
}

export type ListContactMessagesResult =
  | { kind: "listed"; items: ContactMessageView[]; next: ListCursor | null }
  | { kind: "denied"; reason: DenyReason }

// Lists messages of the locales the actor may read; the decision and the read share a transaction.
export const listContactMessages =
  ({ unitOfWork, clock }: { unitOfWork: ContactReadUnitOfWork; clock: Clock }) =>
  (query: ListContactMessagesQuery): Promise<ListContactMessagesResult> =>
    unitOfWork.run(async ({ access, messages, audit }) => {
      const allowed: Locale[] = []
      let reason: DenyReason | null = null
      for (const locale of LOCALES) {
        const decision = await access.authorize({
          organizationId: query.organizationId,
          actor: query.actor,
          action: READ_ACTION,
          resource: { type: "contact-message", organizationId: query.organizationId, locale },
        })
        if (decision.allowed) allowed.push(locale)
        else if (reason === null || reason === "locale_not_granted") reason = decision.reason
      }

      await audit.record({
        organizationId: query.organizationId,
        actorKey: actorKey(query.actor),
        action: READ_ACTION,
        resourceType: "contact-message",
        resourceId: null,
        decision: allowed.length > 0 ? "allowed" : "denied",
        reason: allowed.length > 0 ? null : reason,
        operationId: null,
        traceId: query.traceId,
        occurredAt: clock.now(),
      })
      if (allowed.length === 0) return { kind: "denied", reason: reason ?? "no_grant" }

      const page = await messages.listVisible(query.organizationId, allowed, {
        limit: query.limit,
        after: query.after,
      })
      return { kind: "listed", ...page }
    })
