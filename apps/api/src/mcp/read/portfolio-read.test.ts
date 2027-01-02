import { describe, expect, it } from "vitest"

import type { AccessGrant } from "@portfolio/access"

import {
  HOLDER_IDENTITY,
  LATER,
  NOW,
  OPERATION,
  ORGANIZATION,
  OTHER_GRANT,
  OTHER_ORGANIZATION,
  REFERENCE,
  TOOL,
  grantOf,
  operationOf,
  setupMcpRead as setup,
  type Step,
} from "../../../test/mcp-read.ts"
import type { McpAuthorization, McpIdentity } from "./authorization.ts"
import type { McpToolList, McpToolResult } from "./portfolio-read.ts"

const MISSING = "0190d5a0-0000-7000-8000-000000000012"
const MUCH_LATER = new Date("2026-12-31T13:00:00Z")
const UNAUTHENTICATED: McpToolResult = { kind: "unauthenticated" }
const FORBIDDEN: McpToolResult = { kind: "failed", code: "forbidden" }
const OTHER_AUTHORIZATION = "0190d5a0-0000-7000-8000-000000000042"

const OTHER_HOLDER: McpIdentity = {
  ...HOLDER_IDENTITY,
  id: OTHER_AUTHORIZATION,
  userId: "someone-else",
  clientId: "client-2",
}

