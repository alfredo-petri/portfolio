import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { setupTestDatabase } from "@portfolio/db/testing/vitest"

const MAIN = fileURLToPath(new URL("../src/server.ts", import.meta.url))
const ORGANIZATION_ID = "0190d5a0-0000-7000-8000-00000000e001"
const SERVICE_VERSION = "0.0.0-api-process"
const SECRET = "test-secret-with-at-least-32-characters-long"

const freePort = async (): Promise<number> => {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  server.close()
  await once(server, "close")
  return port
}

const waitFor = async <T>(probe: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe().catch(() => undefined)
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error("Condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 100))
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

describe("API process entrypoint (P2)", () => {
  const database = setupTestDatabase()
  let child: ChildProcess
  let baseUrl: string
  let stderr = ""

  beforeAll(async () => {
    await database.createOrganization(ORGANIZATION_ID)
    const port = await freePort()
    baseUrl = `http://127.0.0.1:${port}`
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: process.env.PATH ?? "",
      NODE_DISABLE_COMPILE_CACHE: "1",
      DATABASE_URL: database.url,
      PORTFOLIO_ORGANIZATION_ID: ORGANIZATION_ID,
      OPERATION_HASH_SECRET: SECRET,
      BETTER_AUTH_SECRET: SECRET,
      BETTER_AUTH_URL: baseUrl,
      WEB_ORIGINS: "https://web.example.com",
      PORT: String(port),
      HOST: "127.0.0.1",
      SERVICE_VERSION,
      DEPLOYMENT_ENVIRONMENT: "test",
    }
    delete env.OTEL_EXPORTER_OTLP_ENDPOINT
    delete env.GITHUB_CLIENT_ID
    delete env.GITHUB_CLIENT_SECRET
    delete env.BETTER_AUTH_TEST_CREDENTIALS
    child = spawn(process.execPath, [MAIN], { env, stdio: ["ignore", "ignore", "pipe"] })
    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk
    })
  })

  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL")
      await once(child, "exit")
    }
  })

  it("serves liveness and readiness, stores a contact message and exits cleanly on SIGTERM", async () => {
    const live = await waitFor(async () => {
      const response = await fetch(`${baseUrl}/health/live`)
      return response.ok ? response : undefined
    })
    expect(await live.json()).toEqual({ status: "ok", version: SERVICE_VERSION })

    const ready = await waitFor(async () => {
      const response = await fetch(`${baseUrl}/health/ready`)
      return response.status === 200 ? response : undefined
    })
    expect(await ready.json()).toEqual({ status: "ok", version: SERVICE_VERSION })

    const submitted = await fetch(`${baseUrl}/v1/contact-messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({
        name: "Process Test Person",
        email: "process@example.com",
        message: "Hello from the API process test.",
        locale: "en",
      }),
    })
    expect(submitted.status).toBe(202)
    const { id } = (await submitted.json()) as { id: string }
    const stored = await database.pool.query(
      "select name from app.contact_message where id = $1 and organization_id = $2",
      [id, ORGANIZATION_ID]
    )
    expect(stored.rows).toEqual([{ name: "Process Test Person" }])

    child.kill("SIGTERM")
    const [code] = await once(child, "exit")
    expect(code).toBe(0)
    expect(stderr).toBe("")
  })
})

describe("API process shutdown with a stuck database client", () => {
  const database = setupTestDatabase()
  let child: ChildProcess
  let baseUrl: string

  beforeAll(async () => {
    await database.createOrganization(ORGANIZATION_ID)
    const port = await freePort()
    baseUrl = `http://127.0.0.1:${port}`
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: process.env.PATH ?? "",
      NODE_DISABLE_COMPILE_CACHE: "1",
      DATABASE_URL: database.url,
      PORTFOLIO_ORGANIZATION_ID: ORGANIZATION_ID,
      OPERATION_HASH_SECRET: SECRET,
      BETTER_AUTH_SECRET: SECRET,
      BETTER_AUTH_URL: baseUrl,
      WEB_ORIGINS: "https://web.example.com",
      PORT: String(port),
      HOST: "127.0.0.1",
      SERVICE_VERSION,
      DEPLOYMENT_ENVIRONMENT: "test",
    }
    delete env.OTEL_EXPORTER_OTLP_ENDPOINT
    delete env.GITHUB_CLIENT_ID
    delete env.GITHUB_CLIENT_SECRET
    delete env.BETTER_AUTH_TEST_CREDENTIALS
    child = spawn(process.execPath, [MAIN], { env, stdio: ["ignore", "ignore", "pipe"] })
  })

  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL")
      await once(child, "exit")
    }
  })

  it("exits on SIGTERM even when a request holds a checked-out pool client", async () => {
    const ready = await waitFor(async () => {
      const response = await fetch(`${baseUrl}/health/ready`)
      return response.status === 200 ? response : undefined
    })
    expect(await ready.json()).toEqual({ status: "ok", version: SERVICE_VERSION })

    const locker = await database.pool.connect()
    await locker.query("begin")
    try {
      await locker.query("lock table app.contact_message in access exclusive mode")
      const lockerPid = await locker.query<{ pid: number }>("select pg_backend_pid() as pid")
      const pending = fetch(`${baseUrl}/v1/contact-messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
        body: JSON.stringify({
          name: "Stuck Process Person",
          email: "stuck@example.com",
          message: "Hello from the stuck API process test.",
          locale: "en",
        }),
      }).catch(() => undefined)

      await waitFor(async () => {
        const result = await database.pool.query<{ pid: number }>(
          `select pid from pg_stat_activity
            where datname = current_database()
              and pid <> pg_backend_pid()
              and pid <> $1
              and state = 'active'
              and wait_event_type = 'Lock'
              and query like '%contact_message%'`,
          [lockerPid.rows[0]!.pid]
        )
        return result.rows[0]?.pid
      })

      const exited = once(child, "exit")
      child.kill("SIGTERM")
      const result = await within(exited, 8_000)
      expect(result).not.toBe("timeout")
      if (result !== "timeout") expect(result[0]).toBe(0)
      await pending
    } finally {
      await locker.query("rollback").catch(() => undefined)
      locker.release()
    }
  })
})
