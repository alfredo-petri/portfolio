import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer, type Socket } from "node:net"
import { fileURLToPath } from "node:url"

import pg from "pg"
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest"

import { uuidv7 } from "@portfolio/shared-kernel"

import { bootstrapOwner } from "../bootstrap.ts"
import { createDatabase } from "../database.ts"
import { testDatabaseUrlForRole } from "../roles.ts"
import { createEmptyDatabase, dropDatabase, uniqueTestDatabaseName } from "../testing/index.ts"
import { setupTestDatabase } from "../testing/test-database.ts"

type CliResult = { code: number | null; stdout: string; stderr: string; elapsedMs: number }

const script = (name: string) => fileURLToPath(new URL(`./${name}.ts`, import.meta.url))

const runCli = async (
  name: string,
  args: string[],
  env: Record<string, string | undefined>
): Promise<CliResult> => {
  const started = performance.now()
  const child = spawn(process.execPath, [script(name), ...args], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const result = { stdout: "", stderr: "" }
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (result.stdout += chunk))
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (result.stderr += chunk))
  const kill = setTimeout(() => child.kill("SIGKILL"), 15_000)
  const [code] = (await once(child, "close")) as [number | null]
  clearTimeout(kill)
  return { code, ...result, elapsedMs: performance.now() - started }
}

const ownerArgs = (email: string, name: string) => [
  "--email",
  email,
  "--name",
  name,
  "--organization-name",
  "Example Portfolio",
]

describe("owner CLIs from an empty database (T34, P2-OP-02)", () => {
  const adminUrl = inject("adminDatabaseUrl")
  const databaseName = uniqueTestDatabaseName()
  const url = testDatabaseUrlForRole(adminUrl, databaseName, "migration")
  const organizationId = uuidv7()
  const env = { DATABASE_URL: url, PORTFOLIO_ORGANIZATION_ID: organizationId }
  const first = { email: `first-${randomUUID()}@example.com`, name: "First Person" }
  const second = { email: `second-${randomUUID()}@example.com`, name: "Second Person" }

  const query = async <T extends pg.QueryResultRow>(connection: string, text: string) => {
    const client = new pg.Client({ connectionString: connection })
    client.on("error", () => undefined)
    await client.connect()
    try {
      return (await client.query<T>(text)).rows
    } finally {
      await client.end()
    }
  }
  const grants = () =>
    query<{ id: string; email: string; active: boolean }>(
      url,
      `select g.id, u.email, g.revoked_at is null as active
         from app.access_grant g join auth.user u on u.id = g.user_id order by g.created_at`
    )

  const outputs: CliResult[] = []
  const run = async (...args: Parameters<typeof runCli>) => {
    const result = await runCli(...args)
    outputs.push(result)
    return result
  }

  beforeAll(async () => {
    await createEmptyDatabase(adminUrl, databaseName)
  })

  afterAll(async () => {
    await dropDatabase(adminUrl, databaseName)
  })

  it("migrates, bootstraps, refuses a second owner, revokes with confirmation and replaces it", async () => {
    expect(await run("migrate", [], env)).toMatchObject({ code: 0, stderr: "" })
    const bootstrap = (owner: typeof first) =>
      run("bootstrap-owner", ownerArgs(owner.email, owner.name), env)

    expect(await bootstrap(first)).toMatchObject({
      code: 0,
      stdout: `organization ${organizationId}: owner grant created\n`,
      stderr: "",
    })
    expect(await bootstrap(first)).toMatchObject({
      code: 0,
      stdout: `organization ${organizationId}: owner grant already active\n`,
      stderr: "",
    })
    const [original] = await grants()
    const grantId = original!.id

    expect(await bootstrap(second)).toMatchObject({
      code: 1,
      stdout: "",
      stderr: `bootstrap-owner failed: another owner grant is active (${grantId}). Revoke it with revoke-grant first.\n`,
    })
    expect(await grants()).toEqual([{ id: grantId, email: first.email, active: true }])
    expect(
      await query(url, `select 1 from auth.user where email = '${second.email}'`)
    ).toHaveLength(0)

    expect(await run("revoke-grant", ["--grant-id", grantId], env)).toMatchObject({
      code: 1,
      stdout: "",
      stderr: "revoke-grant: nothing was revoked. Repeat with --confirm to revoke the grant.\n",
    })
    expect(await grants()).toEqual([{ id: grantId, email: first.email, active: true }])

    const confirmed = ["--grant-id", grantId.toUpperCase(), "--confirm"]
    expect(await run("revoke-grant", confirmed, env)).toMatchObject({
      code: 0,
      stdout: `organization ${organizationId}: grant ${grantId} revoked\n`,
      stderr: "",
    })
    expect(await run("revoke-grant", confirmed, env)).toMatchObject({
      code: 0,
      stdout: `organization ${organizationId}: grant ${grantId} already revoked\n`,
      stderr: "",
    })
    expect(await bootstrap(second)).toMatchObject({ code: 0 })
    expect(await grants()).toEqual([
      { id: grantId, email: first.email, active: false },
      { id: expect.any(String), email: second.email, active: true },
    ])
    expect(
      await query(url, "select actor_key, action, resource_id, reason from app.audit_entry")
    ).toEqual([
      {
        actor_key: "system:revoke-grant",
        action: "access-grant.revoke",
        resource_id: grantId,
        reason: "operator_confirmed",
      },
    ])

    const printed = outputs.map((result) => result.stdout + result.stderr).join("")
    const { password } = new URL(url)
    for (const leak of [first.email, first.name, second.email, second.name, password, "127.0.0.1"])
      expect(printed).not.toContain(leak)
  })

  it("rejects invalid input with fixed messages that never echo the value", async () => {
    const marker = `marker-${randomUUID()}`
    const invalidArguments = "revoke-grant: invalid arguments. Use --grant-id and --confirm.\n"
    const cases: [string[], Record<string, string | undefined>, string][] = [
      [["--grant-id", marker, "--confirm"], env, "revoke-grant: --grant-id must be a UUID.\n"],
      [["--grant-id", uuidv7(), "--confirm", marker], env, invalidArguments],
      [[`--${marker}`], env, invalidArguments],
      [
        ["--grant-id", uuidv7(), "--confirm"],
        { ...env, PORTFOLIO_ORGANIZATION_ID: marker },
        "PORTFOLIO_ORGANIZATION_ID is required and must be a UUID.\n",
      ],
      [
        ["--grant-id", uuidv7(), "--confirm", "--connect-timeout-ms", "0"],
        env,
        "revoke-grant: --connect-timeout-ms must be an integer from 1 to 60000.\n",
      ],
    ]
    for (const [args, environment, message] of cases) {
      const result = await run("revoke-grant", args, environment)
      expect(result).toMatchObject({ code: 1, stdout: "", stderr: message })
      expect(result.stderr).not.toContain(marker)
    }
    const usage = await run("revoke-grant", ["--confirm"], env)
    expect(usage).toMatchObject({ code: 1, stdout: "" })
    expect(usage.stderr).toMatch(/^Usage: /)
  })
})

