import type { Clock } from "@portfolio/shared-kernel"

import { decide, type AccessDecision, type AccessGrant, type AccessRequest } from "./policy.ts"

export type GrantReader = {
  // Implementations read inside the effect transaction and lock the rows (Spec 003, I7).
  findForUser: (organizationId: string, userId: string) => Promise<AccessGrant[]>
}

export type AccessPolicy = { authorize: (request: AccessRequest) => Promise<AccessDecision> }

export const createAccessPolicy = (grants: GrantReader, clock: Clock): AccessPolicy => ({
  authorize: async (request) => {
    const found =
      request.actor.type === "user"
        ? await grants.findForUser(request.organizationId, request.actor.userId)
        : []
    return decide(request, found, clock.now())
  },
})
