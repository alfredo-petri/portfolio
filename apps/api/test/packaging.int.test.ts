import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, renameSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest"

import { ROLE_PASSWORD_ENV, testRolePasswords } from "../../../packages/db/src/roles.ts"
import {
  buildRuntime,
  deployIntoTemporaryWorkspace,
  walk,
} from "../../../scripts/packaging-runtime.mts"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

const ORG_ID = "0190d5a0-0000-7000-8000-00000000e001"
const COMMIT = "a".repeat(40)
const API_SECRET = "operation-hash-secret-with-at-least-32-chars"
const AUTH_SECRET = "better-auth-secret-with-at-least-32-characters"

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

const waitFor = async <T>(probe: () => Promise<T | undefined>, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe().catch(() => undefined)
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error("Condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const baseEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  TMPDIR: process.env.TMPDIR ?? "",
  NODE_DISABLE_COMPILE_CACHE: "1",
})

const readHealth = async (url: string) => {
  const response = await fetch(url)
  return {
    status: response.status,
    body: (await response.json()) as { status: string; version: string },
  }
}

const INTEGRATION_PACKAGES = [
  "apps/api",
  "apps/worker",
  "packages/access",
  "packages/contact",
  "packages/db",
  "packages/runtime-config",
  "packages/shared-kernel",
  "packages/telemetry",
  "packages/unix-socket",
] as const

