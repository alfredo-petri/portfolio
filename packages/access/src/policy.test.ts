import { describe, expect, it } from "vitest"

import type { Actor } from "@portfolio/shared-kernel"

import { decide, type AccessGrant, type AccessRequest } from "./policy.ts"

const ORG = "0190d5a0-0000-7000-8000-00000000000a"
const OTHER_ORG = "0190d5a0-0000-7000-8000-00000000000b"
const NOW = new Date("2026-12-21T12:00:00Z")
const USER: Actor = { type: "user", userId: "user-1" }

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

const read = (
  overrides: Partial<AccessRequest> = {},
  locale: "en" | "pt-BR" = "pt-BR"
): AccessRequest => ({
  organizationId: ORG,
  actor: USER,
  action: "contact-message.read",
  resource: { type: "contact-message", organizationId: ORG, id: "m-1", locale, state: "active" },
  ...overrides,
})

describe("decide", () => {
  it("allows an anonymous submission to its own organization", () => {
    expect(
      decide(
        {
          organizationId: ORG,
          actor: { type: "anonymous" },
          action: "contact-message.submit",
          resource: { type: "contact-message", organizationId: ORG },
        },
        [],
        NOW
      )
    ).toEqual({ allowed: true, grantId: null })
  })

  it("allows an admin within the granted locale and an owner in any locale", () => {
    expect(decide(read(), [grant()], NOW)).toEqual({ allowed: true, grantId: "grant-1" })
    expect(decide(read({}, "en"), [grant({ role: "owner", locales: [] })], NOW)).toEqual({
      allowed: true,
      grantId: "grant-1",
    })
  })

  it.each([
    ["unauthenticated", read({ actor: { type: "anonymous" } }), [grant()]],
    ["no_grant", read(), []],
    ["no_grant", read({ actor: { type: "system", name: "job" } }), [grant()]],
    ["no_grant", read(), [grant({ userId: "someone-else" })]],
    ["no_grant", read(), [grant({ organizationId: OTHER_ORG })]],
    ["grant_revoked", read(), [grant({ revokedAt: new Date("2026-12-21T11:00:00Z") })]],
    ["grant_expired", read(), [grant({ expiresAt: NOW })]],
    ["locale_not_granted", read({}, "en"), [grant()]],
    [
      "organization_mismatch",
      read({
        resource: {
          type: "contact-message",
          organizationId: OTHER_ORG,
          id: "m-1",
          locale: "pt-BR",
        },
      }),
      [grant()],
    ],
    [
      "not_owner",
      read({
        action: "operation.read",
        resource: {
          type: "operation",
          organizationId: ORG,
          id: "op-1",
          actorKey: "user:someone-else",
        },
      }),
      [grant()],
    ],
    [
      "invalid_state",
      read({
        resource: {
          type: "contact-message",
          organizationId: ORG,
          id: "m-1",
          locale: "pt-BR",
          state: "erased",
        },
      }),
      [grant()],
    ],
  ] as const)("denies with %s (%#)", (reason, request, grants) => {
    expect(decide(request, [...grants], NOW)).toEqual({ allowed: false, reason })
  })

  it("does not let membership or a revoked grant outweigh an active one", () => {
    const revoked = grant({ id: "old", revokedAt: new Date("2026-01-01T00:00:00Z") })
    expect(decide(read(), [revoked, grant({ id: "current" })], NOW)).toEqual({
      allowed: true,
      grantId: "current",
    })
  })

  it("allows erasing an already erased message (idempotent) and reading own operations", () => {
    const erase = read({
      action: "contact-message.erase",
      resource: {
        type: "contact-message",
        organizationId: ORG,
        id: "m-1",
        locale: "pt-BR",
        state: "erased",
      },
    })
    expect(decide(erase, [grant()], NOW)).toEqual({ allowed: true, grantId: "grant-1" })
    const operation = read({
      action: "operation.read",
      resource: { type: "operation", organizationId: ORG, id: "op-1", actorKey: "user:user-1" },
    })
    expect(decide(operation, [grant()], NOW)).toEqual({ allowed: true, grantId: "grant-1" })
  })
})

