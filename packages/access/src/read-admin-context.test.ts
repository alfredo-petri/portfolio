import { describe, expect, it } from "vitest"

import type { AuditEntry } from "@portfolio/shared-kernel"

import type { AccessGrant } from "./policy.ts"
import { readAdminContext } from "./read-admin-context.ts"

const ORG = "0190d5a0-0000-7000-8000-00000000000a"
const NOW = new Date("2026-12-31T12:00:00Z")
const BEFORE = new Date("2026-12-31T11:59:59.999Z")

const grant = (overrides: Partial<AccessGrant> = {}): AccessGrant => ({
  organizationId: ORG,
  id: "grant-1",
  userId: "user-1",
  role: "admin",
  locales: ["pt-BR"],
  expiresAt: null,
  revokedAt: null,
  ...overrides,
})

const harness = (grants: AccessGrant[], failing?: "grants" | "audit" | "commit") => {
  const steps: string[] = []
  const entries: AuditEntry[] = []
  const step = (name: "begin" | "grants" | "audit" | "commit") => {
    steps.push(name)
    if (name === failing) throw new Error(`${name} failed`)
  }
  const read = readAdminContext({
    unitOfWork: {
      run: async (work) => {
        step("begin")
        const result = await work({
          grants: {
            findForUser: async (organizationId, userId) => {
              step("grants")
              return grants.filter(
                (item) => item.organizationId === organizationId && item.userId === userId
              )
            },
          },
          audit: {
            record: async (entry) => {
              step("audit")
              entries.push(entry)
            },
          },
        })
        step("commit")
        return result
      },
    },
    clock: { now: () => NOW },
  })
  const run = () =>
    read({ organizationId: ORG, actor: { type: "user", userId: "user-1" }, traceId: "trace-1" })
  return { run, steps, entries }
}

const entry = (decision: "allowed" | "denied", reason: string | null) => ({
  organizationId: ORG,
  actorKey: "user:user-1",
  action: "admin-context.read",
  resourceType: "admin-context",
  resourceId: null,
  decision,
  reason,
  operationId: null,
  traceId: "trace-1",
  occurredAt: NOW,
})

describe("readAdminContext", () => {
  it("answers the capabilities and audits the read inside the same unit of work", async () => {
    const { run, steps, entries } = harness([grant()])

    expect(await run()).toEqual({
      kind: "found",
      capabilities: [
        { action: "contact-message.read", locales: ["pt-BR"] },
        { action: "contact-message.erase", locales: ["pt-BR"] },
        { action: "operation.read", locales: null },
      ],
    })
    expect(entries).toEqual([entry("allowed", null)])
    expect(steps).toEqual(["begin", "grants", "audit", "commit"])
  })

  it.each([
    ["no_grant", []],
    ["grant_revoked", [grant({ revokedAt: BEFORE })]],
    ["grant_expired", [grant({ expiresAt: NOW })]],
  ] as const)("denies and audits with the reason %s", async (reason, grants) => {
    const { run, entries } = harness([...grants])

    expect(await run()).toEqual({ kind: "denied" })
    expect(entries).toEqual([entry("denied", reason)])
  })

  it.each(["grants", "audit", "commit"] as const)(
    "gives no answer when the %s step fails",
    async (failing) => {
      const { run } = harness([grant()], failing)

      await expect(run()).rejects.toMatchObject({ message: `${failing} failed` })
    }
  )
})
