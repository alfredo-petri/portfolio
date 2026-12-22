import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"

import { drizzle } from "drizzle-orm/node-postgres"
import { describe, expect, it } from "vitest"

import { bootstrapOwner } from "./bootstrap.ts"
import { setupTestDatabase } from "./testing/test-database.ts"

const CLI = fileURLToPath(new URL("./cli/bootstrap-owner.ts", import.meta.url))
const ORGANIZATION_ID = "0190d5a0-0000-7000-8000-00000000a001"

const waitFor = async <T>(probe: () => Promise<T | undefined>, timeoutMs = 5_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe().catch(() => undefined)
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error("Condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe("bootstrapOwner (RF11, D-025)", () => {
  const database = setupTestDatabase()

  it("creates the organization, the owner and one active owner grant idempotently with the given id", async () => {
    const db = drizzle({ client: database.pool })
    const input = {
      organizationId: ORGANIZATION_ID,
      organizationName: "Example Portfolio",
      email: " Owner@Example.com ",
      name: "Example Owner",
    }

    const first = await bootstrapOwner(db, input)
    const second = await bootstrapOwner(db, input)

    expect(first).toEqual({
      organizationId: ORGANIZATION_ID,
      userId: expect.any(String),
      grantId: expect.any(String),
      created: true,
    })
    expect(second).toEqual({ ...first, created: false })
    const counts = await database.pool.query(
      `select
         (select count(*)::int from app.organization where id = $1) as organizations,
         (select count(*)::int from auth.user where email = 'owner@example.com') as users,
         (select count(*)::int from app.access_grant where organization_id = $1) as grants`,
      [ORGANIZATION_ID]
    )
    expect(counts.rows).toEqual([{ organizations: 1, users: 1, grants: 1 }])
    const grants = await database.pool.query(
      "select role, locales, revoked_at from app.access_grant where organization_id = $1",
      [ORGANIZATION_ID]
    )
    expect(grants.rows).toEqual([{ role: "owner", locales: null, revoked_at: null }])
  })

  it("canonicalizes an uppercase organization UUID at the boundary", async () => {
    const upper = "0190d5a0-0000-7000-8000-00000000a0f1"
    const result = await bootstrapOwner(drizzle({ client: database.pool }), {
      organizationId: upper.toUpperCase(),
      organizationName: "Canonical Organization",
      email: "canonical@example.com",
      name: "Canonical Owner",
    })
    expect(result.organizationId).toBe(upper)
  })

  it("rejects a missing or invalid organization id before writing anything", async () => {
    const db = drizzle({ client: database.pool })
    const input = {
      organizationId: "not-a-uuid",
      organizationName: "Invalid Organization",
      email: "invalid@example.com",
      name: "Example Owner",
    }

    await expect(bootstrapOwner(db, input)).rejects.toThrow("organizationId must be a UUID")
    const written = await database.pool.query(
      "select count(*)::int as total from app.organization where name = $1",
      [input.organizationName]
    )
    expect(written.rows).toEqual([{ total: 0 }])
  })

  it("replaces an expired or revoked owner grant instead of treating it as active", async () => {
    const db = drizzle({ client: database.pool })
    const input = {
      organizationId: "0190d5a0-0000-7000-8000-00000000a002",
      organizationName: "Example Portfolio",
      email: "owner-expiry@example.com",
      name: "Example Owner",
    }
    const first = await bootstrapOwner(db, input)
    await database.pool.query(
      "update app.access_grant set expires_at = now() - interval '1 minute' where organization_id = $1",
      [first.organizationId]
    )
    const second = await bootstrapOwner(db, input)
    expect(second.created).toBe(true)
    expect(second.grantId).not.toBe(first.grantId)

    await database.pool.query(
      "update app.access_grant set revoked_at = now() where organization_id = $1",
      [first.organizationId]
    )
    const third = await bootstrapOwner(db, input)
    expect(third.created).toBe(true)
    const active = await database.pool.query(
      "select count(*)::int as total from app.access_grant where organization_id = $1 and revoked_at is null and (expires_at is null or expires_at > now())",
      [first.organizationId]
    )
    expect(active.rows).toEqual([{ total: 1 }])
  })

  it("keeps a single active owner grant when bootstrap runs concurrently", async () => {
    const db = drizzle({ client: database.pool })
    const input = {
      organizationId: "0190d5a0-0000-7000-8000-00000000a003",
      organizationName: "Concurrent Portfolio",
      email: "concurrent@example.com",
      name: "Concurrent Owner",
    }
    const first = await bootstrapOwner(db, input)
    await database.pool.query(
      "update app.access_grant set revoked_at = now() where organization_id = $1",
      [first.organizationId]
    )
    await database.pool.query(`
      create or replace function app.test_slow_grant_insert() returns trigger
      language plpgsql as $$
      begin
        perform pg_sleep(0.2);
        return new;
      end $$;
      create trigger test_slow_grant_insert before insert on app.access_grant
      for each row execute function app.test_slow_grant_insert();
    `)
    try {
      const [left, right] = await Promise.all([
        bootstrapOwner(drizzle({ client: database.pool }), input),
        bootstrapOwner(drizzle({ client: database.pool }), input),
      ])

      expect([left.created, right.created].sort()).toEqual([false, true])
      expect(left.grantId).toBe(right.grantId)
      const active = await database.pool.query(
        "select count(*)::int as total from app.access_grant where organization_id = $1 and revoked_at is null and (expires_at is null or expires_at > now())",
        [first.organizationId]
      )
      expect(active.rows).toEqual([{ total: 1 }])
    } finally {
      await database.pool.query(
        "drop trigger if exists test_slow_grant_insert on app.access_grant; drop function if exists app.test_slow_grant_insert();"
      )
    }
  })

  it.each([
    ["missing", undefined],
    ["invalid", "not-a-uuid"],
  ])("CLI fails before writing when PORTFOLIO_ORGANIZATION_ID is %s", (_label, organizationId) => {
    const organizationName = `CLI Organization ${_label}`
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: database.url }
    if (organizationId === undefined) delete env.PORTFOLIO_ORGANIZATION_ID
    else env.PORTFOLIO_ORGANIZATION_ID = organizationId

    const result = spawnSync(
      process.execPath,
      [
        CLI,
        "--email",
        `cli-${_label}@example.com`,
        "--name",
        "CLI Owner",
        "--organization-name",
        organizationName,
      ],
      { encoding: "utf8", env }
    )

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("PORTFOLIO_ORGANIZATION_ID")
  })

  it("prints a clear error, exits 1 and redacts the connection URL when the database is unreachable", () => {
    const password = "example-secret-password"
    const result = spawnSync(
      process.execPath,
      [
        CLI,
        "--email",
        "cli-error@example.com",
        "--name",
        "CLI Owner",
        "--organization-name",
        "CLI Organization Error",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          DATABASE_URL: `postgres://postgres:${password}@127.0.0.1:1/postgres`,
          PORTFOLIO_ORGANIZATION_ID: ORGANIZATION_ID,
        },
      }
    )

    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("bootstrap-owner failed")
    expect(result.stderr).not.toContain(password)
    expect(result.stderr).not.toContain("postgres://")
    expect(result.stderr).not.toContain("Unhandled")
  })

  it("fails cleanly without an unhandled exception when its connection is terminated", async () => {
    const organizationId = "0190d5a0-0000-7000-8000-00000000a0c1"
    const locker = await database.pool.connect()
    await locker.query("begin")
    try {
      await bootstrapOwner(drizzle({ client: database.pool }), {
        organizationId,
        organizationName: "Terminated CLI Organization",
        email: "terminated-cli@example.com",
        name: "CLI Owner",
      })
      await locker.query("select 1 from app.organization where id = $1 for update", [
        organizationId,
      ])
      const lockerPid = await locker.query<{ pid: number }>("select pg_backend_pid() as pid")

      const child = spawn(
        process.execPath,
        [
          CLI,
          "--email",
          "terminated-cli@example.com",
          "--name",
          "CLI Owner",
          "--organization-name",
          "Terminated CLI Organization",
        ],
        {
          env: {
            ...process.env,
            DATABASE_URL: database.url,
            PORTFOLIO_ORGANIZATION_ID: organizationId,
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      )
      let stdout = ""
      let stderr = ""
      child.stdout?.setEncoding("utf8")
      child.stderr?.setEncoding("utf8")
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk
      })
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk
      })

      const pid = await waitFor(async () => {
        const result = await database.pool.query<{ pid: number }>(
          `select pid from pg_stat_activity
            where datname = current_database()
              and pid <> pg_backend_pid()
              and pid <> $1
              and state = 'active'
              and query like '%organization%'`,
          [lockerPid.rows[0]!.pid]
        )
        return result.rows[0]?.pid
      })
      await database.pool.query("select pg_terminate_backend($1)", [pid])
      const [code] = await once(child, "exit")
      expect(code).toBe(1)
      expect(stdout).toBe("")
      expect(stderr).toContain("bootstrap-owner failed")
      expect(stderr).not.toContain("Unhandled")
    } finally {
      await locker.query("rollback")
      locker.release()
    }
  })
})