describe("portfolio_read_contact_operation (Spec 007, P6a)", () => {
  it("reads for its holder until only the MCP authorization is withdrawn, and the session goes on", async () => {
    const { state, list, call, readAsAdministrator } = setup()

    const listed = await list()
    expect(listed.kind === "listed" && listed.tools.map((tool) => tool.name)).toEqual([TOOL])
    expect(await call()).toEqual({
      kind: "succeeded",
      output: {
        id: OPERATION,
        action: "contact-message.erase",
        status: "pending",
        completedAt: null,
      },
    })

    state.authorization.revokedAt = NOW

    expect(await call()).toEqual({ kind: "unauthenticated" })
    expect((await readAsAdministrator()).kind).toBe("found")
  })

  it.each<[string, Partial<McpAuthorization>]>([
    ["expired at this instant", { expiresAt: NOW }],
    ["withdrawn", { revokedAt: NOW }],
    ["issued for another resource", { resource: "https://portfolio.example.com/mcp/morpheus" }],
    ["of another organization", { organizationId: OTHER_ORGANIZATION }],
  ])("refuses an authorization %s before looking for anything", async (_label, change) => {
    const { state, list, call } = setup()
    state.operations.set(OTHER_ORGANIZATION, [operationOf("holder")])
    state.grants.push(grantOf("holder", { organizationId: OTHER_ORGANIZATION }))
    Object.assign(state.authorization, change)

    expect(await list()).toEqual({ kind: "unauthenticated" })
    expect(await call()).toEqual({ kind: "unauthenticated" })
    expect(state.lookups).toBe(0)
  })

  it("refuses an unknown reference", async () => {
    const { list, call } = setup()

    expect(await list("authorization-2")).toEqual({ kind: "unauthenticated" })
    expect(await call({ reference: "authorization-2" })).toEqual({ kind: "unauthenticated" })
  })

  describe.each(["listTools", "callTool"] as const)("first acquisition of %s", (method) => {
    const requestFor = (identity: McpIdentity) => ({
      reference: REFERENCE,
      identity,
      startedAt: 0,
      name: TOOL,
      arguments: { operationId: OPERATION },
      traceId: null,
    })
    const acquire = (
      { mcp }: ReturnType<typeof setup>,
      request: ReturnType<typeof requestFor>
    ): Promise<McpToolList | McpToolResult> => mcp[method](request)
    const expectNoRead = ({ state }: ReturnType<typeof setup>) => {
      expect(state.lookups).toBe(0)
      expect(state.attempts.size).toBe(0)
      expect(state.audit).toEqual([])
    }

    it.each<[string, Partial<McpIdentity>, Partial<McpIdentity>]>([
      ["authorization", { id: OTHER_AUTHORIZATION }, {}],
      ["organization", {}, { organizationId: OTHER_ORGANIZATION }],
      ["holder", { userId: OTHER_HOLDER.userId }, {}],
      ["client", { clientId: OTHER_HOLDER.clientId }, {}],
      ["whole link", OTHER_HOLDER, {}],
    ])("refuses a mismatch of the %s", async (_label, row, trusted) => {
      const harness = setup()
      const { state } = harness
      const userId = row.userId ?? HOLDER_IDENTITY.userId
      state.grants = [grantOf(userId)]
      state.operations.set(ORGANIZATION, [operationOf(userId)])
      state.on["authorization:1"] = () => {
        Object.assign(state.authorization, row)
      }

      const request = requestFor({ ...HOLDER_IDENTITY, ...trusted })
      expect(await harness.settle(acquire(harness, request))).toEqual(UNAUTHENTICATED)
      expectNoRead(harness)
      expect(state.trail).not.toContain("grants:1")
    })

    it.each([499, 500, 501])("refuses an absent identity after %i ms in transport", async (elapsed) => {
      const harness = setup()
      const request = { ...requestFor(HOLDER_IDENTITY), identity: undefined, startedAt: -elapsed }
      // Exercise the runtime boundary without a typed caller.
      const unverified = request as unknown as ReturnType<typeof requestFor>
      const result = await harness.settle(acquire(harness, unverified))
      expect(result).toEqual(
        elapsed < 500 ? UNAUTHENTICATED : { kind: "failed", code: "unavailable" }
      )
      expectNoRead(harness)
      expect(harness.state.trail).toEqual([])
      expect(harness.state.budgets).toEqual([])
      expect(harness.state.alerts).toEqual([])
    })

    it("does not adopt another holder when the input changes during acquisition", async () => {
      const harness = setup()
      const { state } = harness
      const request = requestFor({ ...HOLDER_IDENTITY })
      state.on["authorization:1"] = async () => {
        await harness.sleep(10)
        Object.assign(request.identity, OTHER_HOLDER)
        Object.assign(state.authorization, OTHER_HOLDER)
        state.grants = [grantOf(OTHER_HOLDER.userId, { role: "owner" })]
        state.operations.set(ORGANIZATION, [operationOf(OTHER_HOLDER.userId)])
      }

      expect(await harness.settle(acquire(harness, request))).toEqual(UNAUTHENTICATED)
      expectNoRead(harness)
    })

    it("keeps the verified identity and reference through every wait", async () => {
      const harness = setup()
      const { state } = harness
      Object.assign(state.authorization, OTHER_HOLDER)
      state.grants = [grantOf(OTHER_HOLDER.userId, { role: "owner" })]
      state.operations.set(ORGANIZATION, [operationOf(OTHER_HOLDER.userId)])
      const request = requestFor({
        ...OTHER_HOLDER,
        id: OTHER_HOLDER.id.toUpperCase(),
        organizationId: ORGANIZATION.toUpperCase(),
      })
      state.on["connect:1"] = async () => {
        await harness.sleep(10)
        request.reference = "authorization-unknown"
        Object.assign(request.identity, HOLDER_IDENTITY)
      }

      const result = await harness.settle(acquire(harness, request))
      if (method === "listTools") {
        expect(result.kind === "listed" && result.tools.map(({ name }) => name)).toEqual([TOOL])
        expectNoRead(harness)
      } else {
        expect(result.kind).toBe("succeeded")
        expect(state.lookups).toBe(1)
        expect(state.audit.map(({ actorKey, decision }) => [actorKey, decision])).toEqual([
          [`user:${OTHER_HOLDER.userId}`, "allowed"],
        ])
        expect([...state.attempts.values()].map(({ attempt }) => attempt.authorizationId)).toEqual([
          OTHER_HOLDER.id,
        ])
      }
    })
  })

  it.each<[string, (state: ReturnType<typeof setup>["state"]) => void]>([
    ["its scope", (state) => Object.assign(state.authorization, { scopes: [] })],
    ["every grant", (state) => Object.assign(state, { grants: [] })],
    [
      "an active grant, without adding up what an expired and a revoked one allow",
      (state) =>
        Object.assign(state, {
          grants: [
            grantOf("holder", { role: "owner", locales: "all", expiresAt: NOW }),
            grantOf("holder", { role: "owner", locales: "all", revokedAt: NOW }),
          ],
        }),
    ],
  ])("hides the tool without %s, as if it did not exist", async (_label, remove) => {
    const { state, list, call } = setup()
    remove(state)

    expect(await list()).toEqual({ kind: "listed", tools: [] })
    expect(await call({})).toEqual({ kind: "tool-unavailable" })
    // Not even invalid arguments tell a hidden tool from an unknown one.
    expect(await call({ arguments: { other: true } })).toEqual({ kind: "tool-unavailable" })
    expect(await call({ name: "unknown", arguments: { other: true } })).toEqual({
      kind: "tool-unavailable",
    })
    expect(state.lookups).toBe(0)
  })

  it.each<[string, AccessGrant]>([
    ["owner", grantOf("holder", { role: "owner", locales: [] })],
    ["admin", grantOf("holder", { role: "admin", locales: [] })],
  ])("reads as %s without any language", async (_role, grant) => {
    const { state, call } = setup()
    state.grants = [grant]
    // A denied erasure is a successful read.
    state.operations.set(ORGANIZATION, [
      operationOf("holder", { status: "denied", completedAt: NOW }),
    ])

    expect(await call()).toEqual({
      kind: "succeeded",
      output: {
        id: OPERATION,
        action: "contact-message.erase",
        status: "denied",
        completedAt: "2026-12-31T12:00:00.000Z",
      },
    })
    expect(state.audit.map(({ decision, resourceId }) => [decision, resourceId])).toEqual([
      ["allowed", OPERATION],
    ])
  })

  it("answers the same for a missing operation, another holder's and another organization's", async () => {
    const missing = setup()
    const notFound = { kind: "failed", code: "not_found" }
    expect(await missing.call({ arguments: { operationId: MISSING } })).toEqual(notFound)
    expect(missing.state.audit).toEqual([])

    const elsewhere = setup()
    elsewhere.state.operations = new Map([[OTHER_ORGANIZATION, [operationOf("holder")]]])
    expect(await elsewhere.call()).toEqual(notFound)
    expect(elsewhere.state.audit).toEqual([])

    const another = setup()
    another.state.operations.set(ORGANIZATION, [operationOf("someone-else")])
    expect(await another.call()).toEqual(notFound)
    expect(another.state.audit.map(({ actorKey, reason }) => [actorKey, reason])).toEqual([
      ["user:holder", "not_owner"],
    ])
  })

  it("reads only its own organization when another one has the same ID (Spec 007, C02)", async () => {
    const elsewhere = operationOf("holder", { status: "succeeded", completedAt: NOW })
    for (const [own, kind, entry] of [
      [operationOf("holder"), "succeeded", ["allowed", null]],
      // What the holder owns elsewhere does not open another holder's operation here.
      [operationOf("someone-else"), "failed", ["denied", "not_owner"]],
    ] as const) {
      const { state, call } = setup()
      state.grants.push(grantOf("holder", { id: OTHER_GRANT, organizationId: OTHER_ORGANIZATION }))
      state.operations = new Map([
        [OTHER_ORGANIZATION, [elsewhere]],
        [ORGANIZATION, [own]],
      ])

      const result = await call()
      expect(result.kind).toBe(kind)
      if (result.kind === "succeeded") {
        expect(result.output).toEqual({
          id: OPERATION,
          action: "contact-message.erase",
          status: "pending",
          completedAt: null,
        })
      } else expect(result).toEqual({ kind: "failed", code: "not_found" })
      expect(
        state.audit.map(({ organizationId, resourceId, decision, reason }) => [
          organizationId,
          resourceId,
          decision,
          reason,
        ])
      ).toEqual([[ORGANIZATION, OPERATION, ...entry]])
      const organizations = [...state.attempts.values()].map((row) => row.attempt.organizationId)
      expect(organizations).toEqual([ORGANIZATION])
      expect(state.lookups).toBe(1)
    }
  })

  it("does not project an operation of the holder that is not an erasure", async () => {
    const { state, call } = setup()
    state.operations.set(ORGANIZATION, [operationOf("holder", { action: "project.publish" })])

    expect(await call()).toEqual({ kind: "failed", code: "not_found" })
  })

  it.each<[string, unknown]>([
    ["missing arguments", undefined],
    ["an ID that is not a UUID", { operationId: "1" }],
    ["an organization", { operationId: OPERATION, organizationId: OTHER_ORGANIZATION }],
    ["an actor", { operationId: OPERATION, actor: { type: "user", userId: "someone-else" } }],
  ])("refuses %s as input without looking for anything", async (_label, input) => {
    const { state, call } = setup()

    expect(await call({ arguments: input })).toEqual({ kind: "invalid-arguments" })
    expect(state.lookups).toBe(0)
  })

  it("names the same operation in both audits, whatever the case of its ID", async () => {
    const answers = []
    for (const operationId of [OPERATION, OPERATION.toUpperCase()]) {
      const { state, call } = setup()
      answers.push(await call({ arguments: { operationId } }))
      expect(state.audit.map(({ resourceId }) => resourceId)).toEqual([OPERATION])
      const requested = [...state.attempts.values()].map((row) => row.attempt.requestedOperationId)
      expect(requested).toEqual([OPERATION])
    }
    expect(answers[0]?.kind).toBe("succeeded")
    expect(answers[1]).toEqual(answers[0])
  })

  it("decides again in the transaction of the read, after the tool was found", async () => {
    const withdrawn = setup()
    withdrawn.state.on["connect:2"] = () => {
      withdrawn.state.authorization.revokedAt = NOW
    }
    expect(await withdrawn.call()).toEqual({ kind: "unauthenticated" })
    expect(withdrawn.state.lookups).toBe(0)

    const narrowed = setup()
    narrowed.state.on["connect:2"] = () => {
      narrowed.state.authorization.scopes = []
    }
    expect(await narrowed.call()).toEqual({ kind: "tool-unavailable" })
    expect(narrowed.state.lookups).toBe(0)

    const ungranted = setup()
    ungranted.state.on["connect:2"] = () => {
      ungranted.state.grants = [grantOf("holder", { revokedAt: NOW })]
    }
    expect(await ungranted.call()).toEqual({ kind: "failed", code: "forbidden" })
    expect(ungranted.state.audit.map((entry) => entry.reason)).toEqual(["grant_revoked"])
  })

  // Everything else suits whoever the reference leads to: only the identity of the call is lost.
  it.each<[string, Partial<McpAuthorization>]>([
    ["holder", { userId: "someone-else" }],
    ["client", { clientId: "client-2" }],
    ["authorization", { id: OTHER_AUTHORIZATION }],
  ])("refuses a reference that leads to another %s after the admission", async (_label, change) => {
    const grants = [grantOf("holder"), grantOf("someone-else", { id: OTHER_GRANT })]

    const reading = setup()
    reading.state.grants = grants
    reading.state.operations.set(ORGANIZATION, [operationOf(change.userId ?? "holder")])
    reading.state.on["connect:2"] = () => {
      Object.assign(reading.state.authorization, change)
    }
    expect(await reading.call()).toEqual(UNAUTHENTICATED)
    expect(reading.state.lookups).toBe(0)
    expect(reading.state.audit).toEqual([])
    expect([...reading.state.attempts.values()].map((row) => row.state)).toEqual(["refused"])

    const confirming = setup()
    confirming.state.grants = grants
    confirming.state.on["connect:4"] = () => {
      Object.assign(confirming.state.authorization, change)
    }
    expect(await confirming.call()).toEqual(UNAUTHENTICATED)
    expect(confirming.state.lookups).toBe(1)
    expect([...confirming.state.attempts.values()].map((row) => row.release)).toEqual([
      { decision: "refused", reason: "unauthenticated" },
    ])
  })

  it("refuses an authorization that expired while the read waited for the grants", async () => {
    const { state, call } = setup()
    state.on["grants:2"] = () => {
      state.now = LATER
    }

    expect(await call()).toEqual({ kind: "unauthenticated" })
    expect(state.lookups).toBe(1)
    expect(state.audit).toEqual([])

    // Neither does it decide about the grants that it waited for.
    const denied = setup()
    denied.state.on["grants:2"] = () => {
      denied.state.now = LATER
      denied.state.grants = []
    }
    expect(await denied.call()).toEqual({ kind: "unauthenticated" })
    expect(denied.state.audit).toEqual([])
  })

  it.each<[string, "link" | "grant", `${Step}:${number}`, McpToolResult]>([
    ["authorization expires during the audit", "link", "audit:2", UNAUTHENTICATED],
    ["authorization expires during the commit", "link", "commit:2", UNAUTHENTICATED],
    ["authorization expires while the attempt ends", "link", "commit:3", UNAUTHENTICATED],
    ["grant expires during the audit", "grant", "audit:2", FORBIDDEN],
    ["grant expires during the commit", "grant", "commit:2", FORBIDDEN],
    ["grant expires while the attempt ends", "grant", "commit:3", FORBIDDEN],
  ])("does not deliver the state when the %s", async (_label, what, when, expected) => {
    const { state, call } = setup()
    if (what === "grant") {
      state.authorization.expiresAt = MUCH_LATER
      state.grants = [grantOf("holder", { expiresAt: LATER })]
    }
    state.on[when] = () => {
      state.now = LATER
    }

    expect(await call()).toEqual(expected)
    // P2 had decided by then: what is lost later only refuses the release.
    expect(state.audit.map(({ decision }) => decision)).toEqual(["allowed"])
    expect([...state.attempts.values()].map((row) => row.release?.decision)).toEqual(["refused"])
    // An attempt that already ended as completed only tells about its records.
    expect([...state.attempts.values()].map((row) => row.state)).toEqual([
      when === "commit:3" ? "completed" : "refused",
    ])
  })

  it.each<[string, (state: ReturnType<typeof setup>["state"]) => void, McpToolResult]>([
    [
      "the authorization is withdrawn",
      (state) => Object.assign(state.authorization, { revokedAt: NOW }),
      UNAUTHENTICATED,
    ],
    [
      "the authorization loses the scope",
      (state) => Object.assign(state.authorization, { scopes: [] }),
      { kind: "tool-unavailable" },
    ],
    [
      "the last grant is revoked",
      (state) => Object.assign(state, { grants: [grantOf("holder", { revokedAt: NOW })] }),
      FORBIDDEN,
    ],
  ])("does not deliver the state if %s while the attempt ends", async (_label, lose, expected) => {
    for (const when of ["finish:3", "commit:3", "confirmation:3"] as const) {
      const { state, call } = setup()
      state.on[when] = () => lose(state)

      expect(await call()).toEqual(expected)
      // Only the authority is asked for again.
      expect(state.lookups).toBe(1)
      expect(state.audit.length).toBe(1)
      expect([...state.attempts.values()].map((row) => row.state)).toEqual(["completed"])
    }
  })

  it("delivers the state when another grant is left after one is revoked", async () => {
    const { state, call } = setup()
    state.on["commit:3"] = () => {
      state.grants = [
        grantOf("holder", { revokedAt: NOW }),
        grantOf("holder", { id: OTHER_GRANT, role: "owner" }),
      ]
    }

    expect((await call()).kind).toBe("succeeded")
  })

  it("does not confirm a denial to an authorization withdrawn while the attempt ends", async () => {
    const { state, call } = setup()
    state.on["connect:2"] = () => {
      state.grants = [grantOf("holder", { revokedAt: NOW })]
    }
    state.on["commit:3"] = () => {
      state.authorization.revokedAt = NOW
    }

    expect(await call()).toEqual(UNAUTHENTICATED)
  })

  it("does not list a tool whose last grant expires during the commit", async () => {
    const expiring = grantOf("holder", { expiresAt: LATER })
    const other = grantOf("holder", { id: OTHER_GRANT })
    for (const [grants, names] of [
      [[expiring], []],
      [[expiring, other], [TOOL]],
    ] as const) {
      const { state, list } = setup()
      state.authorization.expiresAt = MUCH_LATER
      state.grants = [...grants]
      state.on["commit:1"] = () => {
        state.now = LATER
      }

      const listed = await list()
      expect(listed.kind === "listed" && listed.tools.map((tool) => tool.name)).toEqual(names)
    }
  })
})
