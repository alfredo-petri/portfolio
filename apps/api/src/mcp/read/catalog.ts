import { z } from "zod"

import type { AccessPolicy } from "@portfolio/access"
import { ERASE_ACTION, OPERATION_READ_ACTION } from "@portfolio/contact"
import { actorKey } from "@portfolio/shared-kernel"

import type { McpAuthorization } from "./authorization.ts"

// The record of the only tool of P6a (Spec 007, section 5). A tool without a record does not exist.
export const READ_CONTACT_OPERATION = {
  name: "portfolio_read_contact_operation",
  contract: 1,
  scope: "portfolio:operation:read",
  action: OPERATION_READ_ACTION,
  input: z.strictObject({ operationId: z.uuid() }),
  output: z.strictObject({
    id: z.uuid(),
    action: z.literal(ERASE_ACTION),
    status: z.enum(["pending", "succeeded", "denied", "failed"]),
    completedAt: z.iso.datetime().nullable(),
  }),
} as const

export type McpTool = typeof READ_CONTACT_OPERATION
export type ContactOperationOutput = z.infer<McpTool["output"]>

const CATALOG: readonly McpTool[] = [READ_CONTACT_OPERATION]

// Never looks for a record: it asks the policy whether the holder could read an operation of their
// own, which is all that `operation.read` allows.
export const visibleTools = async (
  { organizationId, userId, scopes }: McpAuthorization,
  access: AccessPolicy
): Promise<McpTool[]> => {
  const actor = { type: "user" as const, userId }
  const tools: McpTool[] = []
  for (const tool of CATALOG) {
    if (!scopes.includes(tool.scope)) continue
    const decision = await access.authorize({
      organizationId,
      actor,
      action: tool.action,
      resource: { type: "operation", organizationId, id: "", actorKey: actorKey(actor) },
    })
    if (decision.allowed) tools.push(tool)
  }
  return tools
}
