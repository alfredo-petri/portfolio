import { actorKey, canonicalUuid, type Actor, type Locale } from "@portfolio/shared-kernel"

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

const ROLE_RANK: Record<Role, number> = { owner: 2, admin: 1 }

// Deterministic authorizer: higher role first, then grant id. Never depends on row order.
const compareGrants = (left: AccessGrant, right: AccessGrant): number => {
  const byRole = ROLE_RANK[right.role] - ROLE_RANK[left.role]
  if (byRole !== 0) return byRole
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

const noActiveReason = (grants: AccessGrant[]): DenyReason => {
  if (grants.some((grant) => grant.revokedAt !== null)) return "grant_revoked"
  if (grants.length > 0) return "grant_expired"
  return "no_grant"
}

// Each grant authorizes on its own; attributes are never combined across grants.
const grantCoversLocale = (grant: AccessGrant, locale: Locale): boolean =>
  grant.role === "owner" || grant.locales === "all" || grant.locales.includes(locale)

// Pure decision (Spec 003, policy matrix). Deny by default; membership alone grants nothing.
export const decide = (
  request: AccessRequest,
  grants: AccessGrant[],
  now: Date
): AccessDecision => {
  const { actor, action, resource } = request
  const organizationId = canonicalUuid(request.organizationId) ?? request.organizationId
  const resourceOrganizationId = canonicalUuid(resource.organizationId) ?? resource.organizationId
  if (resourceOrganizationId !== organizationId) return deny("organization_mismatch")
  if (action === "contact-message.submit") {
    return resource.type === "contact-message"
      ? { allowed: true, grantId: null }
      : deny("invalid_state")
  }
  if (actor.type !== "user")
    return deny(actor.type === "anonymous" ? "unauthenticated" : "no_grant")

  const ownGrants = grants.filter(
    (grant) =>
      (canonicalUuid(grant.organizationId) ?? grant.organizationId) === organizationId &&
      grant.userId === actor.userId
  )
  const active = ownGrants.filter((grant) => isActive(grant, now)).sort(compareGrants)
  if (active.length === 0) return deny(noActiveReason(ownGrants))

  switch (action) {
    case "contact-message.read":
    case "contact-message.erase": {
      if (resource.type !== "contact-message") return deny("invalid_state")
      if (action === "contact-message.read" && resource.state === "erased")
        return deny("invalid_state")
      const locale = resource.locale
      if (locale === undefined) return deny("locale_not_granted")
      const authorizer = active.find((grant) => grantCoversLocale(grant, locale))
      if (!authorizer) return deny("locale_not_granted")
      return { allowed: true, grantId: authorizer.id }
    }
    case "operation.read": {
      if (resource.type !== "operation") return deny("invalid_state")
      if (resource.actorKey !== actorKey(actor)) return deny("not_owner")
      return { allowed: true, grantId: active[0]!.id }
    }
  }
}
