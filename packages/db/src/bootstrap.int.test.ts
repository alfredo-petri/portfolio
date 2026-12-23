import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { connect, createServer, type Socket } from "node:net"
import { fileURLToPath } from "node:url"

import { drizzle } from "drizzle-orm/node-postgres"
import { describe, expect, it } from "vitest"

import { insertGrant } from "./adapters/access.ts"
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

const within = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T | "timeout"> => {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

type OpenEndedProxy = { url: string; close: () => Promise<void> }

// Forwards a real PostgreSQL connection but keeps the client-facing socket open after Terminate,
// so pg-pool never receives the remove event.
const startOpenEndedProxy = async (databaseUrl: string): Promise<OpenEndedProxy> => {
  const target = new URL(databaseUrl)
  const sockets = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = connect(Number(target.port), target.hostname)
    sockets.add(client)
    sockets.add(upstream)
    client.on("data", (chunk: Buffer) => {
      if (!upstream.destroyed) upstream.write(chunk)
    })
    upstream.on("data", (chunk: Buffer) => {
      if (!client.destroyed) client.write(chunk)
    })
    // Deliberately ignore both end/close events and keep the client side open.
    client.on("end", () => undefined)
    upstream.on("end", () => undefined)
    client.on("error", () => upstream.destroy())
    upstream.on("error", () => undefined)
    client.on("close", () => sockets.delete(client))
    upstream.on("close", () => sockets.delete(upstream))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  const proxyUrl = new URL(databaseUrl)
  proxyUrl.port = String(port)
  return {
    url: proxyUrl.toString(),
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })

const cliArgs = (name: string, email: string, organizationName: string) => [
  CLI,
  "--email",
  email,
  "--name",
  name,
  "--organization-name",
  organizationName,
]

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

  it("fails closed for another email while an owner grant is active (P2-OP-02)", async () => {
    const db = drizzle({ client: database.pool })
    const input = {
      organizationId: "0190d5a0-0000-7000-8000-00000000a004",
      organizationName: "Single Owner Portfolio",
      email: "first-owner@example.com",
      name: "First Owner",
    }
    const first = await bootstrapOwner(db, input)

    await expect(
      bootstrapOwner(db, { ...input, email: "second-owner@example.com", name: "Second Owner" })
    ).rejects.toThrow("Another owner grant is active")

    const state = await database.pool.query(
      `select
         (select count(*)::int from auth.user where email = 'second-owner@example.com') as second_users,
         (select json_agg(json_build_object('id', id, 'user', user_id, 'revoked', revoked_at))
            from app.access_grant where organization_id = $1) as grants`,
      [input.organizationId]
    )
    expect(state.rows).toEqual([
      { second_users: 0, grants: [{ id: first.grantId, user: first.userId, revoked: null }] },
    ])
    expect(await bootstrapOwner(db, input)).toEqual({ ...first, created: false })
  })

  it("refuses both emails when two owner grants are already active, naming the other grant", async () => {
    const db = drizzle({ client: database.pool })
    const input = {
      organizationId: "0190d5a0-0000-7000-8000-00000000a005",
      organizationName: "Duplicated Owner Portfolio",
      email: "legacy-first@example.com",
      name: "Legacy Owner",
    }
    const first = await bootstrapOwner(db, input)
    const secondGrant = await insertGrant(db, {
      organizationId: input.organizationId,
      userId: "legacy-second",
      role: "owner",
      locales: "all",
      grantedBy: "bootstrap",
    })

    await expect(bootstrapOwner(db, input)).rejects.toMatchObject({ grantIds: [secondGrant] })
    // The error lists the grants by id, and ids of the same millisecond have no creation order.
    await expect(
      bootstrapOwner(db, { ...input, email: "legacy-third@example.com" })
    ).rejects.toMatchObject({ grantIds: [first.grantId, secondGrant].sort() })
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

  it("rejects unexpected arguments with a fixed message without echoing their value", () => {
    const secret = `leaked-argument-${randomUUID()}@example.com`
    const result = spawnSync(
      process.execPath,
      [
        CLI,
        "--email",
        "valid-cli@example.com",
        "--name",
        "CLI Owner",
        "--organization-name",
        "CLI Organization",
        secret,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          DATABASE_URL: database.url,
          PORTFOLIO_ORGANIZATION_ID: ORGANIZATION_ID,
        },
      }
    )

    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe(
      "bootstrap-owner: invalid arguments. Use --email, --name and --organization-name.\n"
    )
    expect(result.stderr).not.toContain(secret)
    expect(result.stderr).not.toContain("Unexpected argument")
    expect(result.stderr).not.toContain("at ")
  })

  it("prints only a fixed category and safe code when a connection is refused", async () => {
    const port = await freePort()
    const username = `cli_refused_user_${randomUUID()}`
    const password = `cli-refused-password-${randomUUID()}`
    const name = `CLI Refused Name ${randomUUID()}`
    const email = `cli-refused-${randomUUID()}@example.com`
    const organizationName = `CLI Refused Org ${randomUUID()}`
    const result = spawnSync(process.execPath, cliArgs(name, email, organizationName), {
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: `postgres://${username}:${password}@127.0.0.1:${port}/postgres`,
        PORTFOLIO_ORGANIZATION_ID: ORGANIZATION_ID,
      },
    })

    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe(
      "bootstrap-owner failed: could not connect to the database (ECONNREFUSED)\n"
    )
    for (const leak of [
      "127.0.0.1",
      String(port),
      username,
      password,
      "postgres://",
      name,
      email,
      organizationName,
      "Unhandled",
      "at ",
    ]) {
      expect(result.stderr).not.toContain(leak)
    }
  })

  it("prints only a fixed category and safe code when authentication fails", () => {
    const url = new URL(database.url)
    const username = `cli_auth_user_${randomUUID()}`.slice(0, 50)
    const password = `cli-auth-password-${randomUUID()}`
    url.username = username
    url.password = password
    const name = `CLI Auth Name ${randomUUID()}`
    const email = `cli-auth-${randomUUID()}@example.com`
    const organizationName = `CLI Auth Org ${randomUUID()}`
    const result = spawnSync(process.execPath, cliArgs(name, email, organizationName), {
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: url.toString(),
        PORTFOLIO_ORGANIZATION_ID: ORGANIZATION_ID,
      },
    })

    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe("bootstrap-owner failed: database authentication failed (28P01)\n")
    for (const leak of [
      url.hostname,
      url.port,
      username,
      password,
      url.toString(),
      "postgres://",
      name,
      email,
      organizationName,
      "Unhandled",
      "at ",
    ]) {
      expect(result.stderr).not.toContain(leak)
    }
  })

  it("prints only a fixed category and safe code when a query fails after connecting", async () => {
    const marker = `query-marker-${randomUUID()}`
    const name = `CLI Query Name ${randomUUID()}`
    const email = `cli-query-${randomUUID()}@example.com`
    const organizationName = `CLI Query Org ${randomUUID()}`
    await database.pool.query(`
      create or replace function app.test_cli_fail_user() returns trigger
      language plpgsql as $$
      begin
        raise exception '${marker}';
      end $$;
      create trigger test_cli_fail_user before insert on auth.user
      for each row execute function app.test_cli_fail_user();
    `)
    try {
      const result = spawnSync(process.execPath, cliArgs(name, email, organizationName), {
        encoding: "utf8",
        env: {
          ...process.env,
          DATABASE_URL: database.url,
          PORTFOLIO_ORGANIZATION_ID: "0190d5a0-0000-7000-8000-00000000a0b1",
        },
      })
      const url = new URL(database.url)

      expect(result.status).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.stderr).toBe("bootstrap-owner failed: database operation failed (P0001)\n")
      for (const leak of [
        marker,
        name,
        email,
        organizationName,
        "insert into",
        "params:",
        url.hostname,
        url.port,
        decodeURIComponent(url.username),
        decodeURIComponent(url.password),
        database.url,
        "postgres://",
        "Unhandled",
        "at ",
      ]) {
        expect(result.stderr).not.toContain(leak)
      }
    } finally {
      await database.pool.query(
        "drop trigger if exists test_cli_fail_user on auth.user; drop function if exists app.test_cli_fail_user();"
      )
    }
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
      const exited = once(child, "exit")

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
      const [code] = await exited
      expect(code).toBe(1)
      expect(stdout).toBe("")
      expect(stderr).toContain("bootstrap-owner failed")
      expect(stderr).not.toContain("Unhandled")
    } finally {
      await locker.query("rollback")
      locker.release()
    }
  })

  it("exits with code 1 and a fixed completed message when the pool socket never closes", async () => {
    const organizationId = "0190d5a0-0000-7000-8000-00000000a0d1"
    const name = `CLI Completed Name ${randomUUID()}`
    const email = `cli-completed-${randomUUID()}@example.com`
    const organizationName = `CLI Completed Org ${randomUUID()}`
    const proxy = await startOpenEndedProxy(database.url)
    let child: ChildProcess | undefined
    try {
      child = spawn(process.execPath, cliArgs(name, email, organizationName), {
        env: {
          ...process.env,
          DATABASE_URL: proxy.url,
          PORTFOLIO_ORGANIZATION_ID: organizationId,
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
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
      const exited = once(child, "exit")

      const result = await within(exited, 6_000)
      expect(result).not.toBe("timeout")
      if (result === "timeout") return
      expect(result[0]).toBe(1)
      expect(stdout).toContain(`organization ${organizationId}: owner grant created`)
      expect(stderr).toBe(
        "bootstrap-owner completed, but the database pool did not close in time\n"
      )
      const proxyUrl = new URL(proxy.url)
      for (const leak of [
        proxy.url,
        proxyUrl.hostname,
        proxyUrl.port,
        decodeURIComponent(proxyUrl.username),
        decodeURIComponent(proxyUrl.password),
        name,
        email,
        organizationName,
        "client has already been released",
      ]) {
        expect(stderr).not.toContain(leak)
      }
    } finally {
      if (child && child.exitCode === null) {
        const exited = once(child, "exit")
        child.kill("SIGKILL")
        await exited
      }
      await proxy.close()
    }
  })
})