describe("multiple active grants (D-026 semantics)", () => {
  const owner = grant({ id: "owner", role: "owner", locales: "all" })
  const ownerEmpty = grant({ id: "owner-empty", role: "owner", locales: [] })
  const adminPortuguese = grant({ id: "admin-pt", role: "admin", locales: ["pt-BR"] })
  const adminEnglish = grant({ id: "admin-en", role: "admin", locales: ["en"] })

  it.each([["en"], ["pt-BR"]] as const)(
    "is independent of grant row order for %s and records a deterministic authorizer",
    (locale) => {
      const expected = locale === "en" ? "owner" : "owner"
      expect(decide(read({}, locale), [adminPortuguese, owner], NOW)).toEqual(
        decide(read({}, locale), [owner, adminPortuguese], NOW)
      )
      expect(decide(read({}, locale), [adminPortuguese, owner], NOW)).toEqual({
        allowed: true,
        grantId: expected,
      })
      expect(decide(read({}, locale), [adminEnglish, adminPortuguese], NOW)).toEqual(
        decide(read({}, locale), [adminPortuguese, adminEnglish], NOW)
      )
      expect(decide(read({}, locale), [adminEnglish, adminPortuguese], NOW)).toEqual({
        allowed: true,
        grantId: locale === "en" ? "admin-en" : "admin-pt",
      })
    }
  )

  it("chooses the authorizing grant deterministically by role precedence and id", () => {
    const second = grant({ id: "admin-b", role: "admin", locales: ["pt-BR"] })
    const first = grant({ id: "admin-a", role: "admin", locales: ["pt-BR"] })
    expect(decide(read({}, "pt-BR"), [second, first], NOW)).toEqual({
      allowed: true,
      grantId: "admin-a",
    })
    expect(decide(read({}, "pt-BR"), [first, second], NOW)).toEqual({
      allowed: true,
      grantId: "admin-a",
    })
    expect(decide(read({}, "pt-BR"), [owner, first], NOW)).toEqual({
      allowed: true,
      grantId: "owner",
    })
  })

  it("never mixes the role of one grant with the locales of another", () => {
    expect(decide(read({}, "en"), [adminPortuguese, ownerEmpty], NOW)).toEqual({
      allowed: true,
      grantId: "owner-empty",
    })
    expect(decide(read({}, "en"), [ownerEmpty, adminPortuguese], NOW)).toEqual({
      allowed: true,
      grantId: "owner-empty",
    })
  })

  it("ignores revoked and expired grants when an active grant authorizes the locale", () => {
    const revokedOwner = grant({
      id: "revoked-owner",
      role: "owner",
      locales: "all",
      revokedAt: new Date("2026-12-20T00:00:00Z"),
    })
    const expiredOwner = grant({
      id: "expired-owner",
      role: "owner",
      locales: "all",
      expiresAt: new Date("2026-12-20T00:00:00Z"),
    })
    expect(decide(read({}, "pt-BR"), [revokedOwner, expiredOwner, adminPortuguese], NOW)).toEqual({
      allowed: true,
      grantId: "admin-pt",
    })
    expect(decide(read({}, "en"), [revokedOwner, expiredOwner, adminPortuguese], NOW)).toEqual({
      allowed: false,
      reason: "locale_not_granted",
    })
  })

  it("denies by default when no active grant covers the required locale", () => {
    expect(decide(read({}, "en"), [grant({ locales: [] })], NOW)).toEqual({
      allowed: false,
      reason: "locale_not_granted",
    })
  })

  it("denies an action that requires a locale when the resource has none", () => {
    const withoutLocale: AccessRequest = {
      organizationId: ORG,
      actor: USER,
      action: "contact-message.read",
      resource: { type: "contact-message", organizationId: ORG, id: "m-1", state: "active" },
    }
    expect(decide(withoutLocale, [grant({ locales: "all" })], NOW)).toEqual({
      allowed: false,
      reason: "locale_not_granted",
    })
    expect(
      decide(
        {
          ...withoutLocale,
          action: "contact-message.erase",
          resource: { ...withoutLocale.resource },
        },
        [grant({ locales: "all" })],
        NOW
      )
    ).toEqual({ allowed: false, reason: "locale_not_granted" })
  })
})
