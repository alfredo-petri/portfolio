import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { request } from "node:http"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"

import { afterEach } from "vitest"

import { CANONICAL_ORIGIN } from "@portfolio/runtime-config"
import type { TestDatabase } from "@portfolio/db/testing/vitest"

const MAIN = fileURLToPath(new URL("../src/server.ts", import.meta.url))
const REDIRECT_SOCKET = new URL("./fixtures/redirect-socket.ts", import.meta.url).href
const SECRET = "test-secret-with-at-least-32-characters-long"

export const ORGANIZATION_ID = "0190d5a0-0000-7000-8000-00000000e001"
export const SERVICE_VERSION = "0.0.0"

export type Address = { host: string; port: number } | { socketPath: string }

export type ApiProcess = {
  address: Address
  signal: (name: NodeJS.Signals) => void
  running: () => boolean
  stderr: () => string
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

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

export const waitFor = async <T>(
  probe: () => Promise<T | undefined>,
  timeoutMs = 15_000
): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe().catch(() => undefined)
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error("Condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

export type ApiResponse = { status: number; body: unknown }

export const call = (
  address: Address,
  path: string,
  options: { headers?: Record<string, string>; payload?: object } = {}
): Promise<ApiResponse> =>
  new Promise((resolve, reject) => {
    const outgoing = request(
      {
        ...address,
        path,
        method: options.payload ? "POST" : "GET",
        headers: { "content-type": "application/json", ...options.headers },
        agent: false,
      },
      (response) => {
        let text = ""
        response.setEncoding("utf8")
        response.on("data", (chunk: string) => (text += chunk))
        response.on("error", reject)
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : null })
        )
      }
    )
    outgoing.on("error", reject)
    outgoing.end(options.payload ? JSON.stringify(options.payload) : undefined)
  })

export const submitMessage = (
  address: Address,
  name: string,
  headers: Record<string, string> = {}
): Promise<ApiResponse> =>
  call(address, "/v1/contact-messages", {
    headers: { "idempotency-key": randomUUID(), ...headers },
    payload: {
      name,
      email: "process@example.com",
      message: "Hello from the API process test.",
      locale: "en",
    },
  })

export const isReady = async (address: Address): Promise<true | undefined> =>
  (await call(address, "/health/ready")).status === 200 ? true : undefined

// Starts the real entrypoint with a minimal environment: nothing is inherited from the shell.
export const setupApiProcesses = (database: TestDatabase) => {
  const started: ApiProcess[] = []

  afterEach(async () => {
    for (const api of started.splice(0)) {
      if (api.running()) api.signal("SIGKILL")
      await api.exited
    }
  })

  const launch = (address: Address, env: NodeJS.ProcessEnv, nodeOptions: string[] = []) => {
    const child = spawn(process.execPath, [...nodeOptions, MAIN], {
      env: {
        PATH: process.env.PATH ?? "",
        NODE_OPTIONS: "--conditions=development",
        NODE_DISABLE_COMPILE_CACHE: "1",
        DATABASE_URL: database.apiUrl,
        PORTFOLIO_ORGANIZATION_ID: ORGANIZATION_ID,
        OPERATION_HASH_SECRET: SECRET,
        SERVICE_VERSION,
        ...env,
      },
      stdio: ["ignore", "ignore", "pipe"],
    })
    let stderr = ""
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => (stderr += chunk))
    const api: ApiProcess = {
      address,
      signal: (name) => void child.kill(name),
      running: () => child.exitCode === null && child.signalCode === null,
      stderr: () => stderr,
      exited: once(child, "close").then(([code, signal]) => ({ code, signal })),
    }
    started.push(api)
    return api
  }

  return {
    startOnTcp: async (env: NodeJS.ProcessEnv = {}): Promise<ApiProcess> => {
      const port = await freePort()
      const api = launch(
        { host: "127.0.0.1", port },
        {
          BETTER_AUTH_SECRET: SECRET,
          BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
          WEB_ORIGINS: "https://web.example.com",
          HOST: "127.0.0.1",
          PORT: String(port),
          DEPLOYMENT_ENVIRONMENT: "test",
          ...env,
        }
      )
      await waitFor(() => isReady(api.address))
      return api
    },
    // Runs with the full production configuration; only the socket path is redirected.
    launchOnSocket: (socketPath: string): ApiProcess =>
      launch(
        { socketPath },
        {
          NODE_ENV: "production",
          PORTFOLIO_RUNTIME_ENV: "production",
          DEPLOYMENT_ENVIRONMENT: "production",
          SERVICE_COMMIT_SHA: "0123456789abcdef0123456789abcdef01234567",
          PUBLIC_ORIGIN: CANONICAL_ORIGIN,
          BETTER_AUTH_URL: CANONICAL_ORIGIN,
          WEB_ORIGINS: CANONICAL_ORIGIN,
          BETTER_AUTH_SECRET: `auth-${SECRET}`,
          CONTACT_RATE_LIMIT_SECRET: `rate-limit-${SECRET}`,
          GITHUB_CLIENT_ID: "github-client",
          GITHUB_CLIENT_SECRET: "github-secret",
          OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
          API_SOCKET_PATH: "/run/portfolio/api/a.sock",
          TEST_API_SOCKET: socketPath,
        },
        ["--import", REDIRECT_SOCKET]
      ),
  }
}

// Blocks every contact write, so that a submission stays in flight until release() is called.
export const holdContactWrites = async (database: TestDatabase) => {
  const locker = await database.pool.connect()
  await locker.query("begin")
  await locker.query("lock table app.contact_message in access exclusive mode")
  const { rows } = await locker.query<{ pid: number }>("select pg_backend_pid() as pid")
  return {
    waitForBlockedRequest: () =>
      waitFor(async () => {
        const blocked = await database.adminPool.query(
          `select pid from pg_stat_activity
            where datname = current_database() and pid <> $1 and wait_event_type = 'Lock'
              and query like '%contact_message%'`,
          [rows[0]!.pid]
        )
        return blocked.rows.length > 0 ? true : undefined
      }),
    release: async () => {
      await locker.query("rollback")
      locker.release()
    },
  }
}