describe("revoke-grant for a grant outside the organization (P2-OP-02)", () => {
  const database = setupTestDatabase()

  it("fails without effect for a grant that is missing or belongs to another organization", async () => {
    const owner = await bootstrapOwner(createDatabase({ client: database.pool }), {
      organizationId: uuidv7(),
      organizationName: "Example Portfolio",
      email: `owner-${randomUUID()}@example.com`,
      name: "Example Owner",
    })
    const otherOrganizationId = await database.createOrganization()
    const state = async () => ({
      grants: (await database.pool.query("select * from app.access_grant")).rows,
      audit: (await database.pool.query("select * from app.audit_entry")).rows,
    })
    const before = await state()
    expect(before.grants).toMatchObject([{ id: owner.grantId, revoked_at: null }])

    for (const [id, organizationId] of [
      [randomUUID(), owner.organizationId],
      [owner.grantId, otherOrganizationId],
    ] as const) {
      const result = await runCli("revoke-grant", ["--grant-id", id, "--confirm"], {
        DATABASE_URL: database.url,
        PORTFOLIO_ORGANIZATION_ID: organizationId,
      })
      expect(result).toMatchObject({
        code: 1,
        stdout: "",
        stderr: "revoke-grant failed: the grant does not exist in this organization\n",
      })
    }
    expect(await state()).toEqual(before)
  })
})

describe("owner CLIs against a server that accepts TCP and never answers (P2-OP-11)", () => {
  const sockets = new Set<Socket>()
  const silent = createServer((socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    socket.on("error", () => undefined)
  })
  let port = 0

  beforeAll(async () => {
    silent.listen(0, "127.0.0.1")
    await once(silent, "listening")
    const address = silent.address()
    port = typeof address === "object" && address ? address.port : 0
  })

  afterAll(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => silent.close(() => resolve()))
  })

  it.each([
    ["bootstrap-owner", ownerArgs("silent@example.com", "Silent Person")],
    ["revoke-grant", ["--grant-id", uuidv7(), "--confirm"]],
  ])("%s exits with code 1 and a fixed message within the limit", async (name, args) => {
    const env = {
      DATABASE_URL: `postgres://silent_user:silent-password@127.0.0.1:${port}/silent_database`,
      PORTFOLIO_ORGANIZATION_ID: uuidv7(),
    }
    const stderr = `${name} failed: could not connect to the database\n`

    const standard = await runCli(name, args, env)
    expect(standard).toMatchObject({ code: 1, stdout: "", stderr })
    expect(standard.elapsedMs).toBeGreaterThan(1_900)
    expect(standard.elapsedMs).toBeLessThan(6_000)

    const shorter = await runCli(name, [...args, "--connect-timeout-ms", "200"], env)
    expect(shorter).toMatchObject({ code: 1, stdout: "", stderr })
    expect(shorter.elapsedMs).toBeLessThan(standard.elapsedMs)
  })
})