describe("packaged runtime against PostgreSQL (T26)", () => {
  const database = setupTestDatabase()
  const sandbox = mkdtempSync(join(tmpdir(), "portfolio-packaging-int-"))
  const api = join(sandbox, "apps/api")
  const worker = join(sandbox, "apps/worker")
  // The API image already carries the packaged database package and its CLIs; deploying it a
  // third time only duplicated pnpm's workspace resolution and made the hook lose the race with
  // the other integration packages on a two-core runner.
  const db = join(api, "node_modules/@portfolio/db")
  const children: ChildProcess[] = []
  const outputs = new Map<ChildProcess, () => { stdout: string; stderr: string }>()

  beforeAll(async () => {
    buildRuntime(["@portfolio/api", "@portfolio/worker", "@portfolio/db"])
    await deployIntoTemporaryWorkspace(
      sandbox,
      [
        ["@portfolio/api", api],
        ["@portfolio/worker", worker],
      ],
      INTEGRATION_PACKAGES
    )
  }, 180_000)

  afterAll(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL")
        await once(child, "close")
      }
    }
    rmSync(sandbox, { recursive: true, force: true })
  })

  const launch = (cwd: string, entry: string, env: NodeJS.ProcessEnv) => {
    let stdout = ""
    let stderr = ""
    const child = spawn(process.execPath, [join(cwd, entry)], {
      cwd,
      env: { ...baseEnv(), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    children.push(child)
    outputs.set(child, () => ({ stdout, stderr }))
    return {
      child,
      output: () => outputs.get(child)?.() ?? { stdout, stderr },
      stop: async () => {
        if (child.exitCode !== null || child.signalCode !== null) return
        child.kill("SIGTERM")
        const timer = setTimeout(() => child.kill("SIGKILL"), 5_000)
        try {
          await once(child, "close")
        } finally {
          clearTimeout(timer)
        }
      },
    }
  }

  it("starts the API and worker from the deployed packages and reports readiness", async () => {
    const apiPort = await freePort()
    const workerPort = await freePort()
    const apiProcess = launch(api, "dist/server.js", {
      PORTFOLIO_RUNTIME_ENV: "development",
      DEPLOYMENT_ENVIRONMENT: "development",
      DATABASE_URL: database.apiUrl,
      PORTFOLIO_ORGANIZATION_ID: ORG_ID,
      HOST: "127.0.0.1",
      PORT: String(apiPort),
      BETTER_AUTH_URL: `http://127.0.0.1:${apiPort}`,
      WEB_ORIGINS: "https://web.example.com",
      OPERATION_HASH_SECRET: API_SECRET,
      BETTER_AUTH_SECRET: AUTH_SECRET,
      SERVICE_VERSION: "0.4.2",
      SERVICE_COMMIT_SHA: COMMIT,
    })
    const workerProcess = launch(worker, "dist/main.js", {
      PORTFOLIO_RUNTIME_ENV: "development",
      DEPLOYMENT_ENVIRONMENT: "development",
      DATABASE_URL: database.workerUrl,
      WORKER_BACKGROUND: "false",
      WORKER_CONCURRENCY: "1",
      WORKER_HEALTH_HOST: "127.0.0.1",
      WORKER_HEALTH_PORT: String(workerPort),
      SERVICE_VERSION: "0.4.2",
      SERVICE_COMMIT_SHA: COMMIT,
    })

    const apiHealth = await waitFor(async () => {
      if (apiProcess.child.exitCode !== null) {
        throw new Error(`API exited early: ${JSON.stringify(apiProcess.output())}`)
      }
      const response = await readHealth(`http://127.0.0.1:${apiPort}/health/ready`)
      return response.status === 200 ? response : undefined
    })
    expect(apiHealth.body).toEqual({ status: "ok", version: "0.4.2" })

    const workerHealth = await waitFor(async () => {
      if (workerProcess.child.exitCode !== null) {
        throw new Error(`Worker exited early: ${JSON.stringify(workerProcess.output())}`)
      }
      const response = await readHealth(`http://127.0.0.1:${workerPort}/health/ready`)
      return response.status === 200 ? response : undefined
    })
    expect(workerHealth.body).toEqual({ status: "ok", version: "0.4.2" })

    await apiProcess.stop()
    await workerProcess.stop()
    expect(apiProcess.child.exitCode).toBe(0)
    expect(workerProcess.child.exitCode).toBe(0)
  })

  it("runs the packaged migrate, bootstrap-owner and revoke-grant CLIs against PostgreSQL", async () => {
    const cli = (entry: string, env: NodeJS.ProcessEnv, args: string[] = []) =>
      spawnSync(process.execPath, [join(db, entry), ...args], {
        cwd: db,
        env: { ...baseEnv(), ...env },
        encoding: "utf8",
        timeout: 20_000,
      })

    const migrate = cli("dist/cli/migrate.js", { DATABASE_URL: database.url })
    expect(migrate).toMatchObject({ status: 0, stdout: "Migrations applied.\n", stderr: "" })

    const ownerEnv = {
      DATABASE_URL: database.url,
      PORTFOLIO_ORGANIZATION_ID: ORG_ID,
    }
    const bootstrap = cli("dist/cli/bootstrap-owner.js", ownerEnv, [
      "--email",
      "owner@example.com",
      "--name",
      "Example Owner",
      "--organization-name",
      "Example Organization",
    ])
    expect(bootstrap).toMatchObject({
      status: 0,
      stdout: `organization ${ORG_ID}: owner grant created\n`,
      stderr: "",
    })

    const again = cli("dist/cli/bootstrap-owner.js", ownerEnv, [
      "--email",
      "owner@example.com",
      "--name",
      "Example Owner",
      "--organization-name",
      "Example Organization",
    ])
    expect(again).toMatchObject({
      status: 0,
      stdout: `organization ${ORG_ID}: owner grant already active\n`,
      stderr: "",
    })

    const { rows } = await database.pool.query<{ id: string }>(
      "select id from app.access_grant where organization_id = $1 and role = 'owner' and revoked_at is null",
      [ORG_ID]
    )
    const grantId = rows[0]?.id
    expect(grantId).toBeTruthy()

    const noConfirm = cli("dist/cli/revoke-grant.js", ownerEnv, ["--grant-id", grantId ?? ""])
    expect(noConfirm.status).toBe(1)
    expect(noConfirm.stderr).toContain("--confirm")

    const revoke = cli("dist/cli/revoke-grant.js", ownerEnv, [
      "--grant-id",
      grantId ?? "",
      "--confirm",
    ])
    expect(revoke).toMatchObject({
      status: 0,
      stdout: `organization ${ORG_ID}: grant ${grantId} revoked\n`,
      stderr: "",
    })
    const revoked = await database.pool.query<{ revoked_at: Date | null }>(
      "select revoked_at from app.access_grant where id = $1",
      [grantId]
    )
    expect(revoked.rows[0]?.revoked_at).not.toBeNull()
  })

  it("runs the packaged provision-roles CLI against the administrative connection", () => {
    const adminUrl = inject("adminDatabaseUrl")
    const passwords = testRolePasswords(adminUrl)
    const result = spawnSync(process.execPath, [join(db, "dist/cli/provision-roles.js")], {
      cwd: db,
      env: {
        ...baseEnv(),
        DATABASE_ADMIN_URL: adminUrl,
        [ROLE_PASSWORD_ENV.migration]: passwords.migration,
        [ROLE_PASSWORD_ENV.api]: passwords.api,
        [ROLE_PASSWORD_ENV.worker]: passwords.worker,
        [ROLE_PASSWORD_ENV.backup]: passwords.backup,
      },
      encoding: "utf8",
      timeout: 20_000,
    })
    expect(result).toMatchObject({
      status: 0,
      stdout: "PostgreSQL roles provisioned.\n",
      stderr: "",
    })
    expect(result.stdout + result.stderr).not.toContain(passwords.api)
  })

  it("refuses to start when the deployed migrations are missing", () => {
    for (const [directory, entry, env] of [
      [
        api,
        "dist/server.js",
        {
          PORTFOLIO_RUNTIME_ENV: "development",
          DEPLOYMENT_ENVIRONMENT: "development",
          DATABASE_URL: database.apiUrl,
          PORTFOLIO_ORGANIZATION_ID: ORG_ID,
          HOST: "127.0.0.1",
          PORT: "0",
          BETTER_AUTH_URL: "http://127.0.0.1:4000",
          WEB_ORIGINS: "https://web.example.com",
          OPERATION_HASH_SECRET: API_SECRET,
          BETTER_AUTH_SECRET: AUTH_SECRET,
          SERVICE_VERSION: "0.4.2",
          SERVICE_COMMIT_SHA: COMMIT,
        },
      ],
      [
        worker,
        "dist/main.js",
        {
          PORTFOLIO_RUNTIME_ENV: "development",
          DEPLOYMENT_ENVIRONMENT: "development",
          DATABASE_URL: database.workerUrl,
          WORKER_BACKGROUND: "false",
          WORKER_CONCURRENCY: "1",
          WORKER_HEALTH_HOST: "127.0.0.1",
          WORKER_HEALTH_PORT: "0",
          SERVICE_VERSION: "0.4.2",
          SERVICE_COMMIT_SHA: COMMIT,
        },
      ],
    ] as const) {
      const migrations = walk(join(directory, "node_modules")).filter((path) =>
        /\/@portfolio\/db\/migrations\/meta\/_journal\.json$/.test(path)
      )
      expect(migrations.length).toBeGreaterThan(0)
      const migrationsDirectory = join(migrations[0]!.replace(/\/meta\/_journal\.json$/, ""))
      renameSync(migrationsDirectory, `${migrationsDirectory}-missing`)
      try {
        const result = spawnSync(process.execPath, [join(directory, entry)], {
          cwd: directory,
          env: { ...baseEnv(), ...env },
          encoding: "utf8",
          timeout: 10_000,
        })
        expect(result.status).not.toBe(0)
        expect(result.stderr).toContain("_journal.json")
      } finally {
        renameSync(`${migrationsDirectory}-missing`, migrationsDirectory)
      }
    }
  })
})
