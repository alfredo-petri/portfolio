import { describe, expect, it } from "vitest"

import type { Actor } from "@portfolio/shared-kernel"

import { projectAdminCapabilities } from "./admin-capabilities.ts"
import type { AccessGrant } from "./policy.ts"

const ORG = "0190d5a0-0000-7000-8000-00000000000a"
const OTHER_ORG = "0190d5a0-0000-7000-8000-00000000000b"
const NOW = new Date("2026-12-31T12:00:00Z")
const BEFORE = new Date("2026-12-31T11:59:59.999Z")
const AFTER = new Date("2026-12-31T12:00:00.001Z")
const USER: Actor = { type: "user", userId: "user-1" }
const OTHER_USER: Actor = { type: "user", userId: "user-2" }

const contact = (...locales: ("en" | "pt-BR")[]) => [
  { action: "contact-message.read", locales },
  { action: "contact-message.erase", locales },
]
const OPERATION = { action: "operation.read", locales: null }
const capabilities = (...locales: ("en" | "pt-BR")[]) => [...contact(...locales), OPERATION]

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

const project = (grants: AccessGrant[], actor: Actor = USER, organizationId = ORG) =>
  projectAdminCapabilities({ organizationId, actor }, grants, NOW)

describe("projectAdminCapabilities", () => {
  it("gives a signed-in user without a grant no capability", () => {
    expect(project([])).toEqual([])
  })

  it("projects the P2 actions of an admin in pt-BR only", () => {
    expect(project([grant()])).toEqual(capabilities("pt-BR"))
  })

  it.each([
    ["an owner with a restricted list", [grant({ role: "owner", locales: ["pt-BR"] })]],
    ["an owner with an empty list", [grant({ role: "owner", locales: [] })]],
    ["an admin of all locales", [grant({ locales: "all" })]],
    [
      "the union of two admin grants",
      [grant({ id: "pt" }), grant({ id: "en", locales: ["en"] }), grant({ id: "again" })],
    ],
  ] as const)("covers both locales for %s", (_case, grants) => {
    expect(project([...grants])).toEqual(capabilities("en", "pt-BR"))
    expect(project([...grants].reverse())).toEqual(capabilities("en", "pt-BR"))
  })

  it("keeps only the action without a locale for an admin without locales", () => {
    expect(project([grant({ locales: [] })])).toEqual([OPERATION])
  })

  it.each([
    ["expired a millisecond ago", grant({ expiresAt: BEFORE })],
    ["expiring at this instant", grant({ expiresAt: NOW })],
    ["revoked", grant({ revokedAt: BEFORE })],
    ["revoked but not yet expired", grant({ expiresAt: AFTER, revokedAt: BEFORE })],
    ["of another user", grant({ userId: "user-2" })],
    ["of another organization", grant({ organizationId: OTHER_ORG })],
  ] as const)("gives nothing for a grant %s", (_case, stored) => {
    expect(project([stored])).toEqual([])
  })

  it("still counts a grant that expires a millisecond later", () => {
    expect(project([grant({ expiresAt: AFTER })])).toEqual(capabilities("pt-BR"))
  })

  it.each([
    ["revoked", { revokedAt: BEFORE }],
    ["expired", { expiresAt: NOW }],
  ] as const)("takes nothing from an owner grant %s next to an active admin one", (_case, end) => {
    const former = grant({ id: "owner", role: "owner", locales: "all", ...end })
    expect(project([former, grant()])).toEqual(capabilities("pt-BR"))
  })

  it("keeps apart two subjects and two organizations that share logical ids", () => {
    const grants = [
      grant(),
      grant({ organizationId: OTHER_ORG, locales: ["en"] }),
      grant({ id: "grant-2", userId: "user-2", locales: ["en"] }),
      grant({ id: "grant-2", userId: "user-2", organizationId: OTHER_ORG }),
    ]
    expect(project(grants)).toEqual(capabilities("pt-BR"))
    expect(project(grants, USER, OTHER_ORG)).toEqual(capabilities("en"))
    expect(project(grants, OTHER_USER)).toEqual(capabilities("en"))
    expect(project(grants, OTHER_USER, OTHER_ORG)).toEqual(capabilities("pt-BR"))
  })

  it("matches the organization id in any letter case", () => {
    expect(project([grant()], USER, ORG.toUpperCase())).toEqual(capabilities("pt-BR"))
  })

  it.each([
    ["anonymous", { type: "anonymous" }],
    ["system", { type: "system", name: "job" }],
  ] as const)("gives a non-user actor (%s) nothing, whatever grants are read", (_case, actor) => {
    expect(project([grant({ role: "owner", locales: "all" })], actor)).toEqual([])
  })
})
