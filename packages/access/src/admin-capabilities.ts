import { LOCALES, actorKey, type Actor, type Locale } from "@portfolio/shared-kernel"

import { decide, type AccessDecision, type AccessGrant } from "./policy.ts"

export type AdminCapability =
  | { action: "contact-message.read" | "contact-message.erase"; locales: Locale[] }
  | { action: "operation.read"; locales: null }

const CONTACT_ACTIONS = ["contact-message.read", "contact-message.erase"] as const

type Subject = { organizationId: string; actor: Actor }

// `operation.read` has no locale and only reaches the actor's own operations, so ask about one.
// Every active grant allows it: when it is denied, the actor has no capability at all.
export const decideOwnOperation = (
  { organizationId, actor }: Subject,
  grants: AccessGrant[],
  now: Date
): AccessDecision => {
  const resource = {
    type: "operation" as const,
    organizationId,
    id: "",
    actorKey: actorKey(actor),
  }
  return decide({ organizationId, actor, action: "operation.read", resource }, grants, now)
}

// A hint for the interface, never an authorization: it asks `decide` what a use case would ask, and
// every operation is authorized again where it runs (Spec 006, P5a).
export const projectAdminCapabilities = (
  { organizationId, actor }: Subject,
  grants: AccessGrant[],
  now: Date
): AdminCapability[] => {
  const capabilities: AdminCapability[] = []
  for (const action of CONTACT_ACTIONS) {
    const locales = LOCALES.filter((locale) => {
      const resource = { type: "contact-message" as const, organizationId, locale }
      return decide({ organizationId, actor, action, resource }, grants, now).allowed
    })
    if (locales.length > 0) capabilities.push({ action, locales })
  }
  if (decideOwnOperation({ organizationId, actor }, grants, now).allowed) {
    capabilities.push({ action: "operation.read", locales: null })
  }
  return capabilities
}
