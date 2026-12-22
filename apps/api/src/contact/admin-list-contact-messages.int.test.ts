import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

import { API_ORIGIN, WEB_ORIGIN, setupTestApp } from "../../test/test-app.ts"

const LIST = "/v1/admin/contact-messages"

describe("GET /v1/admin/contact-messages", () => {
  const harness = setupTestApp()

  const submit = async (locale: "en" | "pt-BR", name = "Example Person") => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/v1/contact-messages",
      headers: { "idempotency-key": randomUUID() },
      payload: {
        name,
        email: "person@example.com",
        message: "Hello, I would like to talk.",
        locale,
      },
    })
    return response.json<{ id: string }>().id
  }

  const list = (cookie?: string, query = "") =>
    harness.app.inject({ method: "GET", url: `${LIST}${query}`, headers: cookie ? { cookie } : {} })

  it("requires a session (CA9)", async () => {
    const response = await list()

    expect(response.statusCode).toBe(401)
    expect(response.json()).toEqual({ error: { code: "unauthenticated" } })
    expect(response.headers["cache-control"]).toBe("no-store")
  })

  it("forbids a session without a grant and audits the denial (CA9)", async () => {
    const user = await harness.signIn()

    const response = await list(user.cookie)

    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: { code: "forbidden" } })
    expect(response.headers["cache-control"]).toBe("no-store")
    const audit = await harness.database.pool.query(
      "select action, decision, reason from app.audit_entry where actor_key = $1",
      [`user:${user.userId}`]
    )
    expect(audit.rows).toEqual([
      { action: "contact-message.read", decision: "denied", reason: "no_grant" },
    ])
  })

  it("lists only the granted locale for an admin and pages through it (CA9)", async () => {
    const portuguese = [await submit("pt-BR"), await submit("pt-BR"), await submit("pt-BR")]
    await submit("en")
    const user = await harness.signIn()
    await harness.grant(user.userId, "admin", ["pt-BR"])

    const first = await list(user.cookie, "?limit=2")
    expect(first.statusCode).toBe(200)
    expect(first.headers["cache-control"]).toBe("no-store")
    const firstPage = first.json<{
      items: { id: string; locale: string }[]
      nextCursor: string | null
    }>()
    expect(firstPage.items.map((item) => item.locale)).toEqual(["pt-BR", "pt-BR"])
    expect(firstPage.nextCursor).toEqual(expect.any(String))

    const second = await list(user.cookie, `?limit=2&cursor=${firstPage.nextCursor}`)
    const secondPage = second.json<{ items: { id: string }[]; nextCursor: string | null }>()
    const seen = [...firstPage.items, ...secondPage.items].map((item) => item.id)
    expect(seen.filter((id) => portuguese.includes(id))).toHaveLength(3)
    expect(new Set(seen).size).toBe(seen.length)
    expect(
      second.json<{ items: { locale: string }[] }>().items.every((item) => item.locale === "pt-BR")
    ).toBe(true)
  })

  it("rejects an invalid page size or cursor", async () => {
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")

    for (const query of [
      "?limit=0",
      "?limit=51",
      "?limit=2.0",
      "?limit=0x10",
      "?limit=1e1",
      "?limit=+5",
      "?limit=%205",
      "?cursor=not-a-cursor",
      "?extra=1",
    ]) {
      const response = await list(user.cookie, query)
      expect(response.statusCode).toBe(400)
      expect(response.headers["cache-control"]).toBe("no-store")
    }
  })

  it("never lists another organization's messages, even with the same id (CA10)", async () => {
    const ownId = await submit("en", "Own Organization")
    const otherOrganization = await harness.database.createOrganization()
    await harness.database.pool.query(
      `insert into app.contact_message (organization_id, id, locale, name, email, message, received_at)
       values ($1, $2, 'en', 'Other Organization', 'other@example.com', 'Message of the other organization', now())`,
      [otherOrganization, ownId]
    )
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    await harness.grant(user.userId, "owner", "all", otherOrganization)

    const response = await list(user.cookie, "?limit=50")

    const items = response.json<{ items: { id: string; name: string }[] }>().items
    expect(items.filter((item) => item.id === ownId).map((item) => item.name)).toEqual([
      "Own Organization",
    ])
    expect(JSON.stringify(items)).not.toContain("Other Organization")
  })

  it("stops authenticating a session after sign-out (CA14)", async () => {
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    expect((await list(user.cookie)).statusCode).toBe(200)

    const signOut = await harness.app.inject({
      method: "POST",
      url: "/auth/sign-out",
      headers: { cookie: user.cookie, origin: WEB_ORIGIN },
    })
    expect(signOut.statusCode).toBe(200)

    const response = await list(user.cookie)
    expect(response.statusCode).toBe(401)
  })

  it("rejects an administrative state change from an origin that is not allowed (CA16)", async () => {
    const user = await harness.signIn()
    await harness.grant(user.userId, "owner", "all")
    const before = await harness.countRows("app.operation")

    for (const origin of [undefined, API_ORIGIN, "https://attacker.example.com"]) {
      const response = await harness.app.inject({
        method: "POST",
        url: `${LIST}/${randomUUID()}/erasure`,
        headers: {
          cookie: user.cookie,
          "idempotency-key": randomUUID(),
          ...(origin ? { origin } : {}),
        },
        payload: { confirm: true },
      })
      expect(response.statusCode).toBe(403)
      expect(response.json()).toEqual({ error: { code: "origin_not_allowed" } })
      expect(response.headers["cache-control"]).toBe("no-store")
    }
    expect(await harness.countRows("app.operation")).toBe(before)
  })

  it("does not store the client IP in sessions", async () => {
    await harness.signIn()
    const sessions = await harness.database.pool.query(
      "select count(*)::int as total from auth.session where coalesce(ip_address, '') <> ''"
    )
    expect(sessions.rows).toEqual([{ total: 0 }])
  })

  it("unions the locales of several active grants and ignores revoked ones (D-026)", async () => {
    const portuguese = await submit("pt-BR")
    const english = await submit("en")
    const user = await harness.signIn()
    await harness.grant(user.userId, "admin", ["pt-BR"])
    await harness.grant(user.userId, "admin", ["en"])
    const revokedOwner = await harness.grant(user.userId, "owner", "all")
    await harness.revoke(revokedOwner)

    const response = await list(user.cookie, "?limit=50")

    expect(response.statusCode).toBe(200)
    const items = response.json<{ items: { id: string; locale: string }[] }>().items
    const visible = new Map(items.map((item) => [item.id, item.locale]))
    expect(visible.get(portuguese)).toBe("pt-BR")
    expect(visible.get(english)).toBe("en")
  })
})
