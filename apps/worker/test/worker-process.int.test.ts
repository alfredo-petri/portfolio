import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { createServer as createHttpServer } from "node:http"
import { createServer, type AddressInfo } from "node:net"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"

import { setupTestWorker } from "./test-worker.ts"

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url))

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

describe("worker process (CA18)", () => {
  const harness = setupTestWorker()
  let child: ChildProcess
  let baseUrl: string
  let stderr = ""

  beforeAll(async () => {
    const port = await freePort()
    baseUrl = `http://127.0.0.1:${port}`
    child = spawn(process.execPath, [MAIN], {
      env: {
        PATH: process.env.PATH ?? "",
        NODE_OPTIONS: "--conditions=development",
        NODE_DISABLE_COMPILE_CACHE: "1",
        DATABASE_URL: harness.database.workerUrl,
        WORKER_HEALTH_PORT: String(port),
        SERVICE_VERSION: "0.0.0-process",
      },
      stdio: ["ignore", "ignore", "pipe"],
    })
    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk
    })
  })

  afterAll(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL")
      await once(child, "exit")
    }
  })

  it("reports health, processes notify jobs and finishes the running job when signals repeat", async () => {
    const live = await waitFor(async () => {
      const response = await fetch(`${baseUrl}/health/live`)
      return response.ok ? response : undefined
    })
    expect(await live.json()).toEqual({ status: "ok", version: "0.0.0-process" })

    const ready = await waitFor(async () => {
      const response = await fetch(`${baseUrl}/health/ready`)
      return response.status === 200 ? response : undefined
    })
    expect(ready.headers.get("cache-control")).toBe("no-store")
    expect(await ready.json()).toEqual({ status: "ok", version: "0.0.0-process" })

    const messageId = await harness.submitMessage()
    await waitFor(async () => {
      const rows = await harness.database.pool.query(
        "select 1 from app.contact_notification where message_id = $1",
        [messageId]
      )
      return rows.rows.length === 1 ? true : undefined
    })

    // A job still running when SIGTERM arrives finishes before the process exits.
    const locker = await harness.database.pool.connect()
    await locker.query("begin")
    await locker.query("lock table app.contact_notification in access exclusive mode")
    const pendingMessage = await harness.submitMessage()
    await waitFor(async () => {
      const [job] = await harness.context.boss.findJobs(QUEUES.contactNotify, {
        where: { data: { messageId: pendingMessage } },
      })
      return job?.state === "active" ? true : undefined
    })

    const exited = once(child, "exit")
    try {
      for (const signal of ["SIGTERM", "SIGTERM", "SIGINT", "SIGINT"] as const) {
        child.kill(signal)
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      expect({ code: child.exitCode, signal: child.signalCode }).toEqual({
        code: null,
        signal: null,
      })
    } finally {
      await locker.query("rollback")
      locker.release()
    }

    expect(await exited).toEqual([0, null])
    const [job] = await harness.context.boss.findJobs(QUEUES.contactNotify, {
      where: { data: { messageId: pendingMessage } },
    })
    expect(job?.state).toBe("completed")
    const notified = await harness.database.pool.query(
      "select count(*)::int as total from app.contact_notification where message_id = $1",
      [pendingMessage]
    )
    expect(notified.rows).toEqual([{ total: 1 }])
    expect(stderr).toBe("")
  })
})

