import { actorKey, type Actor, type Locale } from "@portfolio/shared-kernel"

export type Role = "owner" | "admin"

export type AccessGrant = {
  organizationId: string
  id: string
  userId: string
  role: Role
  locales: Locale[] | "all"
  expiresAt: Date | null
  revokedAt: Date | null
}

export type AccessAction =
  | "contact-message.submit"
  | "contact-message.read"
  | "contact-message.erase"
  | "operation.read"

export type AccessResource =
  | {
      type: "contact-message"
      organizationId: string
      id?: string
      locale?: Locale
      state?: "active" | "erased"
    }
  | { type: "operation"; organizationId: string; id: string; actorKey: string }

export type DenyReason =
  | "unauthenticated"
  | "no_grant"
  | "grant_revoked"
  | "grant_expired"
  | "locale_not_granted"
  | "organization_mismatch"
  | "not_owner"
  | "invalid_state"

export type AccessRequest = {
  organizationId: string
  actor: Actor
  action: AccessAction
  resource: AccessResource
}

export type AccessDecision =
  | { allowed: true; grantId: string | null }
  | { allowed: false; reason: DenyReason }

const deny = (reason: DenyReason): AccessDecision => ({ allowed: false, reason })

const isActive = (grant: AccessGrant, now: Date) =>
  grant.revokedAt === null && (grant.expiresAt === null || grant.expiresAt > now)

// Picks the active grant, or explains why none is active.
const activeGrant = (grants: AccessGrant[], now: Date): AccessGrant | DenyReason => {
  const active = grants.find((grant) => isActive(grant, now))
  if (active) return active
  if (grants.some((grant) => grant.revokedAt !== null)) return "grant_revoked"
  if (grants.length > 0) return "grant_expired"
  return "no_grant"
}

const coversLocale = (grant: AccessGrant, locale: Locale | undefined) =>
  grant.role === "owner" ||
  grant.locales === "all" ||
  locale === undefined ||
  grant.locales.includes(locale)

// Pure decision (Spec 003, policy matrix). Deny by default; membership alone grants nothing.
export const decide = (
  request: AccessRequest,
  grants: AccessGrant[],
  now: Date
): AccessDecision => {
  const { organizationId, actor, action, resource } = request
  if (resource.organizationId !== organizationId) return deny("organization_mismatch")
  if (action === "contact-message.submit") {
    return resource.type === "contact-message"
      ? { allowed: true, grantId: null }
      : deny("invalid_state")
  }
  if (actor.type !== "user")
    return deny(actor.type === "anonymous" ? "unauthenticated" : "no_grant")

  const ownGrants = grants.filter(
    (grant) => grant.organizationId === organizationId && grant.userId === actor.userId
  )
  const grant = activeGrant(ownGrants, now)
  if (typeof grant === "string") return deny(grant)

  switch (action) {
    case "contact-message.read":
    case "contact-message.erase": {
      if (resource.type !== "contact-message") return deny("invalid_state")
      if (action === "contact-message.read" && resource.state === "erased")
        return deny("invalid_state")
      if (!coversLocale(grant, resource.locale)) return deny("locale_not_granted")
      return { allowed: true, grantId: grant.id }
    }
    case "operation.read": {
      if (resource.type !== "operation") return deny("invalid_state")
      if (resource.actorKey !== actorKey(actor)) return deny("not_owner")
      return { allowed: true, grantId: grant.id }
    }
  }
}
