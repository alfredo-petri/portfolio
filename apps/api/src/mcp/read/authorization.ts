import {
  createAccessPolicy,
  decide,
  type AccessDecision,
  type AccessGrant,
  type AccessPolicy,
  type AccessRequest,
  type GrantReader,
} from "@portfolio/access"
import { canonicalUuid, type Clock } from "@portfolio/shared-kernel"

// What the holder consented to for one client (Spec 007, section 3). It never grants a business
// permission: it only narrows the ones that the holder has now.
export type McpAuthorization = {
  // Stable and internal. A new consent has another one, even for the same holder and client.
  id: string
  organizationId: string
  userId: string
  clientId: string
  // The exact OAuth resource, which is also the audience of the token.
  resource: string
  scopes: readonly string[]
  expiresAt: Date
  revokedAt: Date | null
}

// Verified by the server before discovery or a call. The reference alone may resolve to another link.
export type McpIdentity = Pick<McpAuthorization, "id" | "organizationId" | "userId" | "clientId">

export type McpAuthorizationReader = {
  // Takes the opaque reference that the transport resolved, never the credential. Implementations
  // read and lock the rows in the decision's transaction. Once an authenticated withdrawal has
  // been admitted, new acquisitions return null without waiting, just like a revoked link.
  // Existing holders keep their locks, and withdrawal is only confirmed after they finish and
  // invalidation completes. An unauthenticated request never closes admission.
  // Also null for an unknown reference, an ended session or a disabled client.
  find: (reference: string) => Promise<McpAuthorization | null>
}

export type McpBoundary = { organizationId: string; resource: string }

export type LostAuthority = "unauthenticated" | "tool-unavailable" | "forbidden"

// Thrown inside a transaction, it also undoes what the transaction wrote.
export class AuthorityLostError extends Error {
  readonly lost: LostAuthority

  constructor(lost: LostAuthority) {
    super(lost)
    this.lost = lost
  }
}

export type Authority = {
  authorization: McpAuthorization
  access: AccessPolicy
  expiresAt: number
  // Project the last grant snapshot using only the time at the public return.
  snapshotGrants: () => (now: Date) => boolean
  // The grant that P2 chose in the last decision of `access`, which does not depend on the order of
  // the rows. It stays the same after that grant expired. Without one, the authority is lost.
  allowedBy: () => string
  assertAuthorized: () => void
  // Checks an awaited pre-decision step under the link lock, without replacing a port failure.
  checkWait: <T>(work: () => Promise<T>) => Promise<T>
  // Also asks the policy again about its last request, and returns the grant that it chooses now:
  // another one may be left. Only the time can have changed: the rows were locked until the commit.
  stillAllowedBy: () => string
}

type ObserveUnauthenticated = (refusal?: AuthorityLostError) => void

type AuthorityQuery = {
  reference: string
  identity: McpIdentity
  boundary: McpBoundary
  clock: Clock
  // The observation survives rollback. Only a refusal produced here carries its error.
  onUnauthenticated?: ObserveUnauthenticated
  assertInTime?: () => void
}

const canonical = (id: string): string => canonicalUuid(id) ?? id

const isSameIdentity = (left: McpIdentity, right: McpIdentity): boolean =>
  canonical(left.id) === canonical(right.id) &&
  canonical(left.organizationId) === canonical(right.organizationId) &&
  left.userId === right.userId &&
  left.clientId === right.clientId

const grantOf = (decision: AccessDecision | undefined): string => {
  if (!decision?.allowed || decision.grantId === null) throw new AuthorityLostError("forbidden")
  return decision.grantId
}

const isCurrent = (authorization: McpAuthorization, boundary: McpBoundary, now: Date): boolean =>
  authorization.revokedAt === null &&
  authorization.expiresAt > now &&
  authorization.resource === boundary.resource &&
  canonical(authorization.organizationId) === canonical(boundary.organizationId)

const unauthenticated = (observe?: ObserveUnauthenticated): never => {
  const refusal = new AuthorityLostError("unauthenticated")
  observe?.(refusal)
  throw refusal
}

// The access policy of P2 with the authorization in front of it. The policy may wait for the grants,
// so the deadline of the authorization is checked again after it.
export const readAuthority = async (
  ports: { authorizations: McpAuthorizationReader; grants: GrantReader },
  { reference, identity, boundary, clock, onUnauthenticated, assertInTime }: AuthorityQuery
): Promise<Authority> => {
  assertInTime?.()
  const row = await ports.authorizations.find(reference)
  assertInTime?.()
  if (!row || !isSameIdentity(row, identity)) {
    return unauthenticated(onUnauthenticated)
  }
  const authorization: McpAuthorization = {
    ...row,
    scopes: [...row.scopes],
    expiresAt: new Date(row.expiresAt.getTime()),
    revokedAt: row.revokedAt && new Date(row.revokedAt.getTime()),
  }
  const assertCurrent = (observe?: ObserveUnauthenticated) => {
    if (!isCurrent(authorization, boundary, clock.now())) {
      unauthenticated(observe)
    }
  }
  const assertAuthorized = () => assertCurrent(onUnauthenticated)
  assertAuthorized()

  const checkWait = async <T>(work: () => Promise<T>): Promise<T> => {
    let value: T
    try {
      value = await work()
    } catch (error) {
      // The loss informs the answer, but the port failure still determines the transaction outcome.
      if (onUnauthenticated && !isCurrent(authorization, boundary, clock.now())) onUnauthenticated()
      throw error
    }
    assertAuthorized()
    return value
  }

  let last: { request: AccessRequest; grants: AccessGrant[]; decision: AccessDecision } | undefined
  return {
    authorization,
    expiresAt: authorization.expiresAt.getTime(),
    access: {
      authorize: async (request) => {
        let grants: AccessGrant[] = []
        const policy = createAccessPolicy(
          {
            findForUser: async (organizationId, userId) => {
              assertInTime?.()
              const rows = await ports.grants.findForUser(organizationId, userId)
              assertInTime?.()
              // Keep the same values for the decision and later time checks, even after commit.
              grants = rows.map((grant) => ({
                ...grant,
                locales: grant.locales === "all" ? "all" : [...grant.locales],
                expiresAt: grant.expiresAt && new Date(grant.expiresAt.getTime()),
                revokedAt: grant.revokedAt && new Date(grant.revokedAt.getTime()),
              }))
              return grants
            },
          },
          clock
        )
        const decision = await checkWait(() => policy.authorize(request))
        last = { request, grants, decision }
        return decision
      },
    },
    snapshotGrants: () => {
      if (!last) return () => false
      const { request, grants } = last
      return (now) => decide(request, grants, now).allowed
    },
    allowedBy: () => grantOf(last?.decision),
    assertAuthorized,
    checkWait,
    stillAllowedBy: () => {
      // This check can run after commit, outside the observation of the read under lock.
      assertCurrent()
      return grantOf(last && decide(last.request, last.grants, clock.now()))
    },
  }
}