describe("worker process shutdown with a stuck job or collector", () => {
  const harness = setupTestWorker()

  const startWorker = async (env: NodeJS.ProcessEnv = {}): Promise<ChildProcess> => {
    const port = await freePort()
    const child = spawn(process.execPath, [MAIN], {
      env: {
        PATH: process.env.PATH ?? "",
        NODE_OPTIONS: "--conditions=development",
        NODE_DISABLE_COMPILE_CACHE: "1",
        DATABASE_URL: harness.database.workerUrl,
        WORKER_HEALTH_PORT: String(port),
        SERVICE_VERSION: "0.0.0-stuck",
        ...env,
      },
      stdio: ["ignore", "ignore", "pipe"],
    })
    await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/health/ready`)
      return response.status === 200 ? response : undefined
    })
    return child
  }

  // Sends SIGTERM while a job waits for a lock and returns how long the process took to leave.
  const drainStuckJob = async (child: ChildProcess, alsoLock?: string): Promise<number> => {
    const locker = await harness.database.pool.connect()
    await locker.query("begin")
    try {
      await locker.query("lock table app.contact_notification in access exclusive mode")
      const pendingMessage = await harness.submitMessage()
      await waitFor(async () => {
        const [job] = await harness.context.boss.findJobs(QUEUES.contactNotify, {
          where: { data: { messageId: pendingMessage } },
        })
        return job?.state === "active" ? true : undefined
      })
      if (alsoLock) await locker.query(`lock table ${alsoLock} in access exclusive mode`)

      const exited = once(child, "exit")
      const signaledAt = performance.now()
      child.kill("SIGTERM")
      expect(await exited).toEqual([0, null])
      return performance.now() - signaledAt
    } finally {
      await locker.query("rollback").catch(() => undefined)
      locker.release()
      child.kill("SIGKILL")
    }
  }

  it("runs jobs and leaves in time when the collector never finishes an answer (T19)", async () => {
    // Each byte restarts the idle timeout of the exporter.
    const collector = createHttpServer((request, response) => {
      request.resume()
      response.writeHead(200)
      const timer = setInterval(() => response.write(" "), 50)
      response.on("close", () => clearInterval(timer))
    })
    collector.listen(0, "127.0.0.1")
    await once(collector, "listening")
    const { port } = collector.address() as AddressInfo
    const child = await startWorker({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}` })
    try {
      const messageId = await harness.submitMessage()
      await waitFor(async () => {
        const [job] = await harness.context.boss.findJobs(QUEUES.contactNotify, {
          where: { data: { messageId } },
        })
        return job?.state === "completed" ? true : undefined
      })
      const exited = once(child, "exit")
      const signaledAt = performance.now()
      child.kill("SIGTERM")
      expect(await exited).toEqual([0, null])
      expect(performance.now() - signaledAt).toBeLessThan(5_000)
    } finally {
      child.kill("SIGKILL")
      collector.closeAllConnections()
      collector.close()
    }
  })

  it("leaves without waiting for the timer when a job holds a database client", async () => {
    expect(await drainStuckJob(await startWorker())).toBeLessThan(12_900)
  })

  it("leaves at SHUTDOWN_TIMEOUT_MS when the queue cannot be drained either", async () => {
    // Failing the job after the drain waits for the queue table, so only the timer ends the process.
    const elapsed = await drainStuckJob(
      await startWorker({ SHUTDOWN_TIMEOUT_MS: "12500" }),
      "pgboss.job"
    )
    expect(elapsed).toBeGreaterThan(12_400)
    expect(elapsed).toBeLessThan(13_000)
  })
})

describe("worker process stopped while it starts", () => {
  const harness = setupTestWorker()

  // Holds the table that the given step needs, stops the worker there and then lets it go on.
  const stopWhileWaitingFor = async (table: string, query: string) => {
    await harness.submitMessage()
    const locker = await harness.database.pool.connect()
    await locker.query("begin")
    await locker.query(`lock table ${table} in access exclusive mode`)
    const child = spawn(process.execPath, [MAIN], {
      env: {
        PATH: process.env.PATH ?? "",
        NODE_OPTIONS: "--conditions=development",
        NODE_DISABLE_COMPILE_CACHE: "1",
        DATABASE_URL: harness.database.workerUrl,
        WORKER_HEALTH_PORT: String(await freePort()),
        SERVICE_VERSION: "0.0.0-starting",
      },
      stdio: ["ignore", "ignore", "pipe"],
    })
    let stderr = ""
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => (stderr += chunk))
    const exited = once(child, "close")
    try {
      await waitFor(async () => {
        const { rows } = await harness.database.adminPool.query(
          `select 1 from pg_stat_activity where datname = current_database()
            and wait_event_type = 'Lock' and query ilike $1`,
          [query]
        )
        return rows.length > 0 ? true : undefined
      })
      child.kill("SIGTERM")
      await new Promise((resolve) => setTimeout(resolve, 300))
    } finally {
      await locker.query("rollback")
      locker.release()
    }
    const [code, signal] = await exited
    const jobs = await harness.context.boss.findJobs(QUEUES.contactNotify)
    return { exit: { code, signal, stderr }, jobStates: jobs.map((job) => job.state) }
  }

  // pg-boss fetches its internal queue earlier, while the context is still being created.
  const FETCH_QUERY = "%j.name = 'contact.notify'%order by j.priority%"
  const cleanExit = { code: 0, signal: null, stderr: "" }

  it("leaves with code 0 and claims no job before the queues start", async () => {
    const { exit, jobStates } = await stopWhileWaitingFor("pgboss.version", "%version%")
    expect(exit).toEqual(cleanExit)
    expect(jobStates).toEqual(["created"])
  })

  it("leaves with code 0 and finishes what the first fetch claimed", async () => {
    const { exit, jobStates } = await stopWhileWaitingFor("pgboss.job", FETCH_QUERY)
    expect(exit).toEqual(cleanExit)
    expect(jobStates).toContain("completed")
    expect(jobStates).not.toContain("active")
  })
})
